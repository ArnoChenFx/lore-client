import { LatestTaskQueue } from '../../shared/portable'
import type {
  LoreRevisionHistoryEntry,
  NativeReaderChange,
  NativeReaderFile,
  NativeReaderPatch,
  NativeReaderPreferences,
  NativeReaderWorkspace
} from '../../types'

/** NSH 的模块由 Rust 生成声明。把绑定注入此处，保持原有 Tauri 和浏览器构建不加载 NSH。 */
interface NativeModule {
  open(directory: string, limit: number): Promise<string>
  history(root: string, revision: string, limit: number): Promise<string>
  changes(root: string, target: string, source?: string | null): Promise<string>
  files(root: string, revision: string): Promise<string>
  diff(
    root: string,
    target: string,
    path: string,
    source?: string | null,
    contextLines?: number | null,
    ignoreWhitespaceEol?: boolean | null,
    ignoreWhitespaceInline?: boolean | null
  ): Promise<string>
  preferences(): Promise<string>
  savePreferences(json: string): Promise<string>
}

export class ReaderError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** JSON 只用于原生模块的传输边界。错误状态始终存 code，切换语言时再选择翻译。 */
export async function receive<T>(pending: Promise<string>): Promise<T> {
  try {
    const value: unknown = JSON.parse(await pending)
    if (!value || typeof value !== 'object') throw new ReaderError('reader_incompatible')
    if ('Err' in value) {
      const detail = value.Err
      throw new ReaderError(
        detail && typeof detail === 'object' && 'code' in detail && typeof detail.code === 'string'
          ? detail.code
          : 'reader_incompatible'
      )
    }
    if (!('Ok' in value)) throw new ReaderError('reader_incompatible')
    return value.Ok as T
  } catch (error) {
    if (error instanceof ReaderError) throw error
    throw new ReaderError(error instanceof SyntaxError ? 'reader_incompatible' : 'reader_unavailable')
  }
}

export function nativeReader(binding: NativeModule) {
  // 分开排队，避免快速键盘导航产生一串过时的读树请求。每类最多一笔在途和最后一笔等待。
  // 不同标签页独立排队，旧文件补丁的完成不会挡住新历史窗口或概览。
  const histories = new LatestTaskQueue()
  const changeLists = new LatestTaskQueue()
  const trees = new LatestTaskQueue()
  const patches = new LatestTaskQueue()

  // 不可变修订读物（修订变更清单、完整文件树与补丁）按内容寻址哈希缓存，切回刚浏览过的提交零 IPC 瞬开。
  const changesCache = new Map<string, { root: string; value: NativeReaderChange[] }>()
  const filesCache = new Map<string, { root: string; value: NativeReaderFile[] }>()
  const diffCache = new Map<string, { root: string; value: NativeReaderPatch; bytes: number }>()
  const MAX_CHANGES_CACHE = 24
  const MAX_FILES_CACHE = 3
  const MAX_DIFF_CACHE = 24
  const MAX_SINGLE_CACHED_PATCH_BYTES = 512 * 1024
  const MAX_TOTAL_CACHED_PATCH_BYTES = 6 * 1024 * 1024
  let totalCachedPatchBytes = 0
  let globalClearEpoch = 0
  const rootClearEpoch = new Map<string, number>()

  function cacheEpochFor(root: string): number {
    return globalClearEpoch + (rootClearEpoch.get(root) ?? 0)
  }

  function touchLru<T>(cache: Map<string, T>, key: string): T | undefined {
    const hit = cache.get(key)
    if (hit !== undefined) {
      cache.delete(key)
      cache.set(key, hit)
    }
    return hit
  }

  function putLru<T>(cache: Map<string, T>, key: string, entry: T, limit: number) {
    if (cache.has(key)) cache.delete(key)
    else if (cache.size >= limit) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, entry)
  }

  function putDiffCache(key: string, root: string, value: NativeReaderPatch) {
    const bytes = value.patch.length
    if (bytes > MAX_SINGLE_CACHED_PATCH_BYTES) return
    const existing = diffCache.get(key)
    if (existing) {
      totalCachedPatchBytes -= existing.bytes
      diffCache.delete(key)
    }
    while (diffCache.size >= MAX_DIFF_CACHE || totalCachedPatchBytes + bytes > MAX_TOTAL_CACHED_PATCH_BYTES) {
      const oldestKey = diffCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = diffCache.get(oldestKey)
      if (oldest) totalCachedPatchBytes -= oldest.bytes
      diffCache.delete(oldestKey)
    }
    diffCache.set(key, { root, value, bytes })
    totalCachedPatchBytes += bytes
  }

  function clearCache(root?: string) {
    if (!root) {
      globalClearEpoch += 1
      rootClearEpoch.clear()
      changesCache.clear()
      filesCache.clear()
      diffCache.clear()
      totalCachedPatchBytes = 0
      return
    }
    rootClearEpoch.set(root, (rootClearEpoch.get(root) ?? 0) + 1)
    for (const [k, v] of changesCache) if (v.root === root) changesCache.delete(k)
    for (const [k, v] of filesCache) if (v.root === root) filesCache.delete(k)
    for (const [k, v] of diffCache) {
      if (v.root === root) {
        totalCachedPatchBytes -= v.bytes
        diffCache.delete(k)
      }
    }
  }

  function cancelPending() {
    histories.cancelPending()
    changeLists.cancelPending()
    trees.cancelPending()
    patches.cancelPending()
  }

  return {
    open: (path: string, limit: number) => receive<NativeReaderWorkspace>(binding.open(path, limit)),
    history: (root: string, revision: string, limit: number) =>
      histories.run(() => receive<LoreRevisionHistoryEntry[]>(binding.history(root, revision, limit))),
    changes: async (root: string, target: string, parent?: string) => {
      const key = `${root}\0${target}\0${parent ?? ''}`
      const hit = touchLru(changesCache, key)
      if (hit) {
        changeLists.cancelPending()
        return hit.value
      }
      const epoch = cacheEpochFor(root)
      const value = await changeLists.run(() => receive<NativeReaderChange[]>(binding.changes(root, target, parent)))
      // 若仓库在读取期间已关闭/清缓存，或包含瞬态分类采样失败，则不写回进程缓存。
      if (
        cacheEpochFor(root) === epoch &&
        !value.some((item) => item.contentClassification?.source === 'unavailable')
      ) {
        putLru(changesCache, key, { root, value }, MAX_CHANGES_CACHE)
      }
      return value
    },
    files: async (root: string, target: string) => {
      const key = `${root}\0${target}`
      const hit = touchLru(filesCache, key)
      if (hit) {
        trees.cancelPending()
        return hit.value
      }
      const epoch = cacheEpochFor(root)
      const value = await trees.run(() => receive<NativeReaderFile[]>(binding.files(root, target)))
      if (cacheEpochFor(root) === epoch) {
        putLru(filesCache, key, { root, value }, MAX_FILES_CACHE)
      }
      return value
    },
    diff: async (
      root: string,
      target: string,
      path: string,
      parent?: string,
      options?: {
        contextLines?: number
        ignoreWhitespaceEol?: boolean
        ignoreWhitespaceInline?: boolean
      }
    ) => {
      const key = `${root}\0${target}\0${parent ?? ''}\0${path}\0${options?.contextLines ?? 3}\0${options?.ignoreWhitespaceEol ? 1 : 0}\0${options?.ignoreWhitespaceInline ? 1 : 0}`
      const hit = touchLru(diffCache, key)
      if (hit) {
        patches.cancelPending()
        return hit.value
      }
      const epoch = cacheEpochFor(root)
      const value = await patches.run(() =>
        receive<NativeReaderPatch>(
          binding.diff(
            root,
            target,
            path,
            parent,
            options?.contextLines ?? null,
            options?.ignoreWhitespaceEol ?? null,
            options?.ignoreWhitespaceInline ?? null
          )
        )
      )
      if (cacheEpochFor(root) === epoch) {
        putDiffCache(key, root, value)
      }
      return value
    },
    preferences: () => receive<NativeReaderPreferences | null>(binding.preferences()),
    save: (value: NativeReaderPreferences) => receive<null>(binding.savePreferences(JSON.stringify(value))),
    clearCache,
    cancelPending
  }
}

export type ReaderApi = Omit<ReturnType<typeof nativeReader>, 'clearCache' | 'cancelPending'> & {
  clearCache?: (root?: string) => void
  cancelPending?: () => void
}
