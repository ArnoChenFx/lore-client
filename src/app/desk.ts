import { createHash } from 'crypto'

import { computed, signal, type ViewRef } from 'nsh'

import type { ReaderState, ReaderController } from '../features/native-reader'
import { toolsToDetect, launchableTools, type ToolMode } from '../features/native-reader/externalTools'
import type { AppLocale } from '../i18n/locales/zh-CN'
import { nativePolicy, type NativeCalls } from '../services/lore/nativeCalls'
import {
  type Gateway,
  type NativeResult,
  type Command,
  type StatusSnapshot,
  type ActionSpec,
  hasExternalRevisionDrift,
  mergeScopedStatusSnapshot,
  requiresConfirmation,
  sameStatusSnapshot
} from '../services/lore/nativeGateway'
import { ReaderError } from '../services/lore/nativeReader'
import { readString } from '../services/lore/utils'
import {
  advanceOperationProgress,
  changeFileOperationPaths,
  changeFilePath,
  EMPTY_COMMIT_MESSAGE_DRAFT,
  reconcileCommitMessageDrafts,
  updateCommitMessageDraft,
  type ActiveOperationProgress,
  type CommitMessageDraft,
  type CommitMessageDraftStore
} from '../shared/portable'
import type { AvailableExternalTool } from '../types'
import type {
  NativeDesktopOptions as Options,
  ChangeFile,
  NativeReaderBranch,
  LoreTag,
  LoreRevisionHistoryEntry
} from '../types'

export type Word = keyof AppLocale['nativeUi']
export type Field = keyof AppLocale['nativeFields']
export type Values = Record<string, unknown>
export interface FileLockInfo {
  path: string
  owner: string
  lockedAt: number | null
}
export type MenuAnchor = ViewRef | { x: number; y: number }
export type FileMenuSource = 'revision-changes' | 'revision-files' | 'local-changes' | 'workspace-files'
export type Target = {
  branch?: NativeReaderBranch
  tag?: LoreTag
  revision?: LoreRevisionHistoryEntry
  files?: ChangeFile[]
  path?: string
  directory?: boolean
  deletedOnly?: boolean
  source?: FileMenuSource
  revisionPaths?: string[]
}
export interface Form {
  command: Command
  values: Values
  fixed: string[]
  impact?: Word
  root: string
  preview?: NativeResult
}
export type SettingsPage = 'general' | 'accounts' | 'integrations' | 'storage' | 'maintenance'
type SettingsPanel = { kind: 'settings'; page?: SettingsPage } | { kind: 'tools'; initial?: number }
export type Popup =
  | SettingsPanel
  | { kind: 'graph'; args: NativeCalls['lore_file_dependency_list'] }
  | { kind: 'form'; form: Form }
  | { kind: 'references'; target: Target; point?: MenuAnchor; align?: 'start' | 'end' }
  | { kind: 'result'; command: Command; result: NativeResult; server?: string }
  | {
      kind: 'activity' | 'search' | 'commands' | 'about' | 'update'
    }
  | { kind: 'log'; path: string }
  | { kind: 'tagDetails'; tag: LoreTag }
  | {
      kind: 'confirm'
      action: ActionSpec
      impact: Word
      root: string
      pushBranch?: string
      publishBinding?: { authUrl: string; userId: string }
      returnPage?: SettingsPage
      returnTool?: number
      parent?: SettingsPanel
    }
export const DEFAULT_AUDIO_VOLUME = 0.3

export const defaults: Options = {
  bindings: [],
  recentRoots: [],
  openRoots: [],
  view: 'history',
  stageSplit: 0.58,
  changesWidth: 385,
  browserWidth: 345,
  identity: '',
  server: 'lore://127.0.0.1:41337',
  binaryLimit: 20,
  binaryDiff: true,
  autoCheckUpdates: true,
  contextLines: 3,
  ignoreWhitespace: false,
  ignoreWhitespaceEol: false,
  ignoreWhitespaceInline: false,
  expandFullFile: false,
  darkColorScheme: 'lore-diff-dark',
  lightColorScheme: 'lore-diff-light',
  flatHistory: true,
  localChangesDiffVisible: true,
  revisionChangesDiffVisible: true,
  localChangesPushAfterCommit: true,
  localChangesCommitMessageHeight: 96,
  audioVolume: DEFAULT_AUDIO_VOLUME,
  localChangesCollapsedDirectories: [],
  diffTool: '',
  mergeTool: '',
  watch: true,
  repositoryTabCustomizations: []
}

export function failure(error: unknown) {
  return error instanceof ReaderError ? error.code : 'reader_unavailable'
}

function noteFor(name: Command): Word {
  const notes = new Map<Command, Word>(
    Object.entries({
      lore_branch_switch: 'checkoutImpact',
      lore_revision_checkout: 'checkoutImpact',
      lore_sync: 'syncImpact',
      lore_push: 'pushImpact',
      lore_discard_workspace_files: 'discardImpact',
      lore_file_reset: 'discardImpact',
      lore_branch_merge: 'mergeImpact',
      lore_branch_reset: 'resetImpact',
      lore_branch_archive: 'archiveImpact',
      lore_auth_clear: 'clearImpact',
      lore_revision_cherry_pick: 'pickImpact',
      lore_revision_revert: 'revertImpact',
      lore_revision_bisect: 'bisectImpact',
      lore_revision_restore: 'restoreImpact',
      lore_repository_view_apply: 'viewImpact',
      lore_repository_publish: 'publishImpact',
      lore_commit: 'commitImpact',
      lore_write_patch_file: 'replacePatch'
    } satisfies Partial<Record<Command, Word>>) as [Command, Word][]
  )
  return notes.get(name) ?? 'writeImpact'
}

interface Activity {
  id: number
  command: Command
  phase: Word
  root: string
  start: number
  detail?: string
}

/** 只影响本地工作区/暂存区而不改变 HEAD、分支、标签、历史或配置的写入命令。 */
const WORKSPACE_ONLY_MUTATIONS = new Set<Command>([
  'lore_stage',
  'lore_unstage',
  'lore_stage_move',
  'lore_discard_workspace_files',
  'lore_ignore_paths',
  'lore_file_unmergeable_set'
])

/** 仅修改暂存区标记而不改变工作区磁盘文件内容或 HEAD 的命令，无需触发 Diff/预览重载。 */
const STAGE_ONLY_MUTATIONS = new Set<Command>(['lore_stage', 'lore_unstage', 'lore_stage_move'])

function sameStringMap(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false
  }
  return true
}

/** 大仓库小批量暂存/取消暂存启用局部 Status 增量回读的变更规模与目标路径数阈值。 */
const SCOPED_STATUS_MIN_CHANGES = 200
const SCOPED_STATUS_MAX_PATHS = 64

function scopedStagePaths(
  command: Command,
  args: Values,
  priorSnapshot: StatusSnapshot | null,
  owner: string
): string[] | null {
  if (command !== 'lore_stage' && command !== 'lore_unstage') return null
  if (!priorSnapshot || priorSnapshot.root !== owner || priorSnapshot.conflict) return null
  if (priorSnapshot.changes.length < SCOPED_STATUS_MIN_CHANGES) return null
  const rawPaths = 'paths' in args && Array.isArray(args.paths) ? args.paths : null
  if (!rawPaths || !rawPaths.length || rawPaths.length > SCOPED_STATUS_MAX_PATHS) return null
  const paths: string[] = []
  for (const item of rawPaths) {
    if (typeof item !== 'string') return null
    const normalized = item.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (!normalized || normalized === '.') return null
    paths.push(normalized)
  }
  const targetSet = new Set(paths)
  // 删除或移动/重命名可能触发祖先空目录提升或跨路径配对归一化，走工作区全量扫描保证结构状态完全一致。
  for (const file of priorSnapshot.changes) {
    if (file.status !== 'deleted' && file.status !== 'renamed') continue
    const filePath = changeFilePath(file)
    if (targetSet.has(filePath) || (file.previousPath && targetSet.has(file.previousPath))) {
      return null
    }
    for (const target of paths) {
      if (filePath.startsWith(target + '/') || file.previousPath?.startsWith(target + '/')) {
        return null
      }
    }
  }
  return paths
}

export interface PreviewFindHandle {
  open: (target?: 'old' | 'new') => void
  close: () => void
  isOpen: () => boolean
  findNext?: () => void
  findPrevious?: () => void
}

/** 每个原生窗口持有自己的路由、请求序号和消息流。切换仓库不改变等待确认动作的目标。 */
export function createDesk(state: () => ReaderState, controller: ReaderController, gateway: Gateway) {
  const root = computed(() => state().workspace?.root ?? '')
  const options = computed(() => state().prefs.desktop ?? defaults)
  const status = signal<StatusSnapshot | null>(null)
  const previewFindHandles: PreviewFindHandle[] = []
  const activePreviewFind = signal<PreviewFindHandle | null>(null)
  function registerPreviewFind(handle: PreviewFindHandle): () => void {
    previewFindHandles.push(handle)
    activePreviewFind.set(handle)
    return () => {
      const idx = previewFindHandles.indexOf(handle)
      if (idx >= 0) previewFindHandles.splice(idx, 1)
      activePreviewFind.set(previewFindHandles.length ? previewFindHandles[previewFindHandles.length - 1]! : null)
    }
  }
  // 外部程序只按已配置模板探测，命中记录限于本次进程，不写入偏好。切换配置时废弃旧结果。
  const detectedTools = signal<AvailableExternalTool[]>([])
  const detecting = signal(false)
  const detectionError = signal(false)
  let detectionTimer: ReturnType<typeof setTimeout> | undefined
  let toolTicket = 0
  function detectTools(delay = 0) {
    const ticket = ++toolTicket
    if (detectionTimer) clearTimeout(detectionTimer)
    detecting.set(true)
    detectionError.set(false)
    detectedTools.set([])
    detectionTimer = setTimeout(() => {
      void (async () => {
        try {
          const tools = toolsToDetect(options())
          const results = tools.length
            ? ((await gateway.call('lore_detect_external_tools', { tools })).value as AvailableExternalTool[])
            : []
          if (!disposed && ticket === toolTicket) detectedTools.set(results)
        } catch {
          if (!disposed && ticket === toolTicket) detectionError.set(true)
        } finally {
          if (!disposed && ticket === toolTicket) detecting.set(false)
        }
      })()
    }, delay)
  }
  function externalTools(mode: ToolMode) {
    return launchableTools(options(), mode, detectedTools())
  }
  const authorNames = signal(new Map<string, string>())
  // 记录当前仓库 .lore/config.toml 中显式配置的提交身份，供本地更改提交栏按“仓库 > 客户端默认”真实优先级展示。
  const repositoryIdentity = signal('')
  // 按仓库相对路径缓存当前分支的协作文件锁，供本地更改、文件树与右键菜单实时显示锁归属。
  const locks = signal<Map<string, FileLockInfo>>(new Map())
  const lockEpoch = signal(0)
  let lockTicket = 0
  function normalizeLockPath(raw: string): string {
    return raw.replaceAll('\\', '/').replace(/^\.\//, '')
  }
  async function loadLocks(targetRoot = root(), branch = state().workspace?.branch ?? '', force = false) {
    const ticket = ++lockTicket
    if (!targetRoot || !branch) {
      if (root() === targetRoot) locks.set(new Map())
      return
    }
    if (!force && state().workspace?.remoteState !== 'online') {
      if (root() === targetRoot) locks.set(new Map())
      return
    }
    try {
      const { events } = await gateway.call('lore_lock_file_query', { repositoryPath: targetRoot, branch })
      if (disposed || ticket !== lockTicket || root() !== targetRoot) return
      const next = new Map<string, FileLockInfo>()
      for (const event of events) {
        if (event.tagName !== 'lockFileQuery') continue
        const path = normalizeLockPath(readString(event.data.path))
        if (!path) continue
        const owner = readString(event.data.owner)
        const lockedAt =
          typeof event.data.lockedAt === 'number'
            ? event.data.lockedAt
            : typeof event.data.timestamp === 'number'
              ? event.data.timestamp
              : null
        next.set(path, { path, owner, lockedAt })
      }
      locks.set(next)
    } catch {
      // 协作锁查询属于附加在线状态，离线或网络瞬时不可达时静默忽略，不覆盖主错误栏。
    }
  }
  let identityTicket = 0
  async function loadRepositoryIdentity(targetRoot = root()) {
    const ticket = ++identityTicket
    if (!targetRoot) {
      repositoryIdentity.set('')
      return
    }
    try {
      const { events } = await gateway.call('lore_repository_config_get', {
        repositoryPath: targetRoot,
        key: 'identity'
      })
      if (disposed || ticket !== identityTicket || root() !== targetRoot) return
      const value = events.find((e) => e.tagName === 'repositoryConfigValue')?.data.value
      repositoryIdentity.set(typeof value === 'string' ? value.trim() : '')
    } catch {
      if (!disposed && ticket === identityTicket && root() === targetRoot) repositoryIdentity.set('')
    }
  }
  let authorTicket = 0
  // 缓存以仓库和当前绑定账户为作用域，不能使用当前提交身份回填历史作者。
  async function authors(revalidateOnline = false) {
    const workspace = state().workspace
    const request = ++authorTicket
    if (!workspace?.id) return
    const binding = options().bindings.find((b) => b.repositoryPath === workspace.root)
    const ids = [
      ...new Set(
        workspace.entries.map((e) => e.authorIdentity).filter((id) => id && !id.includes('@') && id.length <= 512)
      )
    ].slice(0, 1000)
    if (!ids.length) return
    try {
      const key = createHash('sha256')
        .update(JSON.stringify([workspace.id, binding?.authUrl, binding?.userId]))
        .digest('hex')
      const cached = await gateway.device<Array<{ userId: string; displayName: string }>>(
        'lore_revision_author_cache_get',
        [key, ids]
      )
      if (disposed || authorTicket !== request || root() !== workspace.root) return
      const names = new Map(cached.map((entry) => [entry.userId, entry.displayName]))
      if (!sameStringMap(authorNames(), names)) authorNames.set(new Map(names))
      // 常规打开与后台同步仅补查未命中的作者 ID；用户显式刷新且在线时重校验全量作者以同步远端改名。
      const targetIds =
        revalidateOnline && workspace.remoteState === 'online' ? ids : ids.filter((id) => !names.has(id))
      if (!targetIds.length) return
      if (!binding && workspace.remoteState !== 'online') return
      const command =
        workspace.remoteState === 'online' ? 'lore_auth_user_info' : 'lore_auth_repository_local_user_info'
      const { events } = await gateway.call(command, { repositoryPath: workspace.root, userIds: targetIds })
      if (disposed || authorTicket !== request || root() !== workspace.root) return
      const idSet = new Set(targetIds)
      const resolved = events
        .filter((e) => e.tagName === 'authUserInfo')
        .map((e) => ({ userId: readString(e.data.id), displayName: readString(e.data.name) }))
        .filter((item) => idSet.has(item.userId) && item.displayName && item.displayName !== item.userId)
      for (const item of resolved) names.set(item.userId, item.displayName)
      if (!sameStringMap(authorNames(), names)) authorNames.set(names)
      if (resolved.length) await gateway.device('lore_revision_author_cache_store', [key, resolved])
    } catch {
      /* 仅补全显示名，缓存或网络失败时保留原始历史身份。 */
    }
  }
  // 宿主工具在弹层中打开，主工作区在工具关闭后保留原有选区和滚动位置。
  // 整个窗口只维护一个分钟时钟，虚拟列表的每个单元格不再单独计时。
  const now = signal(Date.now())
  const minute = setInterval(() => now.set(Date.now()), 60000)
  const width = signal(1280)
  const overview = signal<'allBranches' | 'allTags' | null>(null)
  function showOverview(view: 'allBranches' | 'allTags') {
    tab.set('history')
    overview.set(view)
  }
  const tab = signal<Options['view']>('history')
  const popup = signal<Popup | null>(null)
  const toolIndex = signal(0)
  // 全局错误保留在工作区。只有在当前面板发起的操作失败时才在弹层内部同步展示错误。
  const failedPanel = signal<Popup | null>(null)
  const panelError = () => popup() !== null && popup() === failedPanel() && !!error()
  const error = signal('')
  const busy = signal<Command | null>(null)
  const loading = signal(false)
  // 仅保存结构化进度快照，文案在状态栏与活动面板渲染期按当前语言实时格式化。
  const progress = signal<ActiveOperationProgress | null>(null)
  const history = signal<Activity[]>([])
  const authUrl = signal<{ code: string; url: string } | null>(null)
  const epoch = signal(0)
  const revisionSelection = signal<{ key: string; paths: string[]; primary: string; anchor: string | null } | null>(
    null
  )
  const fileFocus = signal('')
  const notice = signal<Word | null>(null)
  const showingPicker = signal(false)
  const commitDrafts = signal<CommitMessageDraftStore>(new Map())
  const conflictByRoot = new Map<string, boolean>()
  const committed = signal(0)
  function syncCommitDrafts(openRoots = options().openRoots) {
    const keys = new Set<string>(openRoots)
    const activeRoot = root()
    if (activeRoot) keys.add(activeRoot)
    const sources = [...keys].map((repositoryKey) => ({
      repositoryKey,
      conflictActive: conflictByRoot.get(repositoryKey) ?? false
    }))
    const next = reconcileCommitMessageDrafts(commitDrafts(), sources)
    if (next !== commitDrafts()) commitDrafts.set(next)
  }
  function commitDraft(repositoryRoot = root()): CommitMessageDraft {
    if (!repositoryRoot) return EMPTY_COMMIT_MESSAGE_DRAFT
    return commitDrafts().get(repositoryRoot)?.draft ?? EMPTY_COMMIT_MESSAGE_DRAFT
  }
  function setCommitDraft(draft: CommitMessageDraft, repositoryRoot = root()) {
    if (!repositoryRoot) return
    const next = updateCommitMessageDraft(
      commitDrafts(),
      repositoryRoot,
      conflictByRoot.get(repositoryRoot) ?? false,
      draft
    )
    if (next !== commitDrafts()) commitDrafts.set(next)
  }
  let sequence = 0,
    nextActivityId = 0,
    disposed = false
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let drainTimer: ReturnType<typeof setTimeout> | undefined
  let activeRequest = ''
  let subscription = ''
  let watching = false
  let lastScanFinishedAt = 0
  function notify(text: Word | null) {
    if (noticeTimer) clearTimeout(noticeTimer)
    notice.set(text)
    if (text) noticeTimer = setTimeout(() => notice.set(null), 4400)
  }
  function save(next: Partial<Options>) {
    controller.configure({ desktop: { ...options(), ...next } })
  }
  function flushLayout() {
    controller.flushResize()
  }
  function resize(value: Partial<Options>) {
    // 立即同步内存偏好、仅防抖磁盘写入，避免多方向拖拽、折叠目录与快速切页互相覆盖或写回旧状态。
    controller.resize({ desktop: { ...options(), ...value } })
  }
  function activate(view: Options['view']) {
    if (tab() === view && !overview()) return
    overview.set(null)
    tab.set(view)
    // 视图切换偏好走防抖合并落盘，避免快速切页时同步反复写配置文件。
    if (options().view !== view) resize({ view })
    const activeRoot = root()
    const needsScan =
      (view === 'changes' || view === 'browse') &&
      options().watch !== false &&
      (status()?.root !== activeRoot || Date.now() - lastScanFinishedAt >= 2000)
    if (activeRoot && !busy() && needsScan) void scanQuiet()
  }
  function clearHistory() {
    history.set(history().filter((item) => ['queued', 'running', 'streaming'].includes(item.phase)))
  }
  function track(command: Command, phase: Word, owner: string, start: number, detail?: string) {
    const current = history()
    const existing = current.find((item) => item.start === start && item.command === command)
    const id = existing ? existing.id : ++nextActivityId
    history.set(
      [{ id, command, phase, root: owner, start, detail }, ...current.filter((item) => item.id !== id)].slice(0, 100)
    )
  }
  function scheduleDrain() {
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer)
      drainTimer = undefined
    }
    if (disposed) return
    // 仅在执行操作、切换通知订阅或保持远端通知订阅时按需调度事件消费；本地仓库空闲或欢迎页零轮询唤醒。
    const interval = busy() || watching ? 180 : subscription ? 1200 : 0
    if (!interval) return
    drainTimer = setTimeout(() => {
      drainTimer = undefined
      if (disposed) return
      drain()
      scheduleDrain()
    }, interval)
  }
  async function watch() {
    if (watching) return
    watching = true
    scheduleDrain()
    const desired = () => (!disposed && state().workspace?.remoteState === 'online' ? root() : '')
    try {
      while (subscription !== desired()) {
        if (subscription) {
          const old = subscription
          subscription = ''
          try {
            await gateway.call('lore_notification_unsubscribe', { repositoryPath: old })
          } catch {
            // 上游已断开或仓库关闭时取消订阅可能失败，不阻塞切换新订阅。
          }
          continue
        }
        const next = desired()
        if (!next) break
        await gateway.call('lore_notification_subscribe', { repositoryPath: next })
        subscription = next
      }
    } catch {
      // 远端通知属于附加实时能力，订阅失败时静默降级，避免打断离线或本地工作流（与 Tauri 对齐）。
    } finally {
      watching = false
      scheduleDrain()
    }
  }
  function drain() {
    for (const { name, payload } of gateway.drain()) {
      if (name === 'authUrl')
        authUrl.set({
          code: typeof payload.userCode === 'string' ? payload.userCode : '',
          url: typeof payload.url === 'string' ? payload.url : ''
        })
      if (name === 'authDismiss') authUrl.set(null)
      if (name === 'reauth') error.set('auth_required')
      if (name === 'notification' && payload.repositoryPath === root()) {
        if (refreshTimer) clearTimeout(refreshTimer)
        refreshTimer = setTimeout(() => {
          if (!busy() && subscription === root()) void refresh()
        }, 500)
      }
      if (name === 'operation' && busy() && payload.requestId === activeRequest && payload.phase === 'streaming') {
        const item = history()[0]
        if (!item || item.command !== busy() || !['queued', 'running', 'streaming'].includes(item.phase)) continue
        const event = payload.event as { tagName?: string; data?: Record<string, unknown> } | undefined
        const next = advanceOperationProgress(progress(), event?.tagName, event?.data, Date.now())
        if (next !== progress()) progress.set(next)
        if (item.phase !== 'streaming') track(item.command, 'streaming', item.root, item.start)
      }
    }
  }
  function setStatusSnapshot(next: StatusSnapshot | null): boolean {
    if (sameStatusSnapshot(status(), next)) return false
    status.set(next)
    return true
  }
  let lastScanDurationMs = 0
  function pollIntervalMs(focused = true): number {
    const base = focused ? (tab() === 'history' ? 5000 : 3000) : 15000
    const changeCount = status()?.changes.length ?? 0
    if (changeCount < 1000 && lastScanDurationMs <= 250) return base
    // 变更规模达到上千或单次扫描耗时明显上升时按实测耗时自适应降频，
    // 避免后台轮询与用户主动暂存争抢同一仓库的 Lore 读写锁。
    const multiplier = focused ? 4 : 6
    const adaptive = Math.max(base, Math.round(lastScanDurationMs * multiplier))
    return Math.min(20000, Math.max(base, adaptive))
  }
  let quietScanInFlight = false
  let pendingForceReloadPreview = false
  let syncingExternalRevision = false
  async function syncWorkspaceAfterExternalRevisionChange(path: string) {
    if (syncingExternalRevision || disposed || path !== root()) return
    syncingExternalRevision = true
    try {
      await controller.open(path)
      if (path !== root() || disposed) return
      epoch.update((n) => n + 1)
      void authors()
      void loadRepositoryIdentity(path)
      void loadLocks(path, state().workspace?.branch ?? '')
      void watch()
    } finally {
      syncingExternalRevision = false
    }
  }
  /** 后台静默扫描工作区状态：检测外部 CLI 提交/切分支与磁盘变更，避免打断当前交互。 */
  async function scanQuiet(scanOptions?: { forceReloadPreview?: boolean }) {
    const path = root()
    if (!path || disposed || busy() || loading() || popup() || state().busy === 'opening') return
    if (quietScanInFlight) {
      // 若窗口重新聚焦的强制刷新恰好遇上在途轮询，记下标记待本次扫描结束立即补刷预览，不丢失焦点刷新。
      if (scanOptions?.forceReloadPreview) pendingForceReloadPreview = true
      return
    }
    quietScanInFlight = true
    const ticket = sequence
    const scanStartedAt = Date.now()
    try {
      const next = await gateway.status(path)
      if (ticket !== sequence || path !== root() || disposed || busy()) return
      lastScanFinishedAt = Date.now()
      lastScanDurationMs = lastScanFinishedAt - scanStartedAt
      const shouldForce = Boolean(scanOptions?.forceReloadPreview || pendingForceReloadPreview)
      pendingForceReloadPreview = false
      const revisionDrifted = hasExternalRevisionDrift(state().workspace, status(), next)
      const changed = setStatusSnapshot(next)
      if (changed || revisionDrifted) {
        conflictByRoot.set(path, Boolean(next.conflict))
        syncCommitDrafts()
        if (next.conflict && tab() !== 'changes') activate('changes')
      }
      if (revisionDrifted) {
        // 外部 Lore CLI 提交、切分支或重置推进了修订指针，同步刷新历史列表、分支与标签。
        await syncWorkspaceAfterExternalRevisionChange(path)
      } else if (changed) {
        epoch.update((n) => n + 1)
      } else if (shouldForce && (tab() === 'changes' || tab() === 'browse')) {
        // 已修改文件在外部编辑器中再次保存时，路径与状态不变但正文已变；窗口切回前景时刷新 Diff / 文件预览。
        epoch.update((n) => n + 1)
      }
    } catch {
      // 后台自动扫描遇到瞬时磁盘占用或仓库关闭时静默忽略，不打断用户当前界面。
    } finally {
      quietScanInFlight = false
      pendingForceReloadPreview = false
    }
  }
  async function scan() {
    const path = root()
    if (!path) return
    const id = ++sequence
    loading.set(true)
    const scanStartedAt = Date.now()
    try {
      const next = await gateway.status(path)
      if (id !== sequence || path !== root() || disposed) return
      lastScanFinishedAt = Date.now()
      lastScanDurationMs = lastScanFinishedAt - scanStartedAt
      const revisionDrifted = hasExternalRevisionDrift(state().workspace, status(), next)
      // 状态未变化时复用已有快照，避免未变更列表重建与滚动条跳动。
      setStatusSnapshot(next)
      conflictByRoot.set(path, Boolean(next.conflict))
      syncCommitDrafts()
      if (next.conflict && tab() !== 'changes') activate('changes')
      if (revisionDrifted) {
        await syncWorkspaceAfterExternalRevisionChange(path)
      }
      return next
    } catch (e) {
      if (id === sequence) error.set(failure(e))
    } finally {
      if (id === sequence) loading.set(false)
    }
  }
  /** 仅按受影响路径向 Lore 读取真实局部 Status 并增量合并；若发生漂移或错误则回退全量 scan。 */
  async function scanScoped(paths: string[], priorSnapshot: StatusSnapshot): Promise<StatusSnapshot | undefined> {
    const path = root()
    if (!path || path !== priorSnapshot.root) return scan()
    const id = ++sequence
    try {
      const scoped = await gateway.statusPaths(path, paths)
      if (id !== sequence || path !== root() || disposed) return
      const merged = mergeScopedStatusSnapshot(priorSnapshot, scoped, paths)
      if (!merged) return scan()
      lastScanFinishedAt = Date.now()
      setStatusSnapshot(merged)
      conflictByRoot.set(path, Boolean(merged.conflict))
      syncCommitDrafts()
      return merged
    } catch {
      if (id !== sequence || path !== root() || disposed) return
      return scan()
    }
  }
  async function refresh() {
    if (!root()) return
    const current = root()
    await controller.open(current)
    if (root() !== current || disposed) return
    void authors(true)
    void loadRepositoryIdentity(current)
    void loadLocks(current, state().workspace?.branch ?? '')
    void watch()
    // 先等待状态快照刷新完成再递增 epoch，避免 Diff 与文件浏览视图在旧快照上提前触发一次冗余读取。
    const next = await scan()
    if (root() === current && !disposed) epoch.update((n) => n + 1)
    return next
  }
  async function open(path: string) {
    if (!path || busy() || state().busy === 'opening') return
    error.set('')
    const previous = state().workspace
    await controller.open(path)
    const workspace = state().workspace
    if (!workspace || workspace === previous) return
    const switchedRepo = previous?.root !== workspace.root
    if (previous && switchedRepo) {
      // 仅在确认切换到新仓库后再取消旧仓库的在途读取队列并释放后端缓存，避免打开失败中断当前工作区。
      void gateway.releaseRepository(previous.root, true)
    }
    ++sequence
    lastScanDurationMs = 0
    lastScanFinishedAt = 0
    loading.set(false)
    setStatusSnapshot(null)
    revisionSelection.set(null)
    fileFocus.set('')
    popup.set(null)
    showingPicker.set(false)
    authorNames.set(new Map())
    repositoryIdentity.set('')
    locks.set(new Map())
    void authors()
    void loadRepositoryIdentity(workspace.root)
    void loadLocks(workspace.root, workspace.branch)
    const key = workspace.root
    const { openRoots, recentRoots, view } = options()
    save({
      openRoots: openRoots.includes(key) ? openRoots : [...openRoots, key].slice(-60),
      recentRoots: [key, ...recentRoots.filter((p) => p !== key)].slice(0, 30)
    })
    overview.set(null)
    tab.set(view === 'tools' ? 'history' : view)
    void watch()
    await scan()
    // 切换不同仓库时 root 变化已触发视图重建与重新读取；仅重新打开同一仓库时再递增 epoch。
    if (!switchedRepo && root() === workspace.root && !disposed) epoch.update((n) => n + 1)
  }
  async function closeTab(path: string) {
    if (!path || busy() || state().busy === 'opening') return
    const roots = options().openRoots.filter((item) => item !== path)
    conflictByRoot.delete(path)
    if (root() !== path) {
      save({ openRoots: roots })
      syncCommitDrafts(roots)
      // 关闭后台标签只释放该仓库后端上下文，保留当前活跃仓库的语法高亮缓存与在途读取。
      void gateway.releaseRepository(path, false)
      return
    }
    controller.close()
    void gateway.releaseRepository(path, true)
    ++sequence
    lastScanDurationMs = 0
    lastScanFinishedAt = 0
    loading.set(false)
    setStatusSnapshot(null)
    revisionSelection.set(null)
    repositoryIdentity.set('')
    locks.set(new Map())
    syncCommitDrafts(roots)
    const next = roots.at(-1)
    controller.configure({ lastRoot: next ?? null, desktop: { ...options(), openRoots: roots } })
    if (next) await open(next)
    else void watch()
  }
  async function closeOtherTabs(path: string) {
    if (!path || busy() || state().busy === 'opening') return
    const activeRoot = root()
    const removedRoots = options().openRoots.filter((item) => item !== path)
    for (const key of [...conflictByRoot.keys()]) {
      if (key !== path) conflictByRoot.delete(key)
    }
    save({ openRoots: [path] })
    syncCommitDrafts([path])
    for (const removed of removedRoots) {
      void gateway.releaseRepository(removed, removed === activeRoot)
    }
    if (activeRoot !== path) await open(path)
  }
  function closeAllTabs() {
    if (busy() || state().busy === 'opening') return
    const activeRoot = root()
    const removedRoots = [...new Set([...options().openRoots, ...(activeRoot ? [activeRoot] : [])])]
    conflictByRoot.clear()
    controller.close()
    for (const removed of removedRoots) {
      void gateway.releaseRepository(removed, removed === activeRoot)
    }
    ++sequence
    lastScanDurationMs = 0
    lastScanFinishedAt = 0
    loading.set(false)
    setStatusSnapshot(null)
    revisionSelection.set(null)
    repositoryIdentity.set('')
    locks.set(new Map())
    syncCommitDrafts([])
    controller.configure({ lastRoot: null, desktop: { ...options(), openRoots: [] } })
    void watch()
  }
  function makeForm(command: Command, values: Values = {}, fixed: string[] = [], impact?: Word): Form {
    const ws = state().workspace
    const opts = options()
    const defaults = {
      branch: ws?.branch ?? '',
      serverUrl: opts.server,
      remoteUrl: opts.server,
      defaultIdentity: opts.identity,
      tokenType: 'Bearer',
      limit: 100,
      length: 100,
      contextLines: opts.contextLines,
      dependencyDepthLimit: 0,
      depthLimit: 0,
      expectedRevision: ws?.head,
      previousRevision: ws?.head,
      previousBranch: ws?.branch,
      expectedWorkspaceRevision: ws?.head
    }
    if (command === 'lore_repository_config_update') defaults.remoteUrl = ''
    return { command, values: { ...defaults, ...values }, root: root(), fixed, impact }
  }
  function form(command: Command, values: Values = {}, fixed: string[] = [], impact?: Word) {
    if (busy()) return
    popup.set({ kind: 'form', form: makeForm(command, values, fixed, impact) })
  }
  function context(target: Target, point?: MenuAnchor, align?: 'start' | 'end') {
    popup.set({ kind: 'references', target, point, align })
  }
  async function run(action: ActionSpec, confirmed = false, owner = root()) {
    if (busy()) return
    const { command, args } = action
    // 账户页可以在不切换当前仓库的情况下绑定另一个已打开的仓库。其他写入仍限于当前根目录。
    const bindingTarget =
      command === 'lore_auth_repository_binding_set' && 'repositoryPath' in args ? args.repositoryPath : undefined
    if (
      'repositoryPath' in args &&
      args.repositoryPath !== root() &&
      !(bindingTarget && options().openRoots.includes(bindingTarget))
    ) {
      error.set('native_drift')
      return
    }
    if (owner !== root()) {
      error.set('native_drift')
      return
    }
    if (!confirmed && requiresConfirmation(action)) {
      popup.set({ kind: 'confirm', action, impact: noteFor(command), root: owner })
      return
    }
    const mutates =
      nativePolicy[command] !== 'read' &&
      !('dryRun' in args && args.dryRun) &&
      !(('request' in args && args.request.action === 'info') || ('heal' in args && !args.heal))
    const start = Date.now()
    if (mutates) track(command, 'queued', owner, start)
    // 先消费残留的后台事件，再清空本次操作的 error / notice，防止旧 reauth 事件污染本次操作结果。
    drain()
    error.set('')
    notify(null)
    progress.set(null)
    busy.set(command)
    scheduleDrain()
    const priorSnapshot = status()
    const prior = priorSnapshot?.conflict
    if (mutates) track(command, 'running', owner, start)
    let openAfterFinish: string | null = null
    let resultToReturn: NativeResult | undefined
    try {
      const response = await gateway.call(command, args, confirmed, (id) => {
        activeRequest = id
      })
      if (disposed) return
      const payload = response.value as Record<string, unknown> | null
      const target =
        command === 'lore_repository_initialize'
          ? payload?.repositoryPath
          : command === 'lore_repository_clone'
            ? payload?.destinationPath
            : null
      if (command === 'lore_commit') {
        setCommitDraft(EMPTY_COMMIT_MESSAGE_DRAFT, owner)
        committed.update((count) => count + 1)
      }
      if (bindingTarget && 'authUrl' in args && 'userId' in args) {
        const bindings = options().bindings.filter((item) => item.repositoryPath !== bindingTarget)
        if (args.authUrl && args.userId)
          bindings.push({ repositoryPath: bindingTarget, userId: args.userId, authUrl: args.authUrl })
        save({ bindings })
        if (bindingTarget === owner) authorNames.set(new Map())
      }
      if (command === 'lore_auth_login_interactive' || command === 'lore_auth_login_with_token') {
        // 登录可能改变自动选择的账户。已缓存的仓库上下文须重新建立，才能使本次登录生效。
        ++authorTicket
        authorNames.set(new Map())
        for (const path of options().openRoots) {
          try {
            await gateway.call('lore_auth_repository_contexts_refresh', { repositoryPaths: [path] })
          } catch (e) {
            error.set(failure(e))
          }
        }
        if (root()) await refresh()
      }
      if (command === 'lore_auth_clear' || command === 'lore_auth_logout') {
        const bindings =
          command === 'lore_auth_clear'
            ? []
            : options().bindings.filter(
                (item) =>
                  !(
                    'authUrl' in args &&
                    'userId' in args &&
                    args.authUrl === item.authUrl &&
                    args.userId === item.userId
                  )
              )
        // 登出已经生效。即使某个仓库已被移走，也要清除其持久绑定，并继续处理其他仓库。
        const released = options()
          .bindings.filter((item) => !bindings.includes(item))
          .map((item) => item.repositoryPath)
        save({ bindings })
        authorNames.set(new Map())
        ++authorTicket
        for (const path of new Set([...released, ...options().openRoots])) {
          try {
            if (released.includes(path))
              await gateway.call('lore_auth_repository_binding_set', {
                repositoryPath: path,
                userId: null,
                authUrl: null
              })
            else await gateway.call('lore_auth_repository_contexts_refresh', { repositoryPaths: [path] })
          } catch (e) {
            error.set(failure(e))
          }
        }
        if (root()) await refresh()
      }
      if (command === 'lore_lock_file_acquire' || command === 'lore_lock_file_release') {
        if (owner && root() === owner) {
          const lockBranch =
            'branch' in args && typeof args.branch === 'string' && args.branch
              ? args.branch
              : (state().workspace?.branch ?? '')
          await loadLocks(owner, lockBranch, true)
          lockEpoch.update((n) => n + 1)
        }
      } else if (
        mutates &&
        owner &&
        root() === owner &&
        'repositoryPath' in args &&
        args.repositoryPath === owner &&
        ![
          'lore_open_workspace',
          'lore_open_workspace_file',
          'lore_reveal_workspace_file',
          'lore_open_external_diff',
          'lore_open_external_merge',
          'lore_notification_subscribe',
          'lore_notification_unsubscribe'
        ].includes(command)
      ) {
        let next: StatusSnapshot | undefined
        if (WORKSPACE_ONLY_MUTATIONS.has(command)) {
          // 暂存、丢弃、忽略和合并属性只影响当前工作区，不改变 HEAD/分支/标签/历史；
          // 跳过重型 controller.open()，并在大仓库小批量暂存时用真实局部 Status 增量回读。
          const scopedPaths = scopedStagePaths(command, args, priorSnapshot, owner)
          next = scopedPaths && priorSnapshot ? await scanScoped(scopedPaths, priorSnapshot) : await scan()
          // 纯暂存/取消暂存不会改变磁盘正文或 HEAD，跳过递增 epoch，防止当前正在浏览的 Diff/模型/PDF 被重载。
          if (next && root() === owner && !disposed && !STAGE_ONLY_MUTATIONS.has(command)) {
            epoch.update((n) => n + 1)
          }
        } else {
          next = await refresh()
        }
        if (!next || state().error) {
          track(command, 'succeeded', owner, start, 'refresh')
          return response
        }
        if (!prior && next?.conflict) {
          activate('changes')
          fileFocus.set(next.changes.find((file) => file.conflictUnresolved)?.id ?? '')
          track(command, 'succeeded', owner, start, 'conflict')
          notify('conflictChanged')
          return response
        }
      }
      if (mutates) {
        track(command, 'succeeded', owner, start)
        if (!error() && !state().error) notify(command === 'lore_ignore_paths' ? 'untrackedOnly' : 'done')
      }
      if (command === 'lore_revision_history' && payload && Array.isArray(payload.entries)) {
        const entries = payload.entries as LoreRevisionHistoryEntry[]
        if (entries.length) {
          controller.replaceHistory(entries)
          activate('history')
        }
      }
      if (typeof target === 'string' && target) {
        openAfterFinish = target
      }
      resultToReturn = response
      return response
    } catch (e) {
      const code = failure(e)
      error.set(code)
      if (mutates) {
        track(command, 'failed', owner, start, code)
        // 多步骤操作可能部分成功，失败也要重新向后端获取事实。
        if (owner && root() === owner && 'repositoryPath' in args && args.repositoryPath === owner) {
          if (command === 'lore_lock_file_acquire' || command === 'lore_lock_file_release') {
            const lockBranch =
              'branch' in args && typeof args.branch === 'string' && args.branch
                ? args.branch
                : (state().workspace?.branch ?? '')
            await loadLocks(owner, lockBranch, true)
            lockEpoch.update((n) => n + 1)
          } else {
            const latest = WORKSPACE_ONLY_MUTATIONS.has(command) ? await scan() : await refresh()
            if (!prior && latest?.conflict) {
              activate('changes')
              fileFocus.set(latest.changes.find((file) => file.conflictUnresolved)?.id ?? '')
              error.set('')
              notify('conflictChanged')
            } else error.set(code)
          }
        }
      }
    } finally {
      drain()
      activeRequest = ''
      busy.set(null)
      authUrl.set(null)
      progress.set(null)
      scheduleDrain()
      // Clone / Initialize 完成后把自动打开仓库放到清理写锁之后执行，防止 finally 覆盖并发操作状态。
      if (openAfterFinish && !disposed) {
        void open(openAfterFinish)
      }
    }
    return resultToReturn
  }
  /** 只为设置页保留确认下方的原表单。保存的是面板入口引用，表单和输入内容始终留在组件内存中。
   * 取消时原样恢复，确认后销毁表单并重新读数据，不把草稿写入持久化偏好。 */
  function confirmSettings(request: Extract<Popup, { kind: 'confirm' }>) {
    const parent = popup()
    popup.set(parent?.kind === 'settings' || parent?.kind === 'tools' ? { ...request, parent } : request)
  }
  async function execute<K extends Command>(command: K, args: NativeCalls[K], impact?: Word) {
    const action = { command, args }
    if (requiresConfirmation(action)) {
      const parent = popup()
      confirmSettings({
        kind: 'confirm',
        action,
        root: root(),
        impact: impact ?? noteFor(command),
        returnTool: parent?.kind === 'tools' ? toolIndex() : undefined
      })
      return
    }
    const panel = popup()
    const result = await run(action)
    if (panel && (panel.kind === 'settings' || panel.kind === 'tools') && popup() === panel)
      failedPanel.set(error() ? panel : null)
    return result
  }
  /** 执行无需二次确认的用户显式操作；若在设置或仓库工具弹层内失败，同步面板内错误提示。 */
  async function executeDirect<K extends Command>(command: K, args: NativeCalls[K]) {
    const panel = popup()
    const result = await run({ command, args }, true)
    if (panel && (panel.kind === 'settings' || panel.kind === 'tools') && popup() === panel)
      failedPanel.set(error() ? panel : null)
    return result
  }
  function stage(files: ChangeFile[], staged: boolean) {
    if (!files.length || busy() || status()?.conflict || status()?.root !== root()) return
    const paths = changeFileOperationPaths(files)
    if (!staged && files.length === 1 && files[0].status === 'renamed' && files[0].previousPath) {
      return execute('lore_stage_move', {
        repositoryPath: root(),
        sourcePath: files[0].previousPath,
        targetPath: changeFilePath(files[0])
      })
    }
    return execute(staged ? 'lore_unstage' : 'lore_stage', { repositoryPath: root(), paths })
  }
  /** 取消二次确认时回到用户发起操作的分类，避免把整个设置窗口一并关闭；
   * 传入 expected 时仅当当前弹层仍为同一对象才关闭，防止 Dialog onCancel + onOpenChange 双重关闭两层。 */
  function closePanel(expected?: Popup) {
    const panel = popup()
    if (expected && panel !== expected) return
    popup.set(panel?.kind === 'confirm' && panel.root === root() ? (panel.parent ?? null) : null)
  }
  /** 提交与推送是两次独立的写入。提交后重新检查当前仓库、分支与冲突，再展示推送确认。
   * 取消第二个确认不会撤销已创建的本地修订，失败也不会覆盖第一个操作的记录。 */
  async function confirm(panel: Extract<Popup, { kind: 'confirm' }>) {
    popup.set(null)
    if (panel.action.command === 'lore_repository_publish' && panel.publishBinding && panel.root) {
      // 与旧版 Tauri 一致：确认发布时把显式选择的发布账户持久化为该仓库绑定，
      // 保证本次发布后的 Push、Sync 与远端分支读取继续使用同一账户。
      const existing = options().bindings.find((item) => item.repositoryPath === panel.root)
      if (existing?.userId !== panel.publishBinding.userId || existing?.authUrl !== panel.publishBinding.authUrl) {
        await run(
          {
            command: 'lore_auth_repository_binding_set',
            args: {
              repositoryPath: panel.root,
              userId: panel.publishBinding.userId,
              authUrl: panel.publishBinding.authUrl
            }
          },
          true,
          panel.root
        )
        if (error() || disposed) {
          if (panel.returnTool !== undefined && !disposed && !popup() && root() === panel.root)
            popup.set({ kind: 'tools', initial: panel.returnTool })
          if (error() && panel.returnTool !== undefined) failedPanel.set(popup())
          return
        }
      }
    }
    const result = await run(panel.action, true, panel.root)
    if (panel.returnTool !== undefined && !disposed && !popup() && root() === panel.root)
      popup.set({ kind: 'tools', initial: panel.returnTool })
    if (panel.returnPage && !disposed && !popup() && root() === panel.root)
      popup.set({ kind: 'settings', page: panel.returnPage })
    if (error() && (panel.returnTool !== undefined || panel.returnPage)) failedPanel.set(popup())
    if (!result || error() || state().error || panel.action.command !== 'lore_commit' || !panel.pushBranch) return
    if (root() !== panel.root || status()?.branch !== panel.pushBranch || status()?.conflict || disposed || popup())
      return
    await execute('lore_push', { repositoryPath: panel.root, branch: panel.pushBranch })
  }
  function dispose() {
    disposed = true
    ++sequence
    previewFindHandles.length = 0
    activePreviewFind.set(null)
    const activeRoot = root()
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer)
      drainTimer = undefined
    }
    clearInterval(minute)
    if (detectionTimer) clearTimeout(detectionTimer)
    if (noticeTimer) clearTimeout(noticeTimer)
    if (refreshTimer) clearTimeout(refreshTimer)
    flushLayout()
    if (activeRoot) void gateway.releaseRepository(activeRoot, true)
    void watch()
  }
  return {
    detectedTools,
    detecting,
    detectionError,
    detectTools,
    externalTools,
    panelError,
    confirmSettings,
    width,
    now,
    root,
    options,
    revisionSelection,
    committed,
    authorNames,
    repositoryIdentity,
    loadRepositoryIdentity,
    locks,
    lockEpoch,
    loadLocks,
    status,
    tab,
    overview,
    showOverview,
    popup,
    toolIndex,
    error,
    notice,
    busy,
    loading,
    progress,
    history,
    clearHistory,
    authUrl,
    epoch,
    fileFocus,
    commitDraft,
    setCommitDraft,
    showingPicker,
    notify,
    save,
    resize,
    flushLayout,
    activate,
    open,
    closeTab,
    closeOtherTabs,
    closeAllTabs,
    scan,
    scanQuiet,
    pollIntervalMs,
    refresh,
    form,
    makeForm,
    execute,
    executeDirect,
    confirm,
    closePanel,
    context,
    run,
    stage,
    watch,
    registerPreviewFind,
    activePreviewFind,
    dispose
  }
}
export type Desk = ReturnType<typeof createDesk>
