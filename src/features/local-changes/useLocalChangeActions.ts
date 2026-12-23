import { useCallback, useEffect, useRef, useState } from 'react'

import { setEveryDemoFileStaged } from '../../demo'
import { confirmLocalized, t } from '../../i18n'
import {
  commitRevision,
  discardWorkspaceFiles,
  ignoreWorkspacePaths,
  loadFileHistory,
  loadWorkingTreeDiff,
  openExternalDiff,
  openExternalMerge,
  openWorkspaceFile,
  pushBranch,
  runConflictAction,
  savePatchFile,
  setFileUnmergeable,
  stageMove,
  stagePaths,
  unstagePaths
} from '../../services/lore'
import {
  changeDirectoryPathFromObjectId,
  changeFilePathTransition,
  changeFileOperationPaths,
  changeFileObjectId,
  changeFilePath,
  collectChangeObjectIds,
  combineUnifiedPatches,
  LatestTaskQueue,
  createDemoWorkingTreeDiff,
  createExternalMergeRequest,
  createRevisionExternalDiffRequest,
  createWorkspaceExternalDiffRequest,
  readErrorMessage
} from '../../shared/lib'
import type {
  ApplicationMode,
  ChangeFile,
  ConflictAction,
  ConflictSelection,
  DiffPreferences,
  ExternalDiffToolPreference,
  FileHistoryEntry,
  LoreFileUnmergeableDecision,
  Repository,
  RepositoryFileReference,
  RepositorySnapshot,
  Revision
} from '../../types'
import { operationMessage } from '../operations'
import {
  conflictActionLabelKey,
  hasConflict,
  conflictOperationLabel,
  type AppNotify,
  type RunRepositoryMutation
} from '../repository-session'

interface ChangeSelection {
  selectedIds: string[]
  primaryId: string
}

export interface ChangeStagePlan {
  /** 可以由 Lore 普通批量 Stage 处理的仓库相对路径。 */
  regularPaths: string[]
  /** 必须保留来源关系并逐项交给 Lore 原生 stage_move 的路径变化。 */
  moves: Array<{ sourcePath: string; targetPath: string }>
}

/**
 * 把 UI 文件选区拆成普通路径暂存与原子移动暂存。
 *
 * Move 的来源路径不得再次落入普通 Stage，否则先执行的一半操作可能把同一个移动
 * 降级成独立删除/新增。该函数只建立稳定调用计划，不读取文件系统或修改 DTO。
 */
export function createChangeStagePlan(files: readonly ChangeFile[]): ChangeStagePlan {
  const regularFiles: ChangeFile[] = []
  const moves = files.flatMap((file) => {
    const transition = changeFilePathTransition(file)
    if (!transition) {
      regularFiles.push(file)
      return []
    }
    return [{ sourcePath: transition.sourcePath, targetPath: transition.targetPath }]
  })
  return {
    regularPaths: changeFileOperationPaths(regularFiles),
    moves
  }
}

/**
 * 在仓库快照刷新后修复文件选区。
 *
 * 只保留仍存在的对象 ID；全部失效时选择首个未暂存文本文件，并确保主对象始终属于
 * 当前可见集合。该函数不修改输入，便于独立验证仓库切换和刷新边界。
 */
export function reconcileChangeSelection(
  files: ChangeFile[],
  selectedIds: string[],
  primaryId: string
): ChangeSelection {
  const available = selectedIds.length ? collectChangeObjectIds(files) : null
  const fallback =
    files.find((file) => !file.staged && file.contentClassification.kind !== 'binary') ??
    files.find((file) => !file.staged) ??
    files[0] ??
    null
  const fallbackId = fallback ? changeFileObjectId(fallback.id) : ''
  const retained = selectedIds.filter((id) => available?.has(id))
  const nextSelectedIds = retained.length > 0 ? retained : fallbackId ? [fallbackId] : []
  const nextPrimaryId = nextSelectedIds.includes(primaryId) ? primaryId : (nextSelectedIds[0] ?? '')
  return { selectedIds: nextSelectedIds, primaryId: nextPrimaryId }
}

interface SnapshotSelection extends ChangeSelection {
  repositoryKey: string
  files: ChangeFile[] | undefined
}

/** 快照更新时只校验一次。同名文件 ID 在不同工作区可以重复，绝不能沿用上一仓库的批量选区。 */
export function selectionForSnapshot(
  repositoryKey: string,
  files: ChangeFile[] | undefined,
  previous?: SnapshotSelection
): SnapshotSelection {
  if (previous?.repositoryKey === repositoryKey && previous.files === files) return previous
  const retained = previous?.repositoryKey === repositoryKey ? previous : undefined
  return {
    repositoryKey,
    files,
    ...reconcileChangeSelection(files ?? [], retained?.selectedIds ?? [], retained?.primaryId ?? '')
  }
}

/** 把选中对象和主要目标原子更新，防止快速点击时上一轮微任务把用户刚刚取消的选择补回来。 */
export function useLocalChangeSelection(files: ChangeFile[] | undefined, repositoryKey: string) {
  const [stored, setStored] = useState(() => selectionForSnapshot(repositoryKey, files))
  const current = selectionForSnapshot(repositoryKey, files, stored)
  if (current !== stored) setStored(current)
  const { selectedIds: selectedChangeIds, primaryId: primaryChangeId } = current
  const selectedChange = files?.find((file) => changeFileObjectId(file.id) === primaryChangeId) ?? null
  const selectedChangeFolder = changeDirectoryPathFromObjectId(primaryChangeId)
  const selectChangeFiles = useCallback(
    (selectedIds: string[], primaryId: string | null) => {
      setStored((previous) => {
        if (previous.repositoryKey !== repositoryKey) return previous
        const primary = primaryId && selectedIds.includes(primaryId) ? primaryId : (selectedIds.at(-1) ?? '')
        return { ...previous, selectedIds, primaryId: primary }
      })
    },
    [repositoryKey]
  )
  return { selectedChangeIds, primaryChangeId, selectedChange, selectedChangeFolder, selectChangeFiles }
}

interface FileHistoryState {
  owner: string
  file: RepositoryFileReference
  mode: 'timeline' | 'history'
  entries: FileHistoryEntry[]
  error: string | null
  loading: boolean
}

/** 关闭、切换仓库或打开另一个文件后，旧结果和旧错误仅释放，不更新当前对话框。 */
export function completeFileHistory(
  current: FileHistoryState | null,
  request: FileHistoryState,
  entries: FileHistoryEntry[],
  error: string | null
) {
  return current === request ? { ...request, entries, error, loading: false } : current
}

interface UseLocalChangeActionsOptions {
  applicationMode: ApplicationMode
  activeSnapshot?: RepositorySnapshot
  activeRepository: Repository
  selectedRevision: Revision | null
  revisionDiffSource: string | null
  diffPreferences: DiffPreferences
  defaultIdentity: string
  busy?: boolean
  notify: AppNotify
  runRepositoryMutation: RunRepositoryMutation
  upsertSnapshot: (snapshot: RepositorySnapshot) => void
}

/**
 * 管理本地更改的对象选区、文件历史和所有真实写操作。
 *
 * 组件只接收已经绑定仓库上下文的动作；浏览器演示状态与真实 Lore 调用在这里明确
 * 分流，仓库串行门闩及最终快照刷新继续由 `runRepositoryMutation` 统一保证。
 */
export function useLocalChangeActions({
  applicationMode,
  activeSnapshot,
  activeRepository,
  selectedRevision,
  revisionDiffSource,
  diffPreferences,
  defaultIdentity,
  busy = false,
  notify,
  runRepositoryMutation,
  upsertSnapshot
}: UseLocalChangeActionsOptions) {
  // 请求本身就是所有权标记；同一路径的再次打开也不能接收旧的完成事件。
  const [history, setHistory] = useState<FileHistoryState | null>(null)
  const historyQueue = useRef(new LatestTaskQueue())
  const historyOwner = JSON.stringify([activeRepository.path, activeRepository.branch])
  if (history && history.owner !== historyOwner) setHistory(null)
  useEffect(() => {
    const queue = historyQueue.current
    queue.activate()
    return () => queue.dispose()
  }, [historyOwner])

  // 写入口再次核对最新快照。文件浏览器、快捷键或仍然打开的旧菜单不能绕过冲突会话。
  const ordinaryWritesBlocked = busy || !activeSnapshot || hasConflict(activeSnapshot)
  /** 对明确文件集合执行暂存或取消暂存；混合选区由菜单预先拆分。 */
  const stageChangeFiles = useCallback(
    async (files: ChangeFile[], staged: boolean) => {
      if (ordinaryWritesBlocked || !activeSnapshot || files.length === 0) return
      const ids = new Set(files.map((file) => file.id))
      // Unstage 仍需覆盖 Move 两端；Stage 则交给 Lore 原生 stage_move 保留原子关系。
      const paths = changeFileOperationPaths(files)
      if (applicationMode === 'browser-demo') {
        upsertSnapshot({
          ...activeSnapshot,
          changes: activeSnapshot.changes.map((file) => (ids.has(file.id) ? { ...file, staged } : file))
        })
        return
      }

      await runRepositoryMutation(
        staged ? 'stageFiles' : 'unstageFiles',
        async (repository, operationContext) => {
          if (!staged) return unstagePaths(repository.path, paths, operationContext)

          const plan = createChangeStagePlan(files)

          /*
           * 普通路径可以继续一次批量 Stage；Move 必须逐项调用原生接口。仓库写操作
           * 已由 runRepositoryMutation 串行化，任一步失败后统一重读真实快照，不在
           * React 中伪造部分成功状态。
           */
          if (plan.regularPaths.length > 0) {
            await stagePaths(repository.path, plan.regularPaths, operationContext)
          }
          let result = null
          for (const move of plan.moves) {
            result = await stageMove(repository.path, move.sourcePath, move.targetPath, operationContext)
          }
          return result
        },
        operationMessage('status.fileCountWithPath', { count: files.length, path: paths[0] }),
        'changes'
      )
    },
    [ordinaryWritesBlocked, activeSnapshot, applicationMode, runRepositoryMutation, upsertSnapshot]
  )

  const stageAll = useCallback(
    async (staged: boolean) => {
      if (ordinaryWritesBlocked || !activeSnapshot) return
      if (applicationMode === 'browser-demo') {
        upsertSnapshot({
          ...activeSnapshot,
          changes: setEveryDemoFileStaged(activeSnapshot.changes, staged)
        })
        return
      }

      await runRepositoryMutation(
        staged ? 'stageAll' : 'unstageAll',
        (repository, operationContext) =>
          staged
            ? stagePaths(repository.path, [], operationContext)
            : unstagePaths(repository.path, [], operationContext),
        operationMessage('status.workspaceFilesReloaded', { count: activeSnapshot.changes.length }),
        'changes'
      )
    },
    [ordinaryWritesBlocked, activeSnapshot, applicationMode, runRepositoryMutation, upsertSnapshot]
  )

  /** 对明确选中的冲突文件或单个挂载点执行 Lore 原生解决动作。 */
  const resolveConflictFiles = useCallback(
    async (action: Exclude<ConflictAction, 'abort'>, selection: ConflictSelection) => {
      const session = activeSnapshot?.conflictSession
      if (applicationMode !== 'tauri') {
        notify(t('browserDemoMode'), t('browserDemoModeReadLocal_fca5'), 'warning')
        return
      }
      if (!session || session.kind === 'unknown') {
        notify(t('conflictResolution'), t('conflictOperationCouldNotBeIdentified'), 'warning')
        return
      }

      const link = !Array.isArray(selection)
      if (
        link &&
        (session.kind !== 'merge' ||
          (action !== 'mine' && action !== 'theirs') ||
          !session.linkConflicts?.includes(selection))
      )
        return
      const paths = link
        ? [selection.linkPath]
        : [...new Set(selection.filter((file) => file.conflict).map(changeFilePath))]
      if (paths.length === 0) {
        notify(t('conflictResolution'), t('selectConflictFilesToContinue'), 'warning')
        return
      }
      if (
        action === 'restart' &&
        !confirmLocalized(
          t('confirm.restartConflictFiles', {
            count: paths.length,
            operation: conflictOperationLabel(session.kind),
            repository: activeRepository.name
          })
        )
      ) {
        return
      }

      const operation = session.kind
      await runRepositoryMutation(
        conflictActionLabelKey(action),
        (repository, operationContext) =>
          runConflictAction(repository.path, operation, action, paths, operationContext),
        link
          ? operationMessage('status.linkPinResolved', { path: selection.linkPath })
          : operationMessage('status.conflictFilesUpdated', { count: paths.length }),
        'changes'
      )
    },
    [activeRepository.name, activeSnapshot?.conflictSession, applicationMode, notify, runRepositoryMutation]
  )

  /** Abort 是仓库级恢复动作，必须明确展示仓库和冲突类型。 */
  const abortConflict = useCallback(async () => {
    const session = activeSnapshot?.conflictSession
    if (applicationMode !== 'tauri') {
      notify(t('browserDemoMode'), t('browserDemoModeReadLocal_fca5'), 'warning')
      return
    }
    if (!session || session.kind === 'unknown') {
      notify(t('conflictResolution'), t('conflictOperationCouldNotBeIdentified'), 'warning')
      return
    }
    if (
      !confirmLocalized(
        t('confirm.abortConflictOperation', {
          repository: activeRepository.name,
          operation: conflictOperationLabel(session.kind)
        })
      )
    ) {
      return
    }

    const operation = session.kind
    await runRepositoryMutation(
      'abortConflictOperation',
      (repository, operationContext) =>
        runConflictAction(repository.path, operation, 'abort', undefined, operationContext),
      operationMessage('status.conflictOperationAborted'),
      'changes'
    )
  }, [activeRepository.name, activeSnapshot?.conflictSession, applicationMode, notify, runRepositoryMutation])

  const openChangeFile = useCallback(
    async (file: RepositoryFileReference) => {
      if (applicationMode === 'browser-demo') {
        notify(t('browserDemoMode'), t('status.demoWouldOpenWithSystem', { path: changeFilePath(file) }), 'warning')
        return
      }
      try {
        await openWorkspaceFile(activeRepository.path, changeFilePath(file))
      } catch (error) {
        notify(t('unableToOpenFile'), readErrorMessage(error), 'warning')
      }
    },
    [activeRepository.path, applicationMode, notify]
  )

  const readChangePatches = useCallback(
    async (files: ChangeFile[]) => {
      // 演示模式只生成用于预览/计算导出长度的夹具；后续分支仍会阻止真实保存。
      if (applicationMode === 'browser-demo') return files.map(createDemoWorkingTreeDiff)
      return loadWorkingTreeDiff(activeRepository.path, files.map(changeFilePath), diffPreferences)
    },
    [activeRepository.path, applicationMode, diffPreferences]
  )

  const openWorkspaceChangeExternally = useCallback(
    async (file: ChangeFile, tool: ExternalDiffToolPreference) => {
      const workspaceRevision = activeSnapshot?.repository.revision
      if (!workspaceRevision) {
        notify(t('unableToOpenExternalDiff'), t('currentWorkspaceRevisionAnchor_7eed'), 'warning')
        return
      }
      const relativePath = changeFilePath(file)
      try {
        if (applicationMode === 'browser-demo') {
          notify(t('browserDemoMode'), `${tool.name} · ${relativePath}`, 'warning')
          return
        }
        const result = await openExternalDiff(
          createWorkspaceExternalDiffRequest(activeRepository.path, workspaceRevision, file, tool, {
            before:
              file.status === 'added'
                ? t('emptyFileVersion')
                : `${file.previousPath || relativePath} · ${workspaceRevision.slice(0, 8)}`,
            after: file.status === 'deleted' ? t('emptyFileVersion') : `${relativePath} · ${t('workspace')}`
          })
        )
        notify(t('externalDiff'), `${result.toolName} · PID ${result.processId}`, 'success')
      } catch (error) {
        notify(t('unableToOpenExternalDiff'), readErrorMessage(error), 'warning')
      }
    },
    [activeRepository.path, activeSnapshot?.repository.revision, applicationMode, notify]
  )

  /** 比较 Revision Changes 当前真实基线与目标 Revision，不回退到固定第一父节点。 */
  const openRevisionChangeExternally = useCallback(
    async (file: ChangeFile, tool: ExternalDiffToolPreference) => {
      if (!selectedRevision) return
      const relativePath = changeFilePath(file)
      try {
        if (applicationMode === 'browser-demo') {
          notify(t('browserDemoMode'), `${tool.name} · ${relativePath}`, 'warning')
          return
        }
        const result = await openExternalDiff(
          createRevisionExternalDiffRequest(
            activeRepository.path,
            revisionDiffSource,
            selectedRevision.id,
            file,
            tool,
            {
              before:
                file.status === 'added' || !revisionDiffSource
                  ? t('emptyFileVersion')
                  : `${file.previousPath || relativePath} · ${revisionDiffSource.slice(0, 8)}`,
              after: file.status === 'deleted' ? t('emptyFileVersion') : `${relativePath} · ${selectedRevision.shortId}`
            }
          )
        )
        notify(t('externalDiff'), `${result.toolName} · PID ${result.processId}`, 'success')
      } catch (error) {
        notify(t('unableToOpenExternalDiff'), readErrorMessage(error), 'warning')
      }
    },
    [activeRepository.path, applicationMode, notify, revisionDiffSource, selectedRevision]
  )

  const openConflictExternally = useCallback(
    async (file: ChangeFile, tool: ExternalDiffToolPreference) => {
      const session = activeSnapshot?.conflictSession
      if (!session?.incomingRevision) {
        notify(t('unableToOpenExternalMerge'), t('externalMergeRequiresIncomingRevision'), 'warning')
        return
      }
      try {
        if (applicationMode === 'browser-demo') return
        const result = await openExternalMerge(
          createExternalMergeRequest(
            activeRepository.path,
            file,
            tool,
            session.currentRevision,
            session.incomingRevision,
            {
              base: t('mergeBaseVersion'),
              local: t('mergeLocalVersion'),
              remote: t('mergeRemoteVersion'),
              merged: t('mergeResultVersion')
            }
          )
        )
        notify(t('externalMerge'), `${result.toolName} · PID ${result.processId}`, 'success')
      } catch (error) {
        notify(t('unableToOpenExternalMerge'), readErrorMessage(error), 'warning')
      }
    },
    [activeRepository.path, activeSnapshot?.conflictSession, applicationMode, notify]
  )

  const saveChangesPatch = useCallback(
    async (files: ChangeFile[]) => {
      try {
        const patch = combineUnifiedPatches(await readChangePatches(files))
        const fileName = files.length === 1 ? files[0].name : `workspace-${files.length}-files`
        if (applicationMode === 'browser-demo') {
          notify(t('browserDemoMode'), t('status.demoWouldSavePatchDialog', { count: patch.length }), 'warning')
          return
        }
        const path = await savePatchFile(fileName, patch)
        if (path) notify(t('patchSaved'), path, 'success')
      } catch (error) {
        notify(t('unableToSavePatch'), readErrorMessage(error), 'warning')
      }
    },
    [applicationMode, notify, readChangePatches]
  )

  const discardChangeFiles = useCallback(
    async (files: ChangeFile[]) => {
      if (ordinaryWritesBlocked || !activeSnapshot || files.length === 0) return
      // 移动包含原路径删除和新路径出现，两端必须同时显示在确认里并传入同一次还原。
      const paths = changeFileOperationPaths(files)
      const confirmed = confirmLocalized(
        [
          t('confirm.discardLocalChanges', { count: paths.length }),
          '',
          paths.slice(0, 8).join('\n'),
          paths.length > 8 ? t('status.andMoreFiles', { count: paths.length - 8 }) : '',
          '',
          t('confirm.discardAddedDeleted')
        ]
          .filter((line, index, lines) => line !== '' || (lines[index - 1] !== '' && index !== 0))
          .join('\n')
          .replace(/\n{3,}/g, '\n\n')
      )
      if (!confirmed) return

      if (applicationMode === 'browser-demo') {
        const ids = new Set(files.map((file) => file.id))
        upsertSnapshot({
          ...activeSnapshot,
          changes: activeSnapshot.changes.filter((file) => !ids.has(file.id))
        })
        notify(t('demoChangesDiscarded'), t('status.demoFilesRemoved', { count: files.length }), 'success')
        return
      }

      const currentRevision = activeSnapshot.repository.revision
      if (!currentRevision) {
        notify(t('unableToDiscardChanges'), t('currentWorkspaceBaselineRevision_63d7'), 'warning')
        return
      }
      await runRepositoryMutation(
        'discardLocalChanges',
        (repository, operationContext) =>
          discardWorkspaceFiles(repository.path, paths, currentRevision, operationContext),
        operationMessage('status.filesRestoredTo', { count: paths.length, target: currentRevision.slice(0, 8) }),
        'changes'
      )
    },
    [ordinaryWritesBlocked, activeSnapshot, applicationMode, notify, runRepositoryMutation, upsertSnapshot]
  )

  const ignoreChangeFiles = useCallback(
    async (files: RepositoryFileReference[], byExtension: boolean, instanceOnly = false) => {
      if (ordinaryWritesBlocked || !activeSnapshot || files.length === 0) return
      const paths = files.map(changeFilePath)
      if (applicationMode === 'browser-demo') {
        notify(
          t('browserDemoMode'),
          t(instanceOnly ? 'status.demoWouldAppendInstanceIgnoreRule' : 'status.demoWouldAppendIgnoreRule', {
            kind: (byExtension ? t('extension') : t('path')).toLowerCase()
          }),
          'warning'
        )
        return
      }
      // Instance 规则写入 `<Lore 目录>/ignore`：只对当前工作副本生效、从不提交，且同样只作用于未跟踪路径。
      const label = instanceOnly
        ? byExtension
          ? 'ignoreFileExtensionInstance'
          : 'ignoreFilePathInstance'
        : byExtension
          ? 'ignoreFileExtension'
          : 'ignoreFilePath'
      await runRepositoryMutation(
        label,
        (repository, operationContext) =>
          ignoreWorkspacePaths(repository.path, paths, byExtension, operationContext, instanceOnly),
        operationMessage(instanceOnly ? 'instanceIgnoreUpdatedUntrackedOnly' : 'sharedIgnoreUpdatedUntrackedOnly'),
        'changes'
      )
    },
    [ordinaryWritesBlocked, activeSnapshot, applicationMode, notify, runRepositoryMutation]
  )

  const setChangeFilesUnmergeable = useCallback(
    async (files: ChangeFile[], decision: LoreFileUnmergeableDecision) => {
      if (!activeSnapshot || files.length === 0) return
      const paths = files.filter((file) => file.status !== 'deleted').map(changeFilePath)
      if (paths.length === 0) return
      if (applicationMode === 'browser-demo') {
        notify(t('browserDemoMode'), t('startDesktopAppSetFileUnmergeable'), 'warning')
        return
      }
      await runRepositoryMutation(
        'setFileUnmergeable',
        (repository, operationContext) => setFileUnmergeable(repository.path, paths, decision, operationContext),
        operationMessage('status.fileUnmergeableUpdated', {
          count: paths.length,
          decision: t(
            decision === 'unmergeable'
              ? 'fileMergeabilityUnmergeable'
              : decision === 'mergeable'
                ? 'fileMergeabilityMergeable'
                : 'fileMergeabilityAuto'
          )
        }),
        'changes'
      )
    },
    [activeSnapshot, applicationMode, notify, runRepositoryMutation]
  )

  const openFileHistory = useCallback(
    async (file: RepositoryFileReference, mode: 'timeline' | 'history', startRevision?: string) => {
      if (!activeSnapshot) return
      const request: FileHistoryState = { owner: historyOwner, file, mode, loading: true, entries: [], error: null }
      setHistory(request)
      try {
        const path = changeFilePath(file)
        const { repository, revisions } = activeSnapshot
        const entries: FileHistoryEntry[] =
          applicationMode === 'browser-demo'
            ? revisions.slice(0, 6).map((revision, index) => ({
                path,
                fromPath: '',
                revision: revision.id,
                revisionNumber: revision.revisionNumber,
                parent: revision.parentIds,
                size: 0,
                action: index === 5 ? 'add' : 'keep'
              }))
            : await historyQueue.current.run(() =>
                loadFileHistory(repository.path, path, { branch: repository.branch, revision: startRevision })
              )
        setHistory((current) => completeFileHistory(current, request, entries, null))
      } catch (error) {
        setHistory((current) => completeFileHistory(current, request, [], readErrorMessage(error)))
      }
    },
    [activeSnapshot, applicationMode, historyOwner]
  )
  const closeFileHistory = useCallback(() => {
    historyQueue.current.cancelPending()
    setHistory(null)
  }, [])

  const createRevision = useCallback(
    async (message: string, push: boolean) => {
      if (!activeSnapshot) return
      if (applicationMode === 'browser-demo') {
        notify(t('revisionCreated'), message, 'success')
        upsertSnapshot({
          ...activeSnapshot,
          changes: activeSnapshot.changes.filter((file) => !file.staged)
        })
        return
      }

      /*
       * Commit 成功后只刷新权威仓库快照，保留用户当前所在的本地更改视图。
       * 若操作实际新进入冲突会话，会话层仍会覆盖该默认行为并切回本地更改。
       */
      const committed = await runRepositoryMutation(
        'createRevision',
        (repository, operationContext) => commitRevision(repository.path, message, defaultIdentity, operationContext),
        message
      )
      // 失败的 Commit 不触发 Push。
      if (!committed || !push) return
      await runRepositoryMutation(
        'pushBranch',
        (repository, operationContext) => pushBranch(repository.path, repository.branch, operationContext),
        operationMessage('status.pushedToRemote', { name: activeSnapshot.repository.branch })
      )
    },
    [activeSnapshot, applicationMode, defaultIdentity, notify, runRepositoryMutation, upsertSnapshot]
  )

  return {
    fileHistoryRequest: history,
    fileHistoryEntries: history?.entries ?? [],
    fileHistoryLoading: history?.loading ?? false,
    fileHistoryError: history?.error ?? null,
    stageChangeFiles,
    stageAll,
    resolveConflictFiles,
    abortConflict,
    openChangeFile,
    openWorkspaceChangeExternally,
    openRevisionChangeExternally,
    openConflictExternally,
    saveChangesPatch,
    discardChangeFiles,
    ignoreChangeFiles,
    setChangeFilesUnmergeable,
    openFileHistory,
    closeFileHistory,
    createRevision
  }
}
