import { ReaderError, type ReaderApi } from '../../services/lore/nativeReader'
import { shouldLoadRepositoryTextDiff } from '../../shared/portable'
import type {
  LoreRevisionHistoryEntry,
  NativeReaderChange,
  NativeReaderFile,
  NativeReaderPatch,
  NativeReaderPreferences,
  NativeReaderWorkspace
} from '../../types'

export const DEFAULT_READER_PREFERENCES: NativeReaderPreferences = {
  language: null,
  theme: 'system',
  sidebar: false,
  split: false,
  inspector: 'changes',
  tree: true,
  lastRoot: null,
  sidebarWidth: 227,
  inspectorWidth: 620,
  filesWidth: 223
}

export interface ReaderState {
  workspace: NativeReaderWorkspace | null
  /** 当前在历史列表中选中的修订（点击/键盘导航立即更新）。 */
  revision: LoreRevisionHistoryEntry | null
  /** 多父合并修订当前选择的比较父节点下标，默认为 0（第一父修订）。 */
  compareParentIndex: number
  /** 已加载的变更清单及其归属修订/比较父节点（切修订加载期间保留上一份，加载完成后原子切换）。 */
  changes: NativeReaderChange[] | null
  changesRevision: LoreRevisionHistoryEntry | null
  changesCompareParentIndex: number
  /** 已加载的完整文件树及其归属修订（切修订加载期间保留上一份）。 */
  files: NativeReaderFile[] | null
  filesRevision: LoreRevisionHistoryEntry | null
  /** 当前选中的变更文件。 */
  selection: NativeReaderChange | null
  /** 已加载的文本补丁及其归属标识与文件对象（切换文件加载期间保留上一份，保证标题与正文同步）。 */
  patch: NativeReaderPatch | null
  patchKey: string | null
  patchSelection: NativeReaderChange | null
  /** 切换检查器标签前的上一个标签，用于在目标标签加载完成前继续展示先前页面。 */
  previousInspector: NativeReaderPreferences['inspector'] | null
  busy: 'opening' | 'history' | 'changes' | 'files' | 'diff' | null
  error: string | null
  prefsError: string | null
  prefs: NativeReaderPreferences
  ready: boolean
}

const clearedChanges = {
  changes: null,
  changesRevision: null,
  changesCompareParentIndex: 0,
  selection: null,
  patch: null,
  patchKey: null,
  patchSelection: null
}

const clearedFiles = {
  files: null,
  filesRevision: null
}

const cleared = {
  revision: null,
  compareParentIndex: 0,
  ...clearedChanges,
  ...clearedFiles,
  previousInspector: null,
  busy: null,
  error: null
}
export const initialReaderState: ReaderState = {
  ...cleared,
  workspace: null,
  prefs: DEFAULT_READER_PREFERENCES,
  prefsError: null,
  ready: false
}

function revisionParent(revision: LoreRevisionHistoryEntry | null, index: number) {
  return revision ? (revision.parentIds[index] ?? revision.parentIds[0]) : undefined
}

export function makeReaderPatchKey(root: string, revision: string, parent: string | undefined, path: string) {
  return `${root}\0${revision}\0${parent ?? ''}\0${path}`
}

function errorCode(error: unknown) {
  return error instanceof ReaderError ? error.code : 'reader_unavailable'
}

export function canReadPatch(change: NativeReaderChange, binaryDiff = false) {
  const file = { id: change.path, path: '.', name: change.path, contentClassification: change.contentClassification }
  return (
    shouldLoadRepositoryTextDiff(file, change.path, binaryDiff) &&
    (!change.sourcePath || shouldLoadRepositoryTextDiff(file, change.sourcePath, binaryDiff))
  )
}

/**
 * 每个窗口拥有独立会话，加载过程中保留上一份完整快照。请求序号覆盖“选择 A → B → A”
 * 及同路径刷新，既防止晚到的正文覆盖新选区，也防止旧失败清除当前加载状态。
 */
export function createReader(api: ReaderApi, publish: (state: ReaderState) => void) {
  let state = initialReaderState
  let version = 0
  let pendingSave: NativeReaderPreferences | null = null
  let saving = false
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  const update = (next: Partial<ReaderState>) => {
    state = { ...state, ...next }
    publish(state)
  }
  const current = (id: number) => id === version

  // 在上一笔配置写入完成前，后续快速切换只保留最终快照。配置失败不伪装成仓库读取错误。
  async function flush() {
    if (saving) return
    saving = true
    try {
      while (pendingSave) {
        const next = pendingSave
        pendingSave = null
        try {
          await api.save(next)
          update({ prefsError: null })
        } catch (error) {
          update({ prefsError: errorCode(error) })
        }
      }
    } finally {
      saving = false
    }
  }

  function configure(next: Partial<NativeReaderPreferences>) {
    update({ prefs: { ...state.prefs, ...next } })
    pendingSave = state.prefs
    void flush()
  }

  // 移动分隔线只改变布局。鼠标停下后才合并写盘，避免每个指针事件都 fsync。
  function resize(next: Partial<Pick<NativeReaderPreferences, 'sidebarWidth' | 'inspectorWidth' | 'filesWidth'>>) {
    update({ prefs: { ...state.prefs, ...next } })
    if (resizeTimer !== undefined) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined
      pendingSave = state.prefs
      void flush()
    }, 180)
  }

  async function start() {
    const id = ++version
    try {
      const prefs = await api.preferences()
      if (!current(id)) return
      update({ ready: true, prefs: prefs ?? DEFAULT_READER_PREFERENCES })
    } catch (error) {
      if (current(id)) update({ ready: true, prefsError: errorCode(error) })
    }
  }

  async function open(directory: string, limit = 100) {
    if (!directory || !state.ready) return
    const id = ++version
    const previous = state.workspace
    const previousError = state.error
    const sameRepository = previous?.root === directory
    const previousRevision = sameRepository ? state.revision : null
    update({ busy: 'opening', error: null })
    try {
      const workspace = await api.open(directory, limit)
      if (!current(id)) return
      const isSameRoot = previous?.root === workspace.root
      // 同仓库刷新且 HEAD 发生推进时，若用户原本停留在旧 HEAD（而非刻意浏览历史旧修订），
      // 自动跟随新 HEAD，确保外部 CLI 提交或本地提交后历史列表与详情同步到最新修订。
      const headAdvanced = Boolean(isSameRoot && previous?.head !== workspace.head && workspace.head)
      const followNewHead = headAdvanced && (!previousRevision || previousRevision.revision === previous?.head)
      const preferred = isSameRoot && !followNewHead ? previousRevision?.revision : workspace.head
      const nextRevision = workspace.entries.find((e) => e.revision === preferred) ?? workspace.entries[0]
      if (state.prefs.lastRoot !== workspace.root) configure({ lastRoot: workspace.root })
      // 同一仓库刷新且仍在查看同一个不可变修订时，保留已加载的变更/文件树/Diff，避免历史差异面板闪空重载。
      if (isSameRoot && nextRevision && previousRevision?.revision === nextRevision.revision && !previousError) {
        update({ workspace, revision: nextRevision, busy: null, error: null })
        await loadInspector()
        return
      }
      // 同一仓库 HEAD 推进（如外部 CLI 提交）时保留上一修订画面直至新 HEAD 加载完成；切换不同仓库必须彻底清空防止串显。
      if (isSameRoot && nextRevision) {
        update({ workspace, busy: null, error: null })
        await selectRevision(nextRevision)
        return
      }
      update({ ...cleared, workspace })
      await selectRevision(nextRevision)
    } catch (error) {
      if (current(id)) update({ busy: null, error: errorCode(error) })
    }
  }

  /** 查询结果已经通过 Rust 历史条目校验，替换当前窗口后仍按第一父节点加载详情。 */
  function replaceHistory(entries: LoreRevisionHistoryEntry[]) {
    if (!state.workspace || !entries.length) return
    ++version
    update({ workspace: { ...state.workspace, entries, anchor: entries[0].revision }, busy: null, error: null })
    void selectRevision(entries[0])
  }

  async function browse(anchor: string, limit = 100, force = false) {
    const workspace = state.workspace
    if (!workspace || !anchor || state.busy === 'opening') return
    const visible = workspace.entries.find((entry) => entry.revision === anchor)
    if (visible && !force) {
      await selectRevision(visible)
      return
    }
    const id = ++version
    update({ busy: 'history', error: null })
    try {
      const entries = await api.history(workspace.root, anchor, limit)
      if (!current(id)) return
      const exact = entries.find((entry) => entry.revision === anchor)
      if (!exact) throw new ReaderError('reader_missing_object')
      update({ workspace: { ...workspace, entries, anchor }, busy: null, error: null })
      await selectRevision(exact)
    } catch (error) {
      if (current(id)) update({ busy: null, error: errorCode(error) })
    }
  }

  async function selectRevision(revision?: LoreRevisionHistoryEntry) {
    if (state.busy === 'opening') return
    if (!revision) {
      ++version
      update({ ...cleared, revision: null })
      return
    }
    if (
      state.revision?.revision === revision.revision &&
      state.compareParentIndex === 0 &&
      !state.error &&
      !state.busy
    ) {
      return
    }
    ++version
    // 切换修订时保留先前已加载的变更/文件树/补丁，待目标修订加载完成后再一次性切换，避免闪出“正在读取...”。
    update({ revision, compareParentIndex: 0, busy: null, error: null })
    await loadInspector()
  }

  async function loadInspector() {
    const { workspace, revision, prefs } = state
    if (!workspace || !revision) return
    const target = revision.revision
    const parentIndex = state.compareParentIndex
    const sameChanges = state.changesRevision?.revision === target && state.changesCompareParentIndex === parentIndex
    const sameFiles = state.filesRevision?.revision === target

    if (prefs.inspector === 'overview') {
      // 概览页只依赖修订元数据，立即切换；若留有其它修订的缓存则清理，避免切换回变更/文件树时出现旧修订数据。
      if (!sameChanges || !sameFiles || state.previousInspector !== null) {
        update({
          ...(sameChanges ? {} : clearedChanges),
          ...(sameFiles ? {} : clearedFiles),
          previousInspector: null
        })
      }
      return
    }

    const id = ++version
    const { root } = workspace
    const parent = revisionParent(revision, parentIndex)
    const binaryDiff = state.prefs.desktop?.binaryDiff ?? true
    let loadedChanges: NativeReaderChange[] | null = null
    let loadedSelection: NativeReaderChange | null = null
    try {
      if (prefs.inspector === 'files') {
        if (state.files !== null && sameFiles) {
          if (state.previousInspector !== null || state.busy !== null) {
            update({ previousInspector: null, busy: null, error: null })
          }
          return
        }
        update({ busy: 'files', error: null })
        const files = await api.files(root, target)
        if (!current(id)) return
        update({
          files,
          filesRevision: revision,
          ...(sameChanges ? {} : clearedChanges),
          previousInspector: null,
          busy: null,
          error: null
        })
        return
      }

      const changesReady = state.changes !== null && sameChanges
      let changes = changesReady ? state.changes! : null
      if (!changes) {
        update({ busy: 'changes', error: null })
        changes = await api.changes(root, target, parent)
        if (!current(id)) return
        loadedChanges = changes
      }

      const nextSelection = changesReady ? (state.selection ?? changes[0] ?? null) : (changes[0] ?? null)
      loadedSelection = nextSelection
      const staleFilesPatch = sameFiles ? {} : clearedFiles

      if (!nextSelection) {
        update({
          changes,
          changesRevision: revision,
          changesCompareParentIndex: parentIndex,
          selection: null,
          patch: null,
          patchKey: null,
          patchSelection: null,
          ...staleFilesPatch,
          previousInspector: null,
          busy: null,
          error: null
        })
        return
      }

      const targetPatchKey = makeReaderPatchKey(root, target, parent, nextSelection.path)
      if (changesReady && state.patch !== null && state.patchKey === targetPatchKey) {
        if (
          state.selection !== nextSelection ||
          state.patchSelection !== nextSelection ||
          state.previousInspector !== null ||
          state.busy !== null
        ) {
          update({
            selection: nextSelection,
            patchSelection: nextSelection,
            previousInspector: null,
            busy: null,
            error: null
          })
        }
        return
      }

      if (!canReadPatch(nextSelection, binaryDiff)) {
        update({
          changes,
          changesRevision: revision,
          changesCompareParentIndex: parentIndex,
          selection: nextSelection,
          patch: null,
          patchKey: null,
          patchSelection: nextSelection,
          ...staleFilesPatch,
          previousInspector: null,
          busy: null,
          error: null
        })
        return
      }

      if (nextSelection.size > 2 * 1024 * 1024) {
        update({
          changes,
          changesRevision: revision,
          changesCompareParentIndex: parentIndex,
          selection: nextSelection,
          patch: null,
          patchKey: null,
          patchSelection: nextSelection,
          ...staleFilesPatch,
          previousInspector: null,
          busy: null,
          error: 'reader_too_large'
        })
        return
      }

      // 保持上一份完整画面，待首文件 diff 返回后一次性切换变更列表与差异内容。
      update({ busy: 'diff', error: null })
      const patch = await api.diff(root, target, nextSelection.path, parent, diffOptionsFromPrefs())
      if (!current(id)) return
      if (patch.path !== nextSelection.path) throw new ReaderError('reader_incompatible')
      update({
        changes,
        changesRevision: revision,
        changesCompareParentIndex: parentIndex,
        selection: nextSelection,
        patch,
        patchKey: targetPatchKey,
        patchSelection: nextSelection,
        ...staleFilesPatch,
        previousInspector: null,
        busy: null,
        error: null
      })
    } catch (error) {
      if (current(id)) {
        const code = errorCode(error)
        if (loadedChanges !== null) {
          update({
            changes: loadedChanges,
            changesRevision: revision,
            changesCompareParentIndex: parentIndex,
            selection: loadedSelection,
            patch: null,
            patchKey: null,
            patchSelection: loadedSelection,
            ...(sameFiles ? {} : clearedFiles),
            previousInspector: null,
            busy: null,
            error: code
          })
        } else {
          update({ previousInspector: null, busy: null, error: code })
        }
      }
    }
  }

  /** 切换多父修订的对比基线父节点，保留当前视图直至新父子对的变更与补丁加载完成。 */
  async function selectCompareParent(index: number) {
    const { revision } = state
    if (!revision || state.busy === 'opening' || state.busy === 'history') return
    const clamped = Math.max(0, Math.min(index, Math.max(0, revision.parentIds.length - 1)))
    if (clamped === state.compareParentIndex) return
    ++version
    update({ compareParentIndex: clamped, busy: null, error: null })
    await loadInspector()
  }

  async function inspector(tab: NativeReaderPreferences['inspector']) {
    if (state.busy === 'opening' || state.busy === 'history') return
    if (state.prefs.inspector === tab && !state.error) return
    ++version
    const previousInspector = state.prefs.inspector
    update({ previousInspector, busy: null, error: null })
    configure({ inspector: tab })
    await loadInspector()
  }

  function diffOptionsFromPrefs() {
    const desktop = state.prefs.desktop
    const contextLines = desktop?.contextLines ?? 3
    const ignoreWhitespaceEol = desktop?.ignoreWhitespaceEol ?? desktop?.ignoreWhitespace ?? false
    const ignoreWhitespaceInline = desktop?.ignoreWhitespaceInline ?? desktop?.ignoreWhitespace ?? false
    return { contextLines, ignoreWhitespaceEol, ignoreWhitespaceInline }
  }

  async function selectFile(selection?: NativeReaderChange, forceReload = false) {
    const { workspace, revision } = state
    if (!workspace || !revision || !selection || state.busy === 'opening' || state.busy === 'history') return
    const parent = revisionParent(revision, state.compareParentIndex)
    const targetPatchKey = makeReaderPatchKey(workspace.root, revision.revision, parent, selection.path)
    if (
      !forceReload &&
      state.selection?.path === selection.path &&
      ((state.patch !== null && state.patchKey === targetPatchKey) || state.busy === 'diff')
    ) {
      return
    }
    if (!forceReload && state.patch !== null && state.patchKey === targetPatchKey) {
      ++version
      update({ selection, patchSelection: selection, busy: null, error: null })
      return
    }
    const id = ++version
    // 二进制或专用资产由原生预览按路径读取，不把字节交给文本差异控件。
    if (!canReadPatch(selection, state.prefs.desktop?.binaryDiff ?? true)) {
      update({ selection, patch: null, patchKey: null, patchSelection: selection, busy: null, error: null })
      return
    }
    if (selection.size > 2 * 1024 * 1024) {
      update({
        selection,
        patch: null,
        patchKey: null,
        patchSelection: selection,
        busy: null,
        error: 'reader_too_large'
      })
      return
    }
    // 切换或重读文本文件时保留上一份补丁（patch 与 patchSelection），待新补丁就绪后再原子切换。
    update({ selection, busy: 'diff', error: null })
    try {
      const patch = await api.diff(workspace.root, revision.revision, selection.path, parent, diffOptionsFromPrefs())
      if (!current(id)) return
      if (patch.path !== selection.path) throw new ReaderError('reader_incompatible')
      update({ selection, patch, patchKey: targetPatchKey, patchSelection: selection, busy: null, error: null })
    } catch (error) {
      if (current(id)) {
        update({
          selection,
          patch: null,
          patchKey: null,
          patchSelection: selection,
          busy: null,
          error: errorCode(error)
        })
      }
    }
  }

  /** Diff 显示参数（上下文行数或空白忽略）改变后重读当前选中文件的修订补丁。 */
  async function reloadPatch() {
    if (state.selection) await selectFile(state.selection, true)
  }

  /** 取消最后一项时同时让在途补丁过期，不能在空选区显示刚取消的正文。 */
  function clearFile() {
    if (state.busy && state.busy !== 'diff') return
    ++version
    update({ selection: null, patch: null, patchKey: null, patchSelection: null, busy: null, error: null })
  }

  function close() {
    ++version
    update({ ...cleared, workspace: null })
  }

  return {
    start,
    open,
    close,
    browse,
    replaceHistory,
    selectRevision,
    selectCompareParent,
    inspector,
    selectFile,
    reloadPatch,
    clearFile,
    configure,
    resize,
    dismiss: () => update({ error: null, prefsError: null }),
    dispose: () => {
      ++version
      if (resizeTimer !== undefined) {
        clearTimeout(resizeTimer)
        pendingSave = state.prefs
        void flush()
      }
    }
  }
}

export type ReaderController = ReturnType<typeof createReader>
