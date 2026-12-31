import {
  consolidateAuthIdentities,
  LatestTaskQueue,
  SupersededTaskError,
  changeFileOperationPaths,
  changeFilePath
} from '../../shared/portable'
import type {
  ChangeFile,
  ConflictSession,
  CustomColorScheme,
  CustomColorSchemeListResult,
  LoreEvent,
  LoreOperationResult,
  ResolvedTheme,
  WorkspaceDirectoryEntry
} from '../../types'
import { resolveAuthIdentities } from './authProjection'
import { collectFileDependencyGraph, parseFileDependencies } from './dependencyProjection'
import { parseChanges, parseFileHistory, parseWorkingTreeDiffs } from './fileProjection'
import { nativePolicy, type NativeCalls } from './nativeCalls'
import { receive, ReaderError } from './nativeReader'
import { readRevisionId, readString, isRecord } from './utils'

/** 只有此层知道 NSH 的序列化格式。读写许可来自与 Rust 一致的固定目录，任意 UI 文案都不能变成命令。 */
export type Command = keyof NativeCalls
export type ActionSpec<K extends Command = Command> = { command: K; args: NativeCalls[K] }
export type NativeEvent = {
  name: 'operation' | 'notification' | 'authUrl' | 'authDismiss' | 'reauth'
  payload: Record<string, unknown>
}
export interface AssetData {
  size: number
  kind: string
  mime: string
  state: 'available' | 'tooLarge' | 'unsupported' | 'metadataOnly'
  image?: string
  audio?: string
  pages?: number
  model?: string
  truncated?: boolean
  csv?: string
  details?: unknown
}
export type DeviceCommand =
  | 'application_log_info'
  | 'application_log_open_directory'
  | 'application_open_project_repository'
  | 'application_open_project_releases'
  | 'color_schemes_list'
  | 'color_schemes_import'
  | 'color_schemes_delete'
  | 'color_schemes_open_directory'
  | 'lore_revision_author_cache_get'
  | 'lore_revision_author_cache_store'
export interface NativeThemePalette {
  schemeId: string
  appearance: ResolvedTheme
  isDefault: boolean
  background?: string | null
  foreground?: string | null
  gutterBackground?: string | null
  lineNumber?: string | null
  lineAdded?: string | null
  lineDeleted?: string | null
  wordAdded?: string | null
  wordDeleted?: string | null
  indicatorAdded?: string | null
  indicatorDeleted?: string | null
}
export interface NativeHighlightOutput {
  palette: NativeThemePalette
  colors: string[]
  /** `[side(0=old/single,1=new), line0, startUtf16, endUtf16, colorIdx(u32::MAX=none), flags(1=italic,2=bold,4=underline)]` */
  spans: [number, number, number, number, number, number][]
}
export interface NativeBinding {
  device(command: string, json: string): Promise<string>
  preview(
    root: string,
    path: string,
    metadataOnly: boolean,
    limit: number,
    page: number,
    revision?: string | null
  ): Promise<string>
  execute(request: string): Promise<string>
  events(): string
  modelFrame(id: string, yaw: number, pitch: number, zoom: number, side: number, wire: boolean): Promise<string>
  releaseModel(id: string): void
  releaseRepository?(root: string): Promise<string>
  highlightCode?(language: string, schemeId: string, appearance: string, text: string): Promise<string>
  highlightDiff?(
    language: string,
    schemeId: string,
    appearance: string,
    oldText?: string | null,
    newText?: string | null,
    patch?: string | null
  ): Promise<string>
  themePalette?(schemeId: string, appearance: string): Promise<string>
}

export interface StatusSnapshot {
  root: string
  head: string
  branch: string
  changes: ChangeFile[]
  conflict: ConflictSession | null
  stagedRevision: string
  /** 当前本地分支最新修订 ID（来自 `repositoryStatusRevision.revisionLocal`），用于感知外部 CLI 提交或重置。 */
  localLatest?: string
}

/**
 * 判断只读 Status 扫描是否检测到外部进程（如 Lore CLI）提交、切换分支或重置带来的修订漂移。
 */
export function hasExternalRevisionDrift(
  workspace: { root: string; head?: string | null; branch?: string | null } | null,
  priorStatus: StatusSnapshot | null,
  nextStatus: StatusSnapshot
): boolean {
  if (!workspace || workspace.root !== nextStatus.root) return false
  if (nextStatus.head && nextStatus.head !== (workspace.head ?? '')) return true
  if (nextStatus.branch !== (workspace.branch ?? '')) return true
  if (
    priorStatus &&
    priorStatus.root === nextStatus.root &&
    priorStatus.localLatest &&
    nextStatus.localLatest &&
    priorStatus.localLatest !== nextStatus.localLatest
  ) {
    return true
  }
  return false
}

/**
 * 零分配结构比较两份工作区状态快照，替代上万变更下的全量 `JSON.stringify` 指纹。
 */
export function sameStatusSnapshot(prev: StatusSnapshot | null, next: StatusSnapshot | null): boolean {
  if (prev === next) return true
  if (!prev || !next) return false
  if (
    prev.root !== next.root ||
    prev.head !== next.head ||
    prev.branch !== next.branch ||
    prev.stagedRevision !== next.stagedRevision ||
    (prev.localLatest ?? '') !== (next.localLatest ?? '') ||
    (prev.conflict?.kind ?? null) !== (next.conflict?.kind ?? null) ||
    (prev.conflict?.incomingRevision ?? '') !== (next.conflict?.incomingRevision ?? '') ||
    (prev.conflict?.linkConflicts?.length ?? 0) !== (next.conflict?.linkConflicts?.length ?? 0) ||
    prev.changes.length !== next.changes.length
  ) {
    return false
  }
  const aList = prev.changes
  const bList = next.changes
  for (let i = 0; i < aList.length; i += 1) {
    const a = aList[i]
    const b = bList[i]
    if (
      a.id !== b.id ||
      a.status !== b.status ||
      a.staged !== b.staged ||
      a.size !== b.size ||
      a.conflict !== b.conflict ||
      Boolean(a.conflictUnresolved) !== Boolean(b.conflictUnresolved) ||
      (a.contentClassification?.kind ?? '') !== (b.contentClassification?.kind ?? '') ||
      (a.contentClassification?.source ?? '') !== (b.contentClassification?.source ?? '') ||
      (a.previousPath ?? '') !== (b.previousPath ?? '')
    ) {
      return false
    }
  }
  return true
}

function normalizeScopedStatusPath(path: string): string {
  if (!path) return ''
  if (!path.includes('\\') && !path.startsWith('./') && !path.endsWith('/')) return path
  return path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

/** O(depth) 祖先探测：检查 `path` 本身或其任意父目录是否落在 `targetSet` 内，免去每条文件 O(M) 字符串拼接。 */
function isScopedPathCovered(path: string, targetSet: ReadonlySet<string>): boolean {
  if (!path) return false
  if (targetSet.has(path)) return true
  for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
    if (targetSet.has(path.slice(0, slash))) return true
  }
  return false
}

/**
 * 把按显式路径局部扫描得到的真实 Lore Status 合并回已有全量快照。
 *
 * 仅在仓库根目录、HEAD、分支保持一致且前后均无冲突时执行增量合并；
 * 若请求覆盖全仓（`.` 或空路径）或任一前提漂移，返回 `null` 通知调用方回退全量扫描。
 */
export function mergeScopedStatusSnapshot(
  prior: StatusSnapshot,
  scoped: StatusSnapshot,
  targetPaths: readonly string[]
): StatusSnapshot | null {
  if (
    prior.root !== scoped.root ||
    prior.head !== scoped.head ||
    prior.branch !== scoped.branch ||
    (prior.localLatest && scoped.localLatest && prior.localLatest !== scoped.localLatest) ||
    prior.conflict ||
    scoped.conflict ||
    scoped.changes.some((file) => file.conflict)
  ) {
    return null
  }
  if (!targetPaths.length) return null
  const targetSet = new Set<string>()
  for (const rawPath of targetPaths) {
    const normalized = normalizeScopedStatusPath(rawPath)
    if (!normalized || normalized === '.') return null
    targetSet.add(normalized)
  }

  const scopedIds = new Set<string>()
  const scopedPaths = new Set<string>()
  for (const file of scoped.changes) {
    scopedIds.add(file.id)
    scopedPaths.add(normalizeScopedStatusPath(changeFilePath(file)))
    if (file.previousPath) scopedPaths.add(normalizeScopedStatusPath(file.previousPath))
  }

  const nextChanges: ChangeFile[] = []
  for (const existing of prior.changes) {
    if (scopedIds.has(existing.id)) continue
    const existingPath = normalizeScopedStatusPath(changeFilePath(existing))
    if (scopedPaths.has(existingPath) || isScopedPathCovered(existingPath, targetSet)) continue
    if (existing.previousPath) {
      const existingPrev = normalizeScopedStatusPath(existing.previousPath)
      if (scopedPaths.has(existingPrev) || isScopedPathCovered(existingPrev, targetSet)) continue
    }
    nextChanges.push(existing)
  }
  for (const file of scoped.changes) {
    nextChanges.push(file)
  }

  return {
    root: scoped.root,
    head: scoped.head,
    branch: scoped.branch,
    stagedRevision: scoped.stagedRevision,
    localLatest: scoped.localLatest ?? prior.localLatest,
    conflict: null,
    changes: nextChanges
  }
}

export interface NativeResult {
  events: LoreEvent[]
  value: unknown
}

export function requiresConfirmation({ command, args }: ActionSpec): boolean {
  if (command === 'lore_scope' && 'request' in args && args.request.action === 'info') return false
  if (command === 'lore_repository_instance_clone' && 'dryRun' in args && args.dryRun) return false
  if (
    (command === 'lore_repository_verify' || command === 'lore_repository_verify_fragment') &&
    (!('heal' in args) || !args.heal)
  )
    return false
  return nativePolicy[command] === 'confirm'
}

function errorForStatus(status: number) {
  if (status === 16) return 'auth_required'
  if (status === 17 || status === 19) return 'reader_permission_denied'
  if (status === 28 || status === 29) return 'reader_offline'
  if (status === 32 || status >= 193) return 'reader_unavailable'
  if (status === 9) return 'reader_unsupported'
  if (status === 111) return 'no_remote'
  if (status === 40) return 'nothing_staged'
  if (status === 41 || status === 44) return 'native_drift'
  if (status === 43) return 'native_conflict_active'
  if (status === 47) return 'native_protected'
  return 'lore_' + status
}

/** 部分旧 DTO 在 result 中嵌套底层操作结果。非零退出码在这里统一转换；不把令牌或原始身份信息带入错误记录。 */
function resultOf(value: unknown): NativeResult {
  // 发布分三步，有可能创建远端成功后配置或推送失败。不得把这些情况报成全部成功。
  if (isRecord(value) && 'pushed' in value && value.pushed === false) {
    if (value.failureCode === 'auth_required') {
      throw new ReaderError('auth_required')
    }
    throw new ReaderError(
      value.configurationUpdated
        ? 'native_publish_push'
        : value.remoteCreated || value.remotePreexisting
          ? 'native_publish_config'
          : 'native_publish_create'
    )
  }
  const result = isRecord(value) && isRecord(value.result) ? value.result : value
  if (isRecord(result) && typeof result.status === 'number' && result.status !== 0)
    throw new ReaderError(errorForStatus(result.status))
  if (typeof result === 'number' && result !== 0) throw new ReaderError(errorForStatus(result))
  return { value, events: isRecord(result) && Array.isArray(result.events) ? (result.events as LoreEvent[]) : [] }
}
let nextRequest = 0
export function createGateway(binding: NativeBinding) {
  const device = <T>(command: DeviceCommand, args: unknown[] = []) =>
    receive<T>(binding.device(command, JSON.stringify(args)))
  const flights = new Map<string, Promise<NativeResult>>()
  const patchQueue = new LatestTaskQueue()
  const contentsQueue = new LatestTaskQueue()
  const highlightCodeQueue = new LatestTaskQueue()
  const highlightDiffQueue = new LatestTaskQueue()
  const highlightCache = new Map<string, NativeHighlightOutput | null>()
  const themePaletteCache = new Map<string, NativeThemePalette>()
  const MAX_HIGHLIGHT_CACHE = 12
  const MAX_CACHED_HIGHLIGHT_SPANS = 8_000
  /** 超过该长度的文本高亮 span 数往往超过缓存上限；跳过 QuickJS 逐字符哈希避免大文件切换白跑数百万次循环。 */
  const MAX_HIGHLIGHT_CACHE_TEXT_LEN = 128 * 1024
  const EMPTY_EVENTS: NativeEvent[] = []

  function highlightKeyHash(text: string): string {
    let hash = 0x811c9dc5
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193)
    }
    return `${text.length}:${(hash >>> 0).toString(16)}`
  }

  function buildCodeHighlightCacheKey(
    language: string,
    schemeId: string,
    appearance: ResolvedTheme,
    text: string
  ): string | null {
    if (schemeId.startsWith('custom:') || text.length > MAX_HIGHLIGHT_CACHE_TEXT_LEN) return null
    return `code|${language}|${schemeId}|${appearance}|${highlightKeyHash(text)}`
  }

  function buildDiffHighlightCacheKey(
    language: string,
    schemeId: string,
    appearance: ResolvedTheme,
    input: { oldText?: string; newText?: string; patch?: string }
  ): string | null {
    if (schemeId.startsWith('custom:')) return null
    if (input.oldText !== undefined || input.newText !== undefined) {
      const oldLen = input.oldText?.length ?? 0
      const newLen = input.newText?.length ?? 0
      if (oldLen + newLen > MAX_HIGHLIGHT_CACHE_TEXT_LEN) return null
      return `diff|${language}|${schemeId}|${appearance}|full:${highlightKeyHash(input.oldText ?? '')}:${highlightKeyHash(input.newText ?? '')}`
    }
    const patchText = input.patch ?? ''
    if (patchText.length > MAX_HIGHLIGHT_CACHE_TEXT_LEN) return null
    return `diff|${language}|${schemeId}|${appearance}|patch:${highlightKeyHash(patchText)}`
  }

  function readHighlightCache(key: string): NativeHighlightOutput | null | undefined {
    const hit = highlightCache.get(key)
    if (hit !== undefined) {
      highlightCache.delete(key)
      highlightCache.set(key, hit)
    }
    return hit
  }

  function writeHighlightCache(key: string, value: NativeHighlightOutput | null) {
    if (value && value.spans.length > MAX_CACHED_HIGHLIGHT_SPANS) return
    if (highlightCache.has(key)) highlightCache.delete(key)
    else if (highlightCache.size >= MAX_HIGHLIGHT_CACHE) {
      const oldest = highlightCache.keys().next().value
      if (oldest !== undefined) highlightCache.delete(oldest)
    }
    highlightCache.set(key, value)
  }

  async function call<K extends Command>(
    command: K,
    args: NativeCalls[K],
    confirmed = false,
    started?: (id: string) => void
  ): Promise<NativeResult> {
    if (!confirmed && requiresConfirmation({ command, args })) throw new ReaderError('native_confirmation_required')
    const action = { command, args }
    // 只读操作允许按完整参数合并；复用同一次 action 序列化结果，避免只读 IPC 两次 JSON.stringify。
    const actionJson = nativePolicy[command] === 'read' ? JSON.stringify(action) : null
    const previous = actionJson ? flights.get(actionJson) : undefined
    if (previous) return previous
    const requestId = 'native-' + Date.now() + '-' + ++nextRequest
    // 进度流使用真实请求号，后台读取同一仓库时不会覆盖正在执行的写入进度。
    started?.(requestId)
    const requestJson = actionJson
      ? `{"requestId":${JSON.stringify(requestId)},"confirmed":${confirmed ? 'true' : 'false'},"action":${actionJson}}`
      : JSON.stringify({ requestId, confirmed, action })
    const pending = receive<unknown>(binding.execute(requestJson)).then(resultOf)
    if (actionJson) flights.set(actionJson, pending)
    try {
      return await pending
    } finally {
      if (actionJson && flights.get(actionJson) === pending) flights.delete(actionJson)
    }
  }

  async function accounts() {
    const result = await call('lore_auth_list', {})
    const identities = await resolveAuthIdentities(result.events, async (authUrl, userIds) => {
      const info = await call('lore_auth_local_user_info', { authUrl, userIds })
      return info.events
    })
    return consolidateAuthIdentities(identities)
  }

  async function buildStatusSnapshot(root: string, result: NativeResult): Promise<StatusSnapshot> {
    const fact = result.events.find((event) => event.tagName === 'repositoryStatusRevision')?.data
    if (!fact) throw new ReaderError('reader_invalid_repository')
    const changes = parseChanges(result.events)
    const stagedRevision = readRevisionId(fact.revisionStaged)
    const needsRecovery =
      changes.some((file) => file.conflict) || Boolean(stagedRevision && readRevisionId(fact.revisionMerged))
    const conflict = needsRecovery
      ? ((await call('lore_conflict_session', { repositoryPath: root })).value as ConflictSession | null)
      : null
    return {
      root,
      changes,
      head: readRevisionId(fact.revision),
      branch: readString(fact.branchName),
      conflict,
      stagedRevision,
      localLatest: readRevisionId(fact.revisionLocal)
    }
  }

  async function status(root: string): Promise<StatusSnapshot> {
    const result = await call('lore_repository_status', { repositoryPath: root })
    return buildStatusSnapshot(root, result)
  }

  async function statusPaths(root: string, paths: string[]): Promise<StatusSnapshot> {
    const result = await call('lore_repository_status_paths', { repositoryPath: root, paths })
    return buildStatusSnapshot(root, result)
  }

  async function directory(root: string, relativePath: string) {
    const result = await call('lore_workspace_directory_entries', { repositoryPath: root, relativePath })
    return result.value as WorkspaceDirectoryEntry[]
  }

  async function readWorkspacePatch(
    root: string,
    file: ChangeFile,
    contextLines = 3,
    ignoreWhitespaceEol = false,
    ignoreWhitespaceInline = ignoreWhitespaceEol
  ) {
    const paths = changeFileOperationPaths([file])
    const { events } = await call('lore_workspace_diff', {
      repositoryPath: root,
      paths,
      contextLines,
      ignoreWhitespaceEol,
      ignoreWhitespaceInline
    })
    const patches = parseWorkingTreeDiffs(events)
    return (
      patches.find((p) => p.path === changeFilePath(file)) ?? patches.find((p) => p.path === file.previousPath) ?? null
    )
  }

  function patch(
    root: string,
    file: ChangeFile,
    contextLines = 3,
    ignoreWhitespaceEol = false,
    ignoreWhitespaceInline = ignoreWhitespaceEol
  ) {
    return patchQueue.run(() =>
      readWorkspacePatch(root, file, contextLines, ignoreWhitespaceEol, ignoreWhitespaceInline)
    )
  }

  /** 批量导出补丁专用直读入口，不占用交互 Diff 预览的 LatestTaskQueue，避免互相打断。 */
  function patchDirect(
    root: string,
    file: ChangeFile,
    contextLines = 3,
    ignoreWhitespaceEol = false,
    ignoreWhitespaceInline = ignoreWhitespaceEol
  ) {
    return readWorkspacePatch(root, file, contextLines, ignoreWhitespaceEol, ignoreWhitespaceInline)
  }
  let contentTicket = 0
  async function readText(root: string, relativePath: string, revision?: string): Promise<string> {
    const args = { repositoryPath: root, relativePath }
    const res = revision
      ? await call('lore_read_revision_text', { ...args, revision })
      : await call('lore_read_workspace_text', args)
    return res.value as string
  }
  function content(root: string, relativePath: string, revision?: string) {
    const ticket = ++contentTicket
    return contentsQueue.run(async () => {
      if (ticket !== contentTicket) throw new SupersededTaskError()
      return readText(root, relativePath, revision)
    })
  }
  /**
   * 展开全文的前后两侧必须作为同一个队列任务顺序读取，并在两侧之间核对序号；
   * 否则切换文件时旧文件的第二侧读取会挤掉新文件的第一侧，导致误报“无法展开全文”。
   */
  function contentPair(
    root: string,
    before: { path: string; revision?: string } | null,
    after: { path: string; revision?: string } | null
  ): Promise<{ oldText: string; newText: string }> {
    const ticket = ++contentTicket
    return contentsQueue.run(async () => {
      if (ticket !== contentTicket) throw new SupersededTaskError()
      const oldText = before ? await readText(root, before.path, before.revision) : ''
      if (ticket !== contentTicket) throw new SupersededTaskError()
      const newText = after ? await readText(root, after.path, after.revision) : ''
      return { oldText, newText }
    })
  }
  async function history(root: string, path: string, revision?: string) {
    const { events } = await call('lore_file_history', { repositoryPath: root, path, revision, length: 100 })
    return parseFileHistory(events)
  }
  function drain(): NativeEvent[] {
    const raw = binding.events()
    if (!raw || raw === '[]') return EMPTY_EVENTS
    const entries: unknown = JSON.parse(raw)
    return Array.isArray(entries) ? (entries as NativeEvent[]) : EMPTY_EVENTS
  }
  // 同一批前后两侧必须顺序进入 Rust 的单文件通道。否则后到的请求可能淘汰前一侧。
  let previewTail: Promise<unknown> = Promise.resolve()
  const previews = new Map<string, { task: Promise<AssetData>; consumers: Set<() => boolean> }>()
  function preview(
    root: string,
    path: string,
    revision?: string,
    metadataOnly = false,
    limit = 20,
    page = 0,
    active: () => boolean = () => true
  ) {
    const key = JSON.stringify([root, path, revision, metadataOnly, limit, page])
    const prior = previews.get(key)
    if (prior) {
      prior.consumers.add(active)
      return prior.task
    }
    // 前后两侧共用通道，不能用“最后一笔”覆盖另一侧。排到队首时跳过已经切走的文件。
    const consumers = new Set([active])
    const task = previewTail
      .then(() => {
        if (![...consumers].some((check) => check())) throw new ReaderError('native_drift')
        return receive<AssetData>(binding.preview(root, path, metadataOnly, limit, page, revision))
      })
      .then((data) => {
        // 解析完成前若最后一个视图已卸载，将不会挂载负责释放的模型画布。
        if (data.model && ![...consumers].some((check) => check())) {
          binding.releaseModel(data.model)
          throw new ReaderError('native_drift')
        }
        return data
      })
      .finally(() => previews.delete(key))
    previewTail = task.catch(() => undefined)
    previews.set(key, { task, consumers })
    return task
  }
  // 深度和方向由共享图模型处理。宿主每次只查询一层直连边，关闭面板便停止发起后续批次。
  function dependencies(args: NativeCalls['lore_file_dependency_list'], active: () => boolean) {
    const { paths, recursive, reverse, tags, depthLimit, revision } = args
    return collectFileDependencyGraph(
      paths,
      { rootFiles: paths, recursive, tags, depthLimit },
      reverse,
      revision ?? '',
      async (batch) => {
        if (!active()) throw new ReaderError('native_drift')
        const { events } = await call('lore_file_dependency_list', {
          ...args,
          paths: batch,
          recursive: false,
          depthLimit: 1
        })
        return parseFileDependencies(events, reverse, false, 1)
      }
    )
  }
  // 相机拖动可能在一个渲染周期内产生许多位置。每个画布各保留最后一次请求，
  // 切换文件时立刻释放句柄，后台已经生成的旧帧也不能写入新的画布。
  function openModel(id: string, present: (frame: string | null) => void) {
    type Camera = [yaw: number, pitch: number, zoom: number, side: number, wire: boolean]
    let latest: Camera | null = null
    let active = true
    let running = false
    async function draw() {
      if (!active || running) return
      running = true
      try {
        while (active && latest) {
          const camera: Camera = latest
          latest = null
          try {
            const image = await binding.modelFrame(id, ...camera)
            if (active) present(image)
          } catch {
            if (active && !latest) present(null)
          }
        }
      } finally {
        running = false
      }
    }
    return {
      request(...camera: Camera) {
        if (!active) return
        latest = camera
        if (!running) void Promise.resolve().then(draw)
      },
      close() {
        if (!active) return
        active = false
        latest = null
        binding.releaseModel(id)
      }
    }
  }
  function peekHighlightCode(
    language: string,
    schemeId: string,
    appearance: ResolvedTheme,
    text: string
  ): NativeHighlightOutput | null | undefined {
    const cacheKey = buildCodeHighlightCacheKey(language, schemeId, appearance, text)
    return cacheKey ? readHighlightCache(cacheKey) : undefined
  }
  async function highlightCode(
    language: string,
    schemeId: string,
    appearance: ResolvedTheme,
    text: string
  ): Promise<NativeHighlightOutput | null> {
    if (!binding.highlightCode) return null
    // 先判断是否允许缓存（跳过自定义热重载主题与超大文本），避免白跑数百万次 QuickJS 哈希循环。
    const cacheKey = buildCodeHighlightCacheKey(language, schemeId, appearance, text)
    if (cacheKey) {
      const cached = readHighlightCache(cacheKey)
      if (cached !== undefined) return cached
    }
    try {
      const result = await highlightCodeQueue.run(async () => {
        const raw = await binding.highlightCode!(language, schemeId, appearance, text)
        return JSON.parse(raw) as NativeHighlightOutput
      })
      if (result?.palette && !schemeId.startsWith('custom:')) {
        themePaletteCache.set(`${schemeId}|${appearance}`, result.palette)
      }
      if (cacheKey) writeHighlightCache(cacheKey, result)
      return result
    } catch {
      return null
    }
  }
  function peekHighlightDiff(
    language: string,
    schemeId: string,
    appearance: ResolvedTheme,
    input: { oldText?: string; newText?: string; patch?: string }
  ): NativeHighlightOutput | null | undefined {
    const cacheKey = buildDiffHighlightCacheKey(language, schemeId, appearance, input)
    return cacheKey ? readHighlightCache(cacheKey) : undefined
  }
  async function highlightDiff(
    language: string,
    schemeId: string,
    appearance: ResolvedTheme,
    input: { oldText?: string; newText?: string; patch?: string }
  ): Promise<NativeHighlightOutput | null> {
    if (!binding.highlightDiff) return null
    const cacheKey = buildDiffHighlightCacheKey(language, schemeId, appearance, input)
    if (cacheKey) {
      const cached = readHighlightCache(cacheKey)
      if (cached !== undefined) return cached
    }
    try {
      const result = await highlightDiffQueue.run(async () => {
        const raw = await binding.highlightDiff!(
          language,
          schemeId,
          appearance,
          input.oldText ?? null,
          input.newText ?? null,
          input.patch ?? null
        )
        return JSON.parse(raw) as NativeHighlightOutput
      })
      if (result?.palette && !schemeId.startsWith('custom:')) {
        themePaletteCache.set(`${schemeId}|${appearance}`, result.palette)
      }
      if (cacheKey) writeHighlightCache(cacheKey, result)
      return result
    } catch {
      return null
    }
  }
  function peekThemePalette(schemeId: string, appearance: ResolvedTheme): NativeThemePalette | null {
    if (schemeId.startsWith('custom:')) return null
    return themePaletteCache.get(`${schemeId}|${appearance}`) ?? null
  }
  async function themePalette(schemeId: string, appearance: ResolvedTheme): Promise<NativeThemePalette | null> {
    if (!binding.themePalette) return null
    const cacheKey = schemeId.startsWith('custom:') ? null : `${schemeId}|${appearance}`
    if (cacheKey) {
      const hit = themePaletteCache.get(cacheKey)
      if (hit) return hit
    }
    try {
      const palette = JSON.parse(await binding.themePalette(schemeId, appearance)) as NativeThemePalette
      if (cacheKey) themePaletteCache.set(cacheKey, palette)
      return palette
    } catch {
      return null
    }
  }
  function cancelReadQueues() {
    patchQueue.cancelPending()
    contentsQueue.cancelPending()
    highlightCodeQueue.cancelPending()
    highlightDiffQueue.cancelPending()
  }
  async function releaseRepository(root: string, clearHighlights = false): Promise<void> {
    if (clearHighlights) {
      highlightCache.clear()
      cancelReadQueues()
    }
    if (!root || !binding.releaseRepository) return
    try {
      await binding.releaseRepository(root)
    } catch {
      // 仓库缓存可能已过期或目录已删除，释放失败不阻塞前端切仓或关闭标签。
    }
  }
  const listColorSchemes = () => device<CustomColorSchemeListResult>('color_schemes_list')
  const importColorScheme = (sourcePath: string) => device<CustomColorScheme>('color_schemes_import', [sourcePath])
  const deleteColorScheme = (id: string) => device<null>('color_schemes_delete', [id])
  const openColorSchemesDirectory = () => device<null>('color_schemes_open_directory')

  return {
    call,
    accounts,
    status,
    statusPaths,
    directory,
    patch,
    patchDirect,
    content,
    contentPair,
    history,
    drain,
    preview,
    device,
    dependencies,
    openModel,
    peekHighlightCode,
    highlightCode,
    peekHighlightDiff,
    highlightDiff,
    peekThemePalette,
    themePalette,
    cancelReadQueues,
    releaseRepository,
    listColorSchemes,
    importColorScheme,
    deleteColorScheme,
    openColorSchemesDirectory
  }
}

export type Gateway = ReturnType<typeof createGateway>
