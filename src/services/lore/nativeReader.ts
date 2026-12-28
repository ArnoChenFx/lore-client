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
  return {
    open: (path: string, limit: number) => receive<NativeReaderWorkspace>(binding.open(path, limit)),
    history: (root: string, revision: string, limit: number) =>
      histories.run(() => receive<LoreRevisionHistoryEntry[]>(binding.history(root, revision, limit))),
    changes: (root: string, target: string, parent?: string) =>
      changeLists.run(() => receive<NativeReaderChange[]>(binding.changes(root, target, parent))),
    files: (root: string, target: string) => trees.run(() => receive<NativeReaderFile[]>(binding.files(root, target))),
    diff: (
      root: string,
      target: string,
      path: string,
      parent?: string,
      options?: {
        contextLines?: number
        ignoreWhitespaceEol?: boolean
        ignoreWhitespaceInline?: boolean
      }
    ) =>
      patches.run(() =>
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
      ),
    preferences: () => receive<NativeReaderPreferences | null>(binding.preferences()),
    save: (value: NativeReaderPreferences) => receive<null>(binding.savePreferences(JSON.stringify(value)))
  }
}

export type ReaderApi = ReturnType<typeof nativeReader>
