import { createHash } from 'crypto'

import { computed, signal } from 'nsh'

import type { ReaderState, ReaderController } from '../src/features/native-reader'
import type { AppLocale } from '../src/i18n/locales/zh-CN'
import { nativePolicy, type NativeCalls } from '../src/services/lore/nativeCalls'
import {
  type Gateway,
  type NativeResult,
  type Command,
  type StatusSnapshot,
  type ActionSpec,
  requiresConfirmation
} from '../src/services/lore/nativeGateway'
import { ReaderError } from '../src/services/lore/nativeReader'
import { readString } from '../src/services/lore/utils'
import { changeFileOperationPaths, changeFilePath } from '../src/shared/portable'
import type {
  NativeDesktopOptions as Options,
  ChangeFile,
  NativeReaderBranch,
  LoreTag,
  LoreRevisionHistoryEntry
} from '../src/types'

export type Word = keyof AppLocale['nativeUi']
export type Field = keyof AppLocale['nativeFields']
export type Values = Record<string, unknown>
export type Target = {
  branch?: NativeReaderBranch
  tag?: LoreTag
  revision?: LoreRevisionHistoryEntry
  files?: ChangeFile[]
  path?: string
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
export type Popup =
  | { kind: 'graph'; args: NativeCalls['lore_file_dependency_list'] }
  | { kind: 'form'; form: Form }
  | { kind: 'references'; target: Target }
  | { kind: 'result'; command: Command; result: NativeResult; server?: string }
  | {
      kind:
        | 'settings'
        | 'activity'
        | 'search'
        | 'commands'
        | 'accounts'
        | 'about'
        | 'projects'
        | 'allBranches'
        | 'allTags'
    }
  | { kind: 'log'; path: string }
  | { kind: 'confirm'; action: ActionSpec; impact: Word; root: string }
export const defaults: Options = {
  bindings: [],
  recentRoots: [],
  openRoots: [],
  view: 'history',
  stageSplit: 0.56,
  changesWidth: 385,
  browserWidth: 345,
  identity: '',
  server: 'lore://127.0.0.1:41337',
  binaryLimit: 20,
  binaryDiff: true,
  contextLines: 3,
  ignoreWhitespace: false,
  flatHistory: false,
  diffTool: '',
  mergeTool: '',
  watch: false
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
  command: Command
  phase: Word
  root: string
  start: number
  detail?: string
}

/** 每个原生窗口持有自己的路由、请求序号和消息流。切换仓库不改变等待确认动作的目标。 */
export function createDesk(state: () => ReaderState, controller: ReaderController, gateway: Gateway) {
  const root = computed(() => state().workspace?.root ?? '')
  const options = computed(() => state().prefs.desktop ?? defaults)
  const status = signal<StatusSnapshot | null>(null)
  const authorNames = signal(new Map<string, string>())
  let authorTicket = 0
  // 缓存以仓库和当前绑定账户为作用域，不能使用当前提交身份回填历史作者。
  async function authors() {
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
      authorNames.set(new Map(names))
      if (!binding && workspace.remoteState !== 'online') return
      const command =
        workspace.remoteState === 'online' ? 'lore_auth_user_info' : 'lore_auth_repository_local_user_info'
      const { events } = await gateway.call(command, { repositoryPath: workspace.root, userIds: ids })
      if (disposed || authorTicket !== request || root() !== workspace.root) return
      const authors = events
        .filter((e) => e.tagName === 'authUserInfo')
        .map((e) => ({ userId: readString(e.data.id), displayName: readString(e.data.name) }))
        .filter((item) => ids.includes(item.userId) && item.displayName && item.displayName !== item.userId)
      for (const item of authors) names.set(item.userId, item.displayName)
      authorNames.set(names)
      if (authors.length) await gateway.device('lore_revision_author_cache_store', [key, authors])
    } catch {
      /* 仅补全显示名，缓存或网络失败时保留原始历史身份。 */
    }
  }
  const tab = signal<Options['view']>('history')
  const popup = signal<Popup | null>(null)
  const error = signal('')
  const busy = signal<Command | null>(null)
  const loading = signal(false)
  const progress = signal('')
  const history = signal<Activity[]>([])
  const authUrl = signal<{ code: string; url: string } | null>(null)
  const epoch = signal(0)
  const revisionSelection = signal<{ key: string; paths: string[]; primary: string; anchor: string | null } | null>(
    null
  )
  const fileFocus = signal('')
  const notice = signal<Word | null>(null)
  const showingPicker = signal(false)
  const drafts = new Map<string, string>()
  const committed = signal(0)
  let sequence = 0,
    disposed = false
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  let activeRequest = ''
  let subscription = ''
  let watching = false
  function notify(text: Word | null) {
    if (noticeTimer) clearTimeout(noticeTimer)
    notice.set(text)
    if (text) noticeTimer = setTimeout(() => notice.set(null), 4400)
  }
  function save(next: Partial<Options>) {
    controller.configure({ desktop: { ...options(), ...next } })
  }
  function resize(value: Partial<Options>) {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => save(value), 180)
  }
  function activate(view: Options['view']) {
    tab.set(view)
    if (options().view !== view) save({ view })
  }
  function track(command: Command, phase: Word, owner: string, start: number, detail?: string) {
    history.set(
      [{ command, phase, root: owner, start, detail }, ...history().filter((item) => item.start !== start)].slice(
        0,
        100
      )
    )
  }
  async function watch() {
    if (watching) return
    watching = true
    try {
      while (subscription !== (!disposed && options().watch ? root() : '')) {
        if (subscription) {
          const old = subscription
          subscription = ''
          await gateway.call('lore_notification_unsubscribe', { repositoryPath: old })
          continue
        }
        const next = root()
        if (!next || !options().watch || disposed) break
        await gateway.call('lore_notification_subscribe', { repositoryPath: next })
        subscription = next
      }
    } catch (e) {
      if (!disposed) error.set(failure(e))
    } finally {
      watching = false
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
      if (name === 'notification' && payload.repositoryPath === root() && options().watch) {
        if (refreshTimer) clearTimeout(refreshTimer)
        refreshTimer = setTimeout(() => {
          if (!busy() && subscription === root()) void refresh()
        }, 500)
      }
      if (name === 'operation' && busy() && payload.requestId === activeRequest && payload.phase === 'streaming') {
        const item = history()[0]
        if (
          !item ||
          item.root !== root() ||
          item.command !== busy() ||
          !['queued', 'running', 'streaming'].includes(item.phase)
        )
          continue
        const data = (payload.event as { data?: Record<string, unknown> } | undefined)?.data
        const values = Object.entries(data ?? {})
          .filter(([, v]) => typeof v === 'number')
          .slice(0, 3)
          .map(([, v]) => v)
        progress.set(values.join(' / '))
        track(item.command, 'streaming', item.root, item.start)
      }
    }
  }
  const timer = setInterval(() => {
    if (busy() || watching || subscription) drain()
  }, 180)
  async function scan() {
    const path = root()
    if (!path) return
    const id = ++sequence
    loading.set(true)
    try {
      const next = await gateway.status(path)
      if (id !== sequence || path !== root() || disposed) return
      status.set(next)
      if (next.conflict && tab() !== 'changes') tab.set('changes')
      return next
    } catch (e) {
      if (id === sequence) error.set(failure(e))
    } finally {
      if (id === sequence) loading.set(false)
    }
  }
  async function refresh() {
    if (!root()) return
    const current = root()
    await controller.open(current)
    if (root() !== current || disposed) return
    epoch.update((n) => n + 1)
    void authors()
    return scan()
  }
  async function open(path: string) {
    if (!path || busy() || state().busy === 'opening') return
    error.set('')
    const previous = state().workspace
    await controller.open(path)
    const workspace = state().workspace
    if (!workspace || workspace === previous) return
    ++sequence
    status.set(null)
    fileFocus.set('')
    popup.set(null)
    showingPicker.set(false)
    authorNames.set(new Map())
    void authors()
    const key = workspace.root
    const { openRoots, recentRoots, view } = options()
    save({
      openRoots: openRoots.includes(key) ? openRoots : [...openRoots, key].slice(-60),
      recentRoots: [key, ...recentRoots.filter((p) => p !== key)].slice(0, 30)
    })
    tab.set(view)
    epoch.update((n) => n + 1)
    void watch()
    await scan()
  }
  async function closeTab(path: string) {
    if (busy()) return
    const roots = options().openRoots.filter((item) => item !== path)
    save({ openRoots: roots })
    if (root() !== path) return
    controller.close()
    status.set(null)
    ++sequence
    const next = roots.at(-1)
    controller.configure({ lastRoot: next ?? null })
    if (next) await open(next)
    else void watch()
  }
  function form(command: Command, values: Values = {}, fixed: string[] = [], impact?: Word) {
    if (busy()) return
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
    popup.set({ kind: 'form', form: { command, values: { ...defaults, ...values }, root: root(), fixed, impact } })
  }
  function context(target: Target) {
    popup.set({ kind: 'references', target })
  }
  async function run(action: ActionSpec, confirmed = false, owner = root()) {
    if (busy()) return
    const { command, args } = action
    if ('repositoryPath' in args && args.repositoryPath !== root()) {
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
    error.set('')
    notify(null)
    progress.set('')
    drain()
    busy.set(command)
    const prior = status()?.conflict
    if (mutates) track(command, 'running', owner, start)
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
        drafts.delete(owner)
        committed.update((count) => count + 1)
      }
      if (command === 'lore_auth_repository_binding_set' && 'authUrl' in args && 'userId' in args) {
        const bindings = options().bindings.filter((item) => item.repositoryPath !== owner)
        if (args.authUrl && args.userId)
          bindings.push({ repositoryPath: owner, userId: args.userId, authUrl: args.authUrl })
        save({ bindings })
        authorNames.set(new Map())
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
      if (
        mutates &&
        owner &&
        root() === owner &&
        'repositoryPath' in args &&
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
        const next = await refresh()
        if (!next || state().error) {
          track(command, 'succeeded', owner, start, 'refresh')
          return response
        }
        if (!prior && next?.conflict) {
          tab.set('changes')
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
          tab.set('history')
        }
      }
      if (typeof target === 'string' && target) {
        busy.set(null)
        await open(target)
      }
      return response
    } catch (e) {
      const code = failure(e)
      error.set(code)
      if (mutates) {
        track(command, 'failed', owner, start, code)
        // 多步骤操作可能部分成功，失败也要重新向后端获取事实。
        if (owner && root() === owner && 'repositoryPath' in args) {
          const latest = await refresh()
          if (!prior && latest?.conflict) {
            tab.set('changes')
            error.set('')
            notify('conflictChanged')
          } else error.set(code)
        }
      }
    } finally {
      drain()
      activeRequest = ''
      busy.set(null)
      authUrl.set(null)
      progress.set('')
    }
  }
  async function execute<K extends Command>(command: K, args: NativeCalls[K], impact?: Word) {
    const action = { command, args }
    if (requiresConfirmation(action)) {
      popup.set({ kind: 'confirm', action, root: root(), impact: impact ?? noteFor(command) })
      return
    }
    return run(action)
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
  function dispose() {
    disposed = true
    ++sequence
    clearInterval(timer)
    if (noticeTimer) clearTimeout(noticeTimer)
    if (refreshTimer) clearTimeout(refreshTimer)
    if (resizeTimer) clearTimeout(resizeTimer)
    void watch()
  }
  return {
    root,
    options,
    revisionSelection,
    committed,
    authorNames,
    status,
    tab,
    popup,
    error,
    notice,
    busy,
    loading,
    progress,
    history,
    authUrl,
    epoch,
    fileFocus,
    drafts,
    showingPicker,
    notify,
    save,
    resize,
    activate,
    open,
    closeTab,
    scan,
    refresh,
    form,
    execute,
    context,
    run,
    stage,
    watch,
    dispose
  }
}
export type Desk = ReturnType<typeof createDesk>
