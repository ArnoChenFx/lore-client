import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  AppGlobalOverlays,
  AppRepositoryOverlays,
  AppShell,
  AppWorkspace,
  Sidebar,
  WorkspaceTabs,
  type AppUpdateState,
  createPlaceholderRepository,
  useAppFeedback,
  useAppUpdater,
  useAppOverlayState,
  useAppToolbarActions,
  useAppWorkspaceNavigation,
  useAppVersionActions
} from './app/index'
import {
  browserDependencyGraphFixture,
  browserUpdateDialogFixture,
  branches as demoBranches,
  getDemoInspectorFiles,
  initialChanges as demoChanges,
  inspectorFiles as demoInspectorFiles,
  repositories as demoRepositories,
  revisions as demoRevisions,
  shouldUseBrowserDependencyGraphFixture,
  shouldUseBrowserRemoteAuthenticationFixture,
  shouldUseBrowserUpdateDialogFixture,
  tags as demoTags
} from './demo'
import { BranchOverview } from './features/branches'
import { useAvailableExternalTools } from './features/external-tools'
import {
  LocalChanges,
  WorkingTreeDiffContainer,
  useCommitMessageDrafts,
  useLocalChangeActions,
  useLocalChangeSelection,
  useLocalChangesAutoRefresh
} from './features/local-changes'
import {
  operationMessage,
  selectActiveOperationRecord,
  selectActiveProgressRecord,
  useOperationHistory
} from './features/operations'
import {
  RepositoryWelcome,
  conflictOperationLabel,
  hasConflict,
  useAuthUrlPrompt,
  runRepositoryMutationLifecycle,
  useRepositoryEntryController,
  useRepositoryRefresh,
  useRemoteAuthenticationRecovery,
  useRepositorySession,
  useRepositoryAuthorEnrichment,
  useRepositorySessionLifecycle,
  repositorySessionKey,
  resolveRepositoryTabPresentation,
  updateRepositoryTabCustomizations,
  type RepositoryTabCustomizationPatch,
  useSharedStoreController
} from './features/repository-session'
import { useRepositoryToolsController } from './features/repository-tools'
import {
  HistoryPanelContainer,
  Inspector,
  useRevisionFileActions,
  useRevisionInspectorData
} from './features/revision-inspector'
import { TagOverview } from './features/tags'
import { WorkspaceFilePreview, WorkspaceFilesPanel, useWorkspaceFileLock } from './features/workspace-files'
import { useClientPreferences } from './hooks/useClientPreferences'
import { useTheme } from './hooks/useTheme'
import { useWorkspaceLayout } from './hooks/useWorkspaceLayout'
import { setAppLanguage, confirmLocalized, t } from './i18n'
import {
  DEFAULT_SERVER_URL,
  getApplicationMode,
  loadBinaryFilePreview,
  loadRevisionText,
  loadRepositorySnapshot,
  pushBranch,
  openExternalDiff,
  selectExternalDiffExecutable,
  writeConflictResolution
} from './services/lore'
import {
  changeDirectoryPathFromObjectId,
  changeFileObjectId,
  changeFilePath,
  readErrorMessage,
  repositoryPathKey
} from './shared/lib'
import { PaneResizer } from './shared/ui'
import type { ConflictResolutionResult } from './shared/ui'
import type {
  BinaryFilePreview,
  ChangeFile,
  NavigationView,
  OperationContext,
  OperationDetail,
  Repository,
  RepositoryFileReference,
  RepositorySnapshot,
  WorkspaceDirectoryEntry
} from './types'

function toWorkspaceFileReference(relativePath: string): RepositoryFileReference {
  const normalized = relativePath.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  const separatorIndex = normalized.lastIndexOf('/')
  return {
    id: `workspace-file:${normalized}`,
    path: separatorIndex >= 0 ? normalized.slice(0, separatorIndex) : '.',
    name: separatorIndex >= 0 ? normalized.slice(separatorIndex + 1) : normalized,
    contentClassification: { kind: 'unknown', source: 'deferred' }
  }
}

const EMPTY_DEMO_FILES: ChangeFile[] = []
const applicationMode = getApplicationMode()
const dependencyGraphFixtureEnabled = shouldUseBrowserDependencyGraphFixture(applicationMode)
const remoteAuthenticationFixtureEnabled = shouldUseBrowserRemoteAuthenticationFixture(applicationMode)
const updateDialogFixtureEnabled = shouldUseBrowserUpdateDialogFixture(applicationMode)

const browserDemoSnapshots: RepositorySnapshot[] = demoRepositories.map((repository, index) => ({
  repository:
    remoteAuthenticationFixtureEnabled && index < 2
      ? {
          ...repository,
          online: false,
          remoteState: 'unauthorized',
          remoteUrl: `lore://127.0.0.1:41337/${repository.name}`,
          serverUrl: 'lore://127.0.0.1:41337'
        }
      : repository,
  branches: demoBranches,
  revisions: demoRevisions,
  changes: demoChanges,
  tags: demoTags,
  conflictSession: null,
  loadedAt: new Date().toISOString()
}))

function App() {
  const {
    preferences,
    ready: preferencesReady,
    error: preferencesError,
    update: updatePreferences
  } = useClientPreferences()

  /*
   * 语言切换必须在副作用中执行，不能在渲染期间调用，否则会触发
   * "Cannot update a component while rendering" 警告。
   */
  useEffect(() => {
    setAppLanguage(preferences.language)
    if (typeof document !== 'undefined') {
      document.documentElement.lang = preferences.language
    }
  }, [preferences.language])
  const { preference, resolvedTheme, setPreference, toggleTheme } = useTheme()
  const { primaryWidth, sidebarWidth, resizePrimary, resizeSidebar, resetLayout } = useWorkspaceLayout()
  // 浏览器演示与 Vite 开发构建没有正式签名公钥和发布端点，不执行无意义的更新请求。
  const appUpdater = useAppUpdater(
    applicationMode === 'tauri' && import.meta.env.PROD,
    preferencesReady && preferences.automaticallyCheckForUpdates
  )
  const updateState: AppUpdateState = updateDialogFixtureEnabled ? browserUpdateDialogFixture : appUpdater.state
  const {
    snapshots: sessionSnapshots,
    activeRepositoryId,
    selectedRevisionId,
    selectedBranchId,
    selectedTagId,
    unavailableRepositoryPaths,
    setSelectedRevisionId,
    setSelectedBranchId,
    setSelectedTagId,
    activateRepositorySnapshot,
    upsertSnapshot,
    requests,
    applySnapshot,
    applyHistory,
    applyAuthorNames,
    isActiveRepository,
    reorderRepositoryTabs,
    replaceRepositorySession,
    removeRepositorySnapshot
  } = useRepositorySession(applicationMode === 'browser-demo' ? browserDemoSnapshots : [], {
    revisionId: demoRevisions[0]?.id,
    branchId: demoBranches.find((branch) => branch.current)?.id ?? demoBranches[0]?.id,
    tagId: demoTags[0]?.id
  })
  const {
    commandPaletteOpen,
    serverDialogOpen,
    settingsOpen,
    settingsInitialCategory,
    updateDialogOpen,
    searchOpen,
    operationsOpen,
    aboutOpen,
    setCommandPaletteOpen,
    setServerDialogOpen,
    setSettingsOpen,
    setSettingsInitialCategory,
    setUpdateDialogOpen,
    setSearchOpen,
    setOperationsOpen,
    setAboutOpen,
    showUpdate
  } = useAppOverlayState()
  const {
    activeView,
    setActiveView,
    inspectorTab,
    setInspectorTab,
    revisionRevealRequest,
    consumeRevealRequest,
    revealRevision,
    handleSearchResult
  } = useAppWorkspaceNavigation({
    preferredInspectorTab: preferences.inspectorTab,
    preferencesReady,
    onInspectorTabPreferenceChange: (inspectorTab) => updatePreferences({ inspectorTab }),
    repositoryKey: activeRepositoryId,
    onBranchSelect: setSelectedBranchId
  })
  const { toast, runtimeInfo, notify, closeToast } = useAppFeedback({
    updateState,
    preferencesError,
    showUpdate
  })
  const enterOfflineMode = useCallback(() => setServerDialogOpen(false), [setServerDialogOpen])
  const remoteAuthentication = useRemoteAuthenticationRecovery({
    applicationMode,
    snapshots: sessionSnapshots,
    requests,
    applySnapshot,
    onEnterOfflineMode: enterOfflineMode
  })
  // 浏览器登录的确认代码提示与发起入口无关：任何入口触发的交互登录都经
  // 同一广播到达这里，登录结束自动收起（见 useAuthUrlPrompt）。
  const authUrlPrompt = useAuthUrlPrompt()
  /*
   * 会话仍保存 Lore 返回的原始认证状态；所有界面统一消费离线投影，确保用户跳过后
   * 标题栏、工具栏、状态栏与仓库工具不会显示互相冲突的连接状态。
   */
  const snapshots = remoteAuthentication.snapshots
  useRepositoryAuthorEnrichment({
    enabled: applicationMode === 'tauri',
    snapshots,
    authStateVersion: remoteAuthentication.authStateVersion,
    bindings: preferences.authAccountBindings,
    requests,
    applyAuthorNames
  })
  const {
    operations,
    loreOperationStreams,
    activeRequests,
    activeCount: activeOperationCount,
    beginOperation,
    finishOperation,
    clearCompleted: clearCompletedOperations
  } = useOperationHistory(applicationMode === 'tauri')
  const { availableExternalToolIds, availableExternalDiffTools, availableExternalMergeTools } =
    useAvailableExternalTools(preferences)
  // 渲染期可读的 workspace 节点镜像。PaneResizer 在事件处理器里读取 container，
  // 用 callback ref 把节点同步进 state，DOM 挂载语义不变。
  const [workspaceNode, setWorkspaceNode] = useState<HTMLElement | null>(null)
  const attachWorkspaceNode = useCallback((node: HTMLElement | null) => {
    setWorkspaceNode(node)
  }, [])
  const activeSnapshot =
    snapshots.find((snapshot) => repositorySessionKey(snapshot) === activeRepositoryId) ?? snapshots[0]
  const activeRepositoryPath = activeSnapshot?.repository.path ?? ''
  const operationWorkspace = activeSnapshot?.repository.path ?? null
  const activeProgressRecord = useMemo(
    () => selectActiveProgressRecord(loreOperationStreams, activeRequests, operationWorkspace),
    [loreOperationStreams, activeRequests, operationWorkspace]
  )
  const activeOperationRecord = useMemo(
    () => selectActiveOperationRecord(operations, activeRequests, operationWorkspace, activeProgressRecord?.requestId),
    [operations, activeRequests, operationWorkspace, activeProgressRecord]
  )
  const notifyRepositoryRefreshError = useCallback(
    (error: unknown) => notify(t('unableToRefreshLocalChanges'), readErrorMessage(error), 'warning'),
    [notify]
  )
  const {
    refreshingRepositoryPaths,
    refreshActiveRepositorySnapshot,
    tryBeginRepositoryMutation,
    finishRepositoryMutation
  } = useRepositoryRefresh({
    enabled: applicationMode === 'tauri',
    networkEnabled: !activeSnapshot || !remoteAuthentication.isRepositoryNetworkPaused(activeSnapshot.repository),
    repositoryPath: activeRepositoryPath,
    remoteState: activeSnapshot?.repository.remoteState ?? 'local',
    requests,
    applySnapshot,
    onRefreshError: notifyRepositoryRefreshError
  })
  useLocalChangesAutoRefresh({
    applicationMode,
    activeView,
    repositoryPath: activeRepositoryPath,
    refresh: refreshActiveRepositorySnapshot
  })
  const activeRepository = activeSnapshot?.repository ?? createPlaceholderRepository()
  const repositoryTabs = useMemo(
    () =>
      snapshots.map((snapshot) => ({
        sessionKey: repositorySessionKey(snapshot),
        repository: snapshot.repository,
        ...resolveRepositoryTabPresentation(snapshot.repository, preferences.repositoryTabCustomizations)
      })),
    [preferences.repositoryTabCustomizations, snapshots]
  )
  const activeRepositoryPresentation = resolveRepositoryTabPresentation(
    activeRepository,
    preferences.repositoryTabCustomizations
  )

  /** Tab 覆盖只作用于真实已打开仓库；占位仓库和失效旧路径不会生成孤立偏好。 */
  const updateRepositoryTabCustomization = useCallback(
    (repositoryPath: string, patch: RepositoryTabCustomizationPatch) => {
      const snapshot = snapshots.find(
        (candidate) => repositoryPathKey(candidate.repository.path) === repositoryPathKey(repositoryPath)
      )
      if (!snapshot) return
      updatePreferences({
        repositoryTabCustomizations: updateRepositoryTabCustomizations(
          preferences.repositoryTabCustomizations,
          snapshot.repository,
          patch
        )
      })
    },
    [preferences.repositoryTabCustomizations, snapshots, updatePreferences]
  )
  const selectedRevision =
    activeSnapshot?.revisions.find((revision) => revision.id === selectedRevisionId) ??
    activeSnapshot?.revisions.find((revision) => revision.id === activeSnapshot.repository.revision) ??
    activeSnapshot?.revisions[0] ??
    null
  const { selectedChangeIds, primaryChangeId, selectedChange, selectedChangeFolder, selectChangeFiles } =
    useLocalChangeSelection(activeSnapshot?.changes, activeRepositoryId)
  const commitDraftSources = useMemo(
    () =>
      snapshots.map((snapshot) => ({
        repositoryKey: repositorySessionKey(snapshot),
        conflictActive: Boolean(snapshot.conflictSession)
      })),
    [snapshots]
  )
  const { commitMessageDraft, setCommitMessageDraft } = useCommitMessageDrafts(commitDraftSources, activeRepositoryId)
  const revealLocalChange = useCallback(
    (id: string) => {
      const fileId = changeFileObjectId(id)
      selectChangeFiles([fileId], fileId)
      setActiveView('changes')
    },
    [selectChangeFiles, setActiveView]
  )
  const currentRevisionId = activeSnapshot?.repository.revision
  /*
   * 本地更改允许完全收起最右侧 Diff；其他一级视图仍需要 Revision Inspector，
   * 因此这里只在本地更改页根据独立偏好缩减外层工作区列数。
   */
  const workspaceInspectorVisible = activeView !== 'changes' || preferences.localChangesDiffVisible
  const loadActiveRepositoryBinaryPreview = useCallback(
    (path: string, revision?: string, metadataOnly = false): Promise<BinaryFilePreview> =>
      loadBinaryFilePreview(activeRepository.path, path, revision, metadataOnly, preferences.binaryPreviewLimitMib),
    [activeRepository.path, preferences.binaryPreviewLimitMib]
  )
  /**
   * 浏览器演示的 Revision 文本读取：目标 Revision 的调用返回新侧内容，其余
   * （比较基线）返回旧侧内容，让展开全文在纯前端预览中呈现前后差异。
   */
  /** 展开全文时按需读取活动仓库指定 Revision 的真实文本文件。 */
  const loadActiveRepositoryRevisionText = useCallback(
    async (revision: string, path: string) => loadRevisionText(activeRepository.path, revision, path),
    [activeRepository.path]
  )
  // 浏览和本地变更使用独立的文件预览。后台刷新不能替隐藏的修订面板发出历史树或补丁请求。
  const visibleRevision = activeView === 'files' || activeView === 'changes' ? null : selectedRevision
  const demoRevisionFiles = useMemo(() => {
    return applicationMode === 'browser-demo' && visibleRevision
      ? getDemoInspectorFiles(visibleRevision, demoInspectorFiles)
      : EMPTY_DEMO_FILES
  }, [visibleRevision])
  const {
    visibleInspectorFiles,
    visibleRevisionFiles,
    revisionTreeReady,
    inspectorRevision,
    revisionChangesRevisionId,
    revisionChangesLoading,
    revisionChangesError,
    revisionDiffSource,
    revisionDiffs,
    revisionDiffLoading,
    revisionDiffError,
    revisionDiffNotice,
    revisionFilesLoading,
    revisionFilesError,
    selectRevisionPrimaryChange,
    selectRevisionDiffSource
  } = useRevisionInspectorData({
    applicationMode,
    repositoryPath: activeRepository.path,
    selectedRevision: visibleRevision,
    inspectorTab,
    diffPreferences: preferences.diff,
    binaryDiffVisible: preferences.binaryDiffVisible,
    revisionChangesDiffVisible: preferences.revisionChangesDiffVisible,
    demoRevisionFiles
  })

  const sharedStores = useSharedStoreController({
    applicationMode,
    beginOperation,
    finishOperation,
    notify
  })
  const {
    busyAction,
    setBusyAction,
    activateSnapshot,
    openRepository,
    openServer: refreshServerRepositories,
    initializationDialog,
    serverDialog,
    cloneDialog
  } = useRepositoryEntryController({
    applicationMode,
    defaultIdentity: preferences.defaultIdentity,
    sharedStoreInfo: sharedStores.info,
    activateRepositorySnapshot,
    requests,
    applySnapshot,
    setActiveView,
    setServerDialogOpen,
    tryBeginRepositoryMutation,
    finishRepositoryMutation,
    beginOperation,
    finishOperation,
    refreshSharedStores: sharedStores.refresh,
    notify,
    serverDialogOpen,
    authStateVersion: remoteAuthentication.authStateVersion,
    onAuthenticationRequired: remoteAuthentication.requestAuthentication,
    onAuthStateChange: remoteAuthentication.refreshAuthenticationState
  })
  useRepositorySessionLifecycle({
    applicationMode,
    snapshots,
    activeRepositoryId,
    unavailableRepositoryPaths,
    requests,
    replaceRepositorySession,
    activateSnapshot,
    updatePreferences,
    setBusyAction,
    notify
  })
  /**
   * 写操作成功后统一重读仓库快照，确保 UI 以 Lore 的最终事件为准，
   * 不用本地乐观状态掩盖冲突、远端推进或文件扫描差异。
   *
   * `labelKey` 必须是语义键而非已翻译文案；busy 状态与 Toast 都在使用时再 `t()`，
   * 避免启动恢复等长操作期间切换语言后仍显示旧语言。
   */
  const runRepositoryMutation = useCallback(
    async (
      labelKey: string,
      task: (repository: Repository, context: OperationContext) => Promise<unknown>,
      successDetail: string | OperationDetail,
      nextView?: NavigationView,
      projectSnapshot?: (activeSnapshot: RepositorySnapshot, mutationResult: unknown) => RepositorySnapshot
    ) => {
      if (!activeSnapshot) {
        await openRepository()
        return false
      }
      if (!tryBeginRepositoryMutation()) {
        notify(t('repositoryOperationInProgress'), t('waitCurrentLoreCommandFinish_8cd5'), 'warning')
        return false
      }
      const request = requests.beginMutation(activeSnapshot.repository.path)
      if (!request) {
        finishRepositoryMutation()
        return false
      }
      const ownsActiveView = () => requests.isCurrent(request) && isActiveRepository(activeSnapshot.repository.path)

      try {
        setBusyAction(labelKey)
        return await runRepositoryMutationLifecycle({
          activeSnapshot,
          labelKey,
          task,
          projectSnapshot,
          successDetail,
          nextView,
          loadSnapshot: loadRepositorySnapshot,
          applySnapshot: (snapshot) => {
            if (applySnapshot(request, snapshot) && ownsActiveView()) activateSnapshot(snapshot)
          },
          ownsActiveView,
          selectView: setActiveView,
          focusConflictFile: (file) => {
            const objectId = changeFileObjectId(file.id)
            selectChangeFiles([objectId], objectId)
          },
          conflictTitle: (snapshot) =>
            snapshot.conflictSession ? conflictOperationLabel(snapshot.conflictSession.kind) : t('conflictDetected'),
          notify,
          beginOperation,
          finishOperation
        })
      } finally {
        requests.finishMutation(request)
        finishRepositoryMutation()
        setBusyAction(null)
      }
    },
    [
      activateSnapshot,
      activeSnapshot,
      beginOperation,
      finishOperation,
      finishRepositoryMutation,
      isActiveRepository,
      notify,
      openRepository,
      selectChangeFiles,
      setActiveView,
      setBusyAction,
      tryBeginRepositoryMutation,
      requests,
      applySnapshot
    ]
  )

  const {
    branchCreateSource,
    branchArchiveTarget,
    tagCreateSource,
    editingTag,
    tagDetails,
    tagMenu,
    versionMenu,
    openBranchCreateDialog,
    closeBranchCreateDialog,
    closeBranchArchiveDialog,
    confirmBranchArchive,
    openTagCreateDialog,
    closeTagDialog,
    showTagDetails,
    closeTagMenu,
    closeVersionMenu,
    createNewBranch,
    openCurrentBranchCreateDialog,
    openCurrentTagCreateDialog,
    createNewTag,
    saveTagChanges,
    selectTag,
    locateTagRevision,
    locateArchivedBranchRevision,
    openTagContextMenu,
    beginEditingTag,
    deleteTagFromMenu,
    selectBranch,
    locateSidebarBranchRevision,
    openRevisionContextMenu,
    openBranchContextMenu,
    openRevisionInInspector,
    checkoutRevisionFromList,
    cherryPickFromMenu,
    revertFromMenu,
    switchBranchFromMenu,
    pushBranchFromMenu,
    mergeBranchFromMenu,
    archiveBranchFromMenu
  } = useAppVersionActions({
    applicationMode,
    activeSnapshot,
    activeRepository,
    notify,
    runRepositoryMutation,
    setActiveView,
    setSelectedRevisionId,
    setSelectedBranchId,
    setSelectedTagId,
    revealRevision
  })

  const {
    fileHistoryRequest,
    fileHistoryEntries,
    fileHistoryLoading,
    fileHistoryError,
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
  } = useLocalChangeActions({
    busy: Boolean(busyAction),
    applicationMode,
    activeSnapshot,
    activeRepository,
    selectedRevision,
    revisionDiffSource,
    diffPreferences: preferences.diff,
    defaultIdentity: preferences.defaultIdentity,
    notify,
    runRepositoryMutation,
    upsertSnapshot
  })

  /**
   * 行内冲突解决写回：内容由 Diffs 库在浏览器内组装，但写回必须进入 Repository
   * 串行门闩，成功后按 Lore 最终快照收口；当前文件可能已被其他进程改动，因此
   * 不乐观更新本地列表，统一交给 runRepositoryMutation 重读真实状态。
   */
  const resolveInlineConflict = useCallback(
    async (file: ChangeFile, result: ConflictResolutionResult) => {
      const session = activeSnapshot?.conflictSession
      if (applicationMode !== 'tauri') {
        notify(t('browserDemoMode'), t('browserDemoModeReadLocal_fca5'), 'warning')
        return
      }
      if (!session || session.kind === 'unknown') {
        notify(t('conflictResolution'), t('conflictOperationCouldNotBeIdentified'), 'warning')
        return
      }
      // 在闭包外固定操作类型，避免回调内重新读取属性时丢失 unknown 收窄。
      await runRepositoryMutation(
        'markConflictResolved',
        (repository, operationContext) =>
          writeConflictResolution(
            repository.path,
            session,
            changeFilePath(file),
            result.expectedContent,
            result.resolvedContent,
            operationContext
          ),
        operationMessage('status.conflictFilesUpdated', { count: 1 }),
        'changes'
      )
    },
    [activeSnapshot?.conflictSession, notify, runRepositoryMutation]
  )

  /** 从配置页直接 Push 当前分支；远端地址必须已经落盘，不能使用未保存草稿。 */
  const pushCurrentRepository = useCallback(async () => {
    if (!activeSnapshot?.repository.remoteUrl) {
      notify(t('unableToPush'), t('saveTheLoreServerAddressFirst'), 'warning')
      return
    }
    if (
      !confirmLocalized(
        t('confirm.pushCurrentBranch', {
          branch: activeSnapshot.repository.branch,
          remote: activeSnapshot.repository.remoteUrl
        })
      )
    ) {
      return
    }
    await runRepositoryMutation(
      'pushBranch',
      (repository, operationContext) => pushBranch(repository.path, repository.branch, operationContext),
      operationMessage('status.pushedToRemote', {
        name: activeSnapshot.repository.branch
      })
    )
  }, [activeSnapshot, notify, runRepositoryMutation])

  /** Repository Tools 关闭后再切换主视图，避免弹层保留旧 Revision 上下文。 */
  const locateRevisionFromTools = useCallback(
    (revision: string) => {
      setSelectedRevisionId(revision)
      setActiveView('history')
    },
    [setActiveView, setSelectedRevisionId]
  )
  const repositoryTools = useRepositoryToolsController({
    applicationMode,
    activeSnapshot,
    repositorySnapshots: snapshots,
    authAccountBindings: preferences.authAccountBindings,
    onAuthAccountBindingsChange: (authAccountBindings) => updatePreferences({ authAccountBindings }),
    defaultIdentity: preferences.defaultIdentity,
    busyAction,
    initialDependencyQuery: dependencyGraphFixtureEnabled ? browserDependencyGraphFixture : null,
    notify,
    openRepository,
    runRepositoryMutation,
    upsertSnapshot,
    pushCurrentRepository,
    locateRevision: locateRevisionFromTools,
    openAccounts: () => {
      setSettingsInitialCategory('accounts')
      setSettingsOpen(true)
    },
    authStateVersion: remoteAuthentication.authStateVersion,
    onAuthenticationRequired: remoteAuthentication.requestAuthentication,
    onAuthStateChange: remoteAuthentication.refreshAuthenticationState
  })
  const {
    fileLocks,
    fileLockState,
    open: openRepositoryTools,
    acquireFileLocks: acquireActiveFileLocks,
    releaseFileLocks: releaseActiveFileLocks
  } = repositoryTools
  const selectedFileLock = selectedChange
    ? (fileLocks.find((lock) => lock.path === changeFilePath(selectedChange)) ?? null)
    : null
  const { revealCurrentFile, resetRevisionFile } = useRevisionFileActions({
    applicationMode,
    activeSnapshot,
    runRepositoryMutation,
    notify
  })
  const { handleToolbarAction } = useAppToolbarActions({
    applicationMode,
    activeSnapshot,
    openRepository,
    openServer: refreshServerRepositories,
    openRepositoryTool: openRepositoryTools,
    runRepositoryMutation,
    resetLayout,
    setActiveView,
    setCommandPaletteOpen,
    setSettingsOpen,
    setSettingsInitialCategory,
    setSearchOpen,
    setOperationsOpen,
    setAboutOpen,
    onCreateBranch: openCurrentBranchCreateDialog,
    onCreateTag: openCurrentTagCreateDialog,
    notify
  })

  const appOverlays = (
    <>
      <AppGlobalOverlays
        commandPalette={
          commandPaletteOpen
            ? {
                onClose: () => setCommandPaletteOpen(false),
                onRun: (action) => void handleToolbarAction(action)
              }
            : null
        }
        initialization={initializationDialog}
        server={serverDialogOpen ? serverDialog : null}
        clone={cloneDialog}
        settings={
          settingsOpen
            ? {
                preference,
                language: preferences.language,
                automaticallyCheckForUpdates: preferences.automaticallyCheckForUpdates,
                binaryPreviewLimitMib: preferences.binaryPreviewLimitMib,
                defaultIdentity: preferences.defaultIdentity,
                externalDiffTools: preferences.externalDiffTools,
                externalMergeTools: preferences.externalMergeTools,
                availableExternalToolIds,
                initialCategory: settingsInitialCategory,
                accountsPanel: repositoryTools.accountsPanelProps,
                sharedStoreInfo: sharedStores.info,
                sharedStoreLoading: sharedStores.loading,
                sharedStoreBusy: sharedStores.busy,
                sharedStoreError: sharedStores.error,
                initialSharedStoreRemoteUrl: activeSnapshot?.repository.serverUrl ?? DEFAULT_SERVER_URL,
                onPreferenceChange: setPreference,
                onLanguageChange: (language) => updatePreferences({ language }),
                onAutomaticallyCheckForUpdatesChange: (automaticallyCheckForUpdates) =>
                  updatePreferences({ automaticallyCheckForUpdates }),
                onBinaryPreviewLimitMibChange: (binaryPreviewLimitMib) => updatePreferences({ binaryPreviewLimitMib }),
                onDefaultIdentityChange: (defaultIdentity) => updatePreferences({ defaultIdentity }),
                onExternalDiffToolsChange: (externalDiffTools) => updatePreferences({ externalDiffTools }),
                onExternalMergeToolsChange: (externalMergeTools) => updatePreferences({ externalMergeTools }),
                onChooseExternalDiffExecutable: selectExternalDiffExecutable,
                onRefreshSharedStores: sharedStores.refresh,
                onChooseSharedStoreParent: sharedStores.chooseParent,
                onCreateSharedStore: (remoteUrl, parentPath, limits) =>
                  void sharedStores.create(remoteUrl, parentPath, limits),
                onSharedStoreAutomaticChange: (enabled) => void sharedStores.setAutomatic(enabled),
                sharedStoreRegistry: sharedStores.registry,
                sharedStoreRegistryBusy: sharedStores.registryBusy,
                sharedStoreRegistryError: sharedStores.registryError,
                sharedStoreListInstances: sharedStores.listInstances,
                onSharedStoreListInstancesChange: sharedStores.setListInstances,
                onLoadSharedStoreRegistry: () => void sharedStores.loadRegistry(),
                updateState,
                onCheckForUpdates: () => void appUpdater.checkForUpdates(),
                onShowUpdate: showUpdate,
                onResetLayout: () => {
                  resetLayout()
                  notify(t('workspaceLayoutRestored'), t('paneWidthsHaveBeenReset'), 'success')
                },
                onClose: () => setSettingsOpen(false)
              }
            : null
        }
        search={
          searchOpen && activeSnapshot
            ? {
                revisions: activeSnapshot.revisions,
                branches: activeSnapshot.branches,
                changes: activeSnapshot.changes,
                onSelect: (result) => {
                  if (result.kind === 'branch') locateSidebarBranchRevision(result.value)
                  else {
                    const changeId = handleSearchResult(result)
                    if (changeId) revealLocalChange(changeId)
                  }
                },
                onClose: () => setSearchOpen(false)
              }
            : null
        }
        operations={
          operationsOpen
            ? {
                operations,
                streams: loreOperationStreams,
                activeRequests,
                onClear: clearCompletedOperations,
                onClose: () => setOperationsOpen(false)
              }
            : null
        }
        about={aboutOpen ? { runtimeInfo, onClose: () => setAboutOpen(false) } : null}
        update={
          updateDialogOpen && updateState.availableVersion
            ? {
                state: updateState,
                // 浏览器夹具只验证界面；主操作关闭预览，不伪造下载或安装成功。
                onInstall: updateDialogFixtureEnabled
                  ? () => setUpdateDialogOpen(false)
                  : () => void appUpdater.installUpdate(),
                onClose: () => setUpdateDialogOpen(false)
              }
            : null
        }
        remoteAuthentication={
          remoteAuthentication.authenticationTarget
            ? {
                target: remoteAuthentication.authenticationTarget,
                busy: remoteAuthentication.authenticationBusy,
                error: remoteAuthentication.authenticationError,
                onAuthenticate: () => void remoteAuthentication.authenticate(),
                onContinueOffline: remoteAuthentication.continueOffline
              }
            : null
        }
        authUrl={authUrlPrompt.prompt ? { prompt: authUrlPrompt.prompt, onDismiss: authUrlPrompt.dismiss } : null}
      />
      <AppRepositoryOverlays
        branchCreate={
          branchCreateSource
            ? {
                busy: busyAction === 'createBranch',
                source: branchCreateSource,
                onCreate: (name, scope) => void createNewBranch(name, scope),
                onClose: closeBranchCreateDialog
              }
            : null
        }
        branchArchive={
          branchArchiveTarget
            ? {
                busy: busyAction === 'archiveBranch',
                branch: branchArchiveTarget,
                onConfirm: (includeLayers) => {
                  confirmBranchArchive(branchArchiveTarget, includeLayers)
                },
                onClose: closeBranchArchiveDialog
              }
            : null
        }
        tagEditor={
          tagCreateSource || editingTag
            ? {
                busy: busyAction === 'createTag' || busyAction === 'editTag',
                source: editingTag
                  ? {
                      kind: 'revision',
                      branch: editingTag.branch,
                      revision: editingTag.revision
                    }
                  : tagCreateSource!,
                tag: editingTag,
                onSubmit: (name, message) =>
                  editingTag ? void saveTagChanges(name, message) : void createNewTag(name, message),
                onClose: () => {
                  if (busyAction === 'createTag' || busyAction === 'editTag') return
                  closeTagDialog()
                }
              }
            : null
        }
        tagDetails={
          tagDetails
            ? {
                tag: tagDetails,
                onEdit: beginEditingTag,
                onLocateRevision: locateTagRevision,
                onClose: () => showTagDetails(null)
              }
            : null
        }
        fileHistory={
          fileHistoryRequest && activeSnapshot
            ? {
                file: fileHistoryRequest.file,
                mode: fileHistoryRequest.mode,
                entries: fileHistoryEntries,
                revisions: activeSnapshot.revisions,
                loading: fileHistoryLoading,
                error: fileHistoryError,
                onSelectRevision: (revision) => {
                  setSelectedRevisionId(revision.id)
                  setActiveView('history')
                  closeFileHistory()
                },
                onClose: closeFileHistory
              }
            : null
        }
        repositoryTools={{ controller: repositoryTools }}
        versionMenu={
          versionMenu
            ? {
                request: versionMenu,
                currentBranch: activeRepository.branch,
                currentRevisionId: activeSnapshot?.repository.revision,
                busy: busyAction !== null,
                onClose: closeVersionMenu,
                onOpenRevision: openRevisionInInspector,
                onCheckoutRevision: (revision) => void checkoutRevisionFromList(revision),
                onCherryPickRevision: (revision) => void cherryPickFromMenu(revision),
                onRevertRevision: (revision) => void revertFromMenu(revision),
                onSwitchBranch: (branch) => void switchBranchFromMenu(branch),
                onPushBranch: (branch) => void pushBranchFromMenu(branch),
                onMergeBranch: (branch) => void mergeBranchFromMenu(branch),
                onArchiveBranch: (branch) => archiveBranchFromMenu(branch),
                onOpenBranchRevision: locateArchivedBranchRevision,
                onCreateBranch: openBranchCreateDialog,
                onCreateTag: openTagCreateDialog,
                onNotify: notify
              }
            : null
        }
        tagMenu={
          tagMenu
            ? {
                request: tagMenu,
                busy: busyAction !== null,
                onClose: closeTagMenu,
                onDetails: showTagDetails,
                onLocateRevision: locateTagRevision,
                onEdit: beginEditingTag,
                onDelete: (tag) => void deleteTagFromMenu(tag),
                onNotify: notify
              }
            : null
        }
      />
    </>
  )

  const [selectedWorkspaceFileState, setSelectedWorkspaceFileState] = useState<{
    repositoryId: string
    entry: WorkspaceDirectoryEntry
  } | null>(null)
  const [workspaceTrackedFilesState, setWorkspaceTrackedFilesState] = useState<{
    repositoryId: string
    files: ReadonlySet<string> | null
  } | null>(null)
  const handleWorkspaceTrackedFilesChange = useCallback(
    (files: ReadonlySet<string> | null) => {
      setWorkspaceTrackedFilesState({ repositoryId: activeRepositoryId, files })
    },
    [activeRepositoryId]
  )
  const selectedWorkspaceFile =
    selectedWorkspaceFileState?.repositoryId === activeRepositoryId ? selectedWorkspaceFileState.entry : null
  const selectedWorkspaceChange = useMemo(() => {
    if (!selectedWorkspaceFile || !activeSnapshot) return undefined
    return activeSnapshot.changes.find((change) => changeFilePath(change) === selectedWorkspaceFile.path)
  }, [activeSnapshot, selectedWorkspaceFile])
  const selectedWorkspaceTrackingState = useMemo(() => {
    if (!selectedWorkspaceFile) return 'unknown' as const
    if (selectedWorkspaceChange) return 'changed' as const
    const trackedFiles =
      workspaceTrackedFilesState?.repositoryId === activeRepositoryId ? workspaceTrackedFilesState.files : null
    if (!trackedFiles) return 'unknown' as const
    return trackedFiles.has(selectedWorkspaceFile.path) ? ('tracked' as const) : ('local' as const)
  }, [activeRepositoryId, selectedWorkspaceChange, selectedWorkspaceFile, workspaceTrackedFilesState])
  const workspaceLock = useWorkspaceFileLock(
    activeRepository.path,
    activeRepository.branch,
    selectedWorkspaceFile?.path,
    activeSnapshot?.loadedAt,
    applicationMode === 'tauri' &&
      activeView === 'files' &&
      activeRepository.remoteState === 'online' &&
      !selectedWorkspaceChange
  )
  const selectedWorkspaceFileLock = selectedWorkspaceChange
    ? fileLocks.find((lock) => lock.path === selectedWorkspaceFile?.path)
    : workspaceLock.lock

  return (
    <AppShell
      sidebarWidth={activeSnapshot ? sidebarWidth : 0}
      repository={activeRepository}
      repositoryOpen={Boolean(activeSnapshot)}
      repositoryIcon={activeRepositoryPresentation.displayIcon}
      theme={resolvedTheme}
      operationCount={activeOperationCount}
      repositoryTabs={repositoryTabs}
      activeRepositoryId={activeRepositoryId}
      branches={activeSnapshot?.branches ?? []}
      tags={activeSnapshot?.tags ?? []}
      selectedBranchId={selectedBranchId}
      selectedTagId={selectedTagId}
      contextMenuOpen={Boolean(versionMenu || tagMenu)}
      busy={Boolean(busyAction)}
      runtimeInfo={runtimeInfo}
      operationLabel={activeOperationRecord ? t(activeOperationRecord.labelKey as never) : null}
      operationProgress={activeProgressRecord}
      demoMode={applicationMode === 'browser-demo'}
      toast={toast}
      onToolbarAction={(action) => void handleToolbarAction(action)}
      onToggleTheme={toggleTheme}
      onOpenCommands={() => setCommandPaletteOpen(true)}
      onSelectRepository={(repositoryId) => {
        const snapshot = snapshots.find((item) => repositorySessionKey(item) === repositoryId)
        if (snapshot) activateSnapshot(snapshot)
      }}
      onCloseRepository={(repositoryId) => {
        const next = removeRepositorySnapshot(repositoryId)
        if (next) activateSnapshot(next)
      }}
      onCloseOtherRepositories={(repositoryId) => {
        const retained = sessionSnapshots.find((snapshot) => repositorySessionKey(snapshot) === repositoryId)
        if (!retained) return
        replaceRepositorySession([retained], [])
        activateSnapshot(retained)
      }}
      onCloseAllRepositories={() => replaceRepositorySession([], [])}
      onReorderRepositories={reorderRepositoryTabs}
      onRenameRepositoryTab={(repositoryPath, name) => updateRepositoryTabCustomization(repositoryPath, { name })}
      onRestoreRepositoryTabName={(repositoryPath) => updateRepositoryTabCustomization(repositoryPath, { name: null })}
      onRepositoryTabColorChange={(repositoryPath, color) =>
        updateRepositoryTabCustomization(repositoryPath, { color })
      }
      onRepositoryIconChange={(repositoryPath, icon) => updateRepositoryTabCustomization(repositoryPath, { icon })}
      onAddRepository={() => void openRepository()}
      onBranchSelect={locateSidebarBranchRevision}
      onBranchCheckout={(branch) => void switchBranchFromMenu(branch)}
      onBranchContextMenu={openBranchContextMenu}
      onCreateBranch={openCurrentBranchCreateDialog}
      onTagSelect={selectTag}
      onTagLocateRevision={locateTagRevision}
      onTagContextMenu={openTagContextMenu}
      onCreateTag={openCurrentTagCreateDialog}
      onCloseToast={closeToast}
      overlays={appOverlays}
    >
      <AppWorkspace
        workspaceRef={attachWorkspaceNode}
        repositoryOpen={Boolean(activeSnapshot)}
        sidebarWidth={sidebarWidth}
        primaryWidth={primaryWidth}
        inspectorVisible={workspaceInspectorVisible}
      >
        {!activeSnapshot ? (
          <RepositoryWelcome
            busyLabel={busyAction ? t(busyAction as never) : null}
            onOpen={() => void openRepository()}
            onOpenServer={() => void refreshServerRepositories()}
          />
        ) : (
          <>
            {/* 显隐和工作区切换都保留同一棵树；换仓库时用真实会话键清除上个仓库的筛选。 */}
            <Sidebar
              key={activeRepositoryId}
              visible={preferences.branchSidebarVisible}
              repository={activeRepository}
              branches={activeSnapshot.branches}
              tags={activeSnapshot.tags}
              selectedBranchId={selectedBranchId}
              selectedTagId={selectedTagId}
              onBranchSelect={locateSidebarBranchRevision}
              onBranchCheckout={switchBranchFromMenu}
              onBranchContextMenu={openBranchContextMenu}
              onTagSelect={selectTag}
              onTagLocateRevision={locateTagRevision}
              onTagContextMenu={openTagContextMenu}
              onOverview={setActiveView}
              onCreateBranch={openCurrentBranchCreateDialog}
              onCreateTag={openCurrentTagCreateDialog}
            />
            {sidebarWidth > 0 && (
              <PaneResizer
                label={t('resizeTheSidebar')}
                value={sidebarWidth}
                direction="right"
                container={workspaceNode}
                onChange={resizeSidebar}
                onReset={resetLayout}
              />
            )}
            <div className="workspace__primary">
              <WorkspaceTabs
                activeView={activeView}
                changeCount={activeSnapshot.changes.length}
                onViewChange={setActiveView}
              />

              <div className="workspace__primary-body">
                {activeView === 'history' && (
                  <HistoryPanelContainer
                    key={activeRepositoryId}
                    applicationMode={applicationMode}
                    snapshot={activeSnapshot}
                    selectedId={selectedRevisionId}
                    revealRequest={revisionRevealRequest}
                    onRevealConsumed={consumeRevealRequest}
                    onSelectedIdChange={setSelectedRevisionId}
                    requests={requests}
                    onHistoryChange={applyHistory}
                    isActiveRepository={isActiveRepository}
                    onCheckout={(revision) => void checkoutRevisionFromList(revision)}
                    onContextMenu={openRevisionContextMenu}
                    onTagSelect={selectTag}
                    onTagContextMenu={openTagContextMenu}
                    notify={notify}
                  />
                )}

                {activeView === 'changes' && (
                  <LocalChanges
                    key={activeRepositoryId}
                    repositoryPath={activeRepository.path}
                    repositoryIdentity={activeRepository.identity}
                    branches={activeSnapshot.branches}
                    currentBranch={activeRepository.branch}
                    files={activeSnapshot.changes}
                    fileLocks={fileLocks}
                    fileLockState={fileLockState}
                    lockAvailable={applicationMode === 'tauri'}
                    conflictSession={activeSnapshot.conflictSession}
                    conflictDetected={hasConflict(activeSnapshot)}
                    selectedIds={selectedChangeIds}
                    busy={Boolean(busyAction)}
                    refreshing={refreshingRepositoryPaths.has(activeRepositoryPath)}
                    refreshAvailable={applicationMode === 'tauri' && Boolean(activeRepositoryPath)}
                    onRefresh={() => void refreshActiveRepositorySnapshot()}
                    onSelectionChange={selectChangeFiles}
                    onStageFiles={(files, staged) => void stageChangeFiles(files, staged)}
                    onStageAll={(staged) => void stageAll(staged)}
                    pushAvailable={applicationMode === 'tauri' && Boolean(activeRepository.remoteUrl)}
                    commitMessageDraft={commitMessageDraft}
                    onCommitMessageDraftChange={setCommitMessageDraft}
                    onCreateRevision={(message, push) => void createRevision(message, push)}
                    onOpenFile={(file) => void openChangeFile(file)}
                    externalDiffTools={availableExternalDiffTools}
                    externalMergeTools={
                      activeSnapshot.conflictSession?.incomingRevision ? availableExternalMergeTools : []
                    }
                    onExternalDiff={(file, tool) => void openWorkspaceChangeExternally(file, tool)}
                    onExternalMerge={(file, tool) => void openConflictExternally(file, tool)}
                    onRevealFile={(file) => void revealCurrentFile(file)}
                    onFileHistory={(file, mode) => void openFileHistory(file, mode)}
                    onDiscardFiles={(files) => void discardChangeFiles(files)}
                    onIgnoreFiles={(files, byExtension, instanceOnly) =>
                      void ignoreChangeFiles(files, byExtension, instanceOnly)
                    }
                    onSetFilesUnmergeable={(files, decision) => void setChangeFilesUnmergeable(files, decision)}
                    onSavePatch={(files) => void saveChangesPatch(files)}
                    onAcquireFileLocks={(files) => void acquireActiveFileLocks(files.map(changeFilePath))}
                    onReleaseFileLocks={(files) => void releaseActiveFileLocks(files.map(changeFilePath))}
                    onOpenLockManager={() => void openRepositoryTools('locks')}
                    onConflictAction={(action, files) => void resolveConflictFiles(action, files)}
                    onAbortConflict={() => void abortConflict()}
                    onNotify={notify}
                  />
                )}

                {activeView === 'branches' && (
                  <BranchOverview
                    branches={activeSnapshot.branches}
                    demoMode={applicationMode === 'browser-demo'}
                    selectedBranchId={selectedBranchId}
                    onSelect={selectBranch}
                    onCheckout={switchBranchFromMenu}
                    onContextMenu={openBranchContextMenu}
                    onCreate={openCurrentBranchCreateDialog}
                  />
                )}
                {activeView === 'tags' && (
                  <TagOverview
                    tags={activeSnapshot.tags}
                    selectedTagId={selectedTagId}
                    onSelect={selectTag}
                    onLocateRevision={locateTagRevision}
                    onContextMenu={openTagContextMenu}
                    onCreate={openCurrentTagCreateDialog}
                  />
                )}
                {activeView === 'files' && (
                  <WorkspaceFilesPanel
                    key={activeRepositoryId}
                    applicationMode={applicationMode}
                    snapshotVersion={activeSnapshot.loadedAt}
                    onRefresh={refreshActiveRepositorySnapshot}
                    refreshing={refreshingRepositoryPaths.has(activeRepositoryPath)}
                    busy={Boolean(busyAction)}
                    conflictActive={hasConflict(activeSnapshot)}
                    selectedLock={selectedWorkspaceFileLock}
                    selectedLockState={selectedWorkspaceChange ? fileLockState : workspaceLock.state}
                    repositoryPath={activeRepository.path}
                    headRevision={activeRepository.revision}
                    changes={activeSnapshot.changes}
                    fileLocks={fileLocks}
                    lockAvailable={applicationMode === 'tauri'}
                    demoFiles={applicationMode === 'browser-demo' ? demoInspectorFiles : undefined}
                    selectedFilePath={selectedWorkspaceFile?.path ?? null}
                    onTrackedFilesChange={handleWorkspaceTrackedFilesChange}
                    onSelectFile={(entry) =>
                      setSelectedWorkspaceFileState(entry ? { repositoryId: activeRepositoryId, entry } : null)
                    }
                    onOpenFile={(path) => void openChangeFile(toWorkspaceFileReference(path))}
                    onRevealFile={(path) => void revealCurrentFile(toWorkspaceFileReference(path))}
                    onFileHistory={(path) => void openFileHistory(toWorkspaceFileReference(path), 'history')}
                    onStageFile={(file, staged) => void stageChangeFiles([file], staged)}
                    onDiscardFile={(file) => void discardChangeFiles([file])}
                    onIgnorePath={(path, byExtension) =>
                      void ignoreChangeFiles([toWorkspaceFileReference(path)], byExtension)
                    }
                    onAcquireLock={(path) => void acquireActiveFileLocks([path])}
                    onReleaseLock={(path) => void releaseActiveFileLocks([path])}
                    onNotify={notify}
                  />
                )}
              </div>
            </div>

            {workspaceInspectorVisible && (
              <>
                <PaneResizer
                  label={t('resizeTheInspector')}
                  value={primaryWidth}
                  direction="right"
                  container={workspaceNode}
                  onChange={resizePrimary}
                  onReset={resetLayout}
                />

                {activeView === 'changes' ? (
                  <WorkingTreeDiffContainer
                    key={activeRepositoryId}
                    applicationMode={applicationMode}
                    repositoryPath={activeRepository.path}
                    currentRevisionId={currentRevisionId}
                    file={selectedChange}
                    fileLock={selectedFileLock ?? undefined}
                    selectionLabel={selectedChangeFolder}
                    selectedCount={selectedChangeIds.length}
                    onConflictResolved={(file, content) => void resolveInlineConflict(file, content)}
                  />
                ) : activeView === 'files' ? (
                  <WorkspaceFilePreview
                    key={activeRepositoryId}
                    applicationMode={applicationMode}
                    repositoryPath={activeRepository.path}
                    file={selectedWorkspaceFile}
                    change={selectedWorkspaceChange}
                    trackingState={selectedWorkspaceTrackingState}
                    fileLock={selectedWorkspaceFileLock}
                    onOpenFile={(path) => void openChangeFile(toWorkspaceFileReference(path))}
                    onRevealFile={(path) => void revealCurrentFile(toWorkspaceFileReference(path))}
                    onFileHistory={(path) => void openFileHistory(toWorkspaceFileReference(path), 'history')}
                    onViewInChanges={(file) => revealLocalChange(file.id)}
                  />
                ) : (
                  <Inspector
                    key={activeRepositoryId}
                    revision={inspectorRevision}
                    files={visibleInspectorFiles}
                    treeFiles={visibleRevisionFiles}
                    treeReady={revisionTreeReady}
                    treeLoading={revisionFilesLoading}
                    treeError={revisionFilesError}
                    diffs={revisionDiffs}
                    changeListLoading={revisionChangesLoading}
                    changeListError={revisionChangesError}
                    changeListReady={
                      applicationMode === 'browser-demo' || revisionChangesRevisionId === inspectorRevision?.id
                    }
                    revisionDiffSource={revisionDiffSource}
                    onRevisionDiffSourceChange={selectRevisionDiffSource}
                    diffLoading={revisionDiffLoading}
                    diffError={revisionDiffError}
                    diffNotice={revisionDiffNotice}
                    repositoryPath={activeRepository.path}
                    activeTab={inspectorTab}
                    onTabChange={setInspectorTab}
                    onLoadBinaryPreview={applicationMode === 'tauri' ? loadActiveRepositoryBinaryPreview : undefined}
                    onLoadRevisionText={applicationMode === 'tauri' ? loadActiveRepositoryRevisionText : undefined}
                    onPrimaryChangeFile={selectRevisionPrimaryChange}
                    onNotify={notify}
                    onRevealFile={(file) => void revealCurrentFile(file)}
                    onFileHistory={(file) => void openFileHistory(file, 'history', inspectorRevision?.id)}
                    onResetFile={(files, targetRevision, targetLabel) =>
                      void resetRevisionFile(files, targetRevision, targetLabel)
                    }
                    externalDiffTools={availableExternalDiffTools}
                    onExternalDiff={(file, tool) => void openRevisionChangeExternally(file, tool)}
                  />
                )}
              </>
            )}
          </>
        )}
      </AppWorkspace>
    </AppShell>
  )
}

export default App
