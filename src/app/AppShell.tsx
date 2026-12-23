import { CheckCircle2, Info, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import type { RepositoryTab } from '../features/repository-session'
import type { RepositoryAccentColor } from '../shared/lib'
import type { ContextMenuPoint } from '../shared/ui'
import type {
  Branch,
  LoreOperationStreamRecord,
  LoreRuntimeInfo,
  LoreTag,
  Repository,
  RepositoryIconId,
  ResolvedTheme,
  ToastMessage
} from '../types'
import { StatusBar } from './components/StatusBar'
import { TitleBar } from './components/TitleBar'
import { Toolbar } from './components/Toolbar'

interface AppShellProps {
  repository: Repository
  repositoryOpen: boolean
  sidebarWidth: number
  repositoryIcon: RepositoryIconId
  theme: ResolvedTheme
  operationCount: number
  repositoryTabs: RepositoryTab[]
  activeRepositoryId: string
  branches: Branch[]
  tags: LoreTag[]
  selectedBranchId: string
  selectedTagId: string
  contextMenuOpen: boolean
  busy: boolean
  runtimeInfo: LoreRuntimeInfo | null
  operationLabel: string | null
  operationProgress?: LoreOperationStreamRecord | null
  demoMode: boolean
  toast: ToastMessage | null
  onToolbarAction: (action: string) => void
  onToggleTheme: () => void
  onOpenCommands: () => void
  onSelectRepository: (repositoryId: string) => void
  onCloseRepository: (repositoryId: string) => void
  onCloseOtherRepositories: (repositoryId: string) => void
  onCloseAllRepositories: () => void
  onReorderRepositories: (source: string, target: string) => void
  onRenameRepositoryTab: (repositoryPath: string, name: string) => void
  onRestoreRepositoryTabName: (repositoryPath: string) => void
  onRepositoryTabColorChange: (repositoryPath: string, color: RepositoryAccentColor | null) => void
  onRepositoryIconChange: (repositoryPath: string, icon: RepositoryIconId | null) => void
  onAddRepository: () => void
  onBranchSelect: (branch: Branch) => void
  onBranchCheckout: (branch: Branch) => void
  onBranchContextMenu: (branch: Branch, point: ContextMenuPoint) => void
  onCreateBranch: () => void
  onTagSelect: (tag: LoreTag) => void
  onTagLocateRevision: (tag: LoreTag) => void
  onTagContextMenu: (tag: LoreTag, point: ContextMenuPoint) => void
  onCreateTag: () => void
  onCloseToast: () => void
  children: ReactNode
  overlays: ReactNode
}

/**
 * 应用稳定外壳：标题栏、主导航工具栏、工作区插槽、状态栏和全局 Overlay。
 *
 * 领域控制器不应依赖窗口框架；App 只把当前仓库和顶层动作交给外壳，再把具体工作区
 * 作为 children 注入。这样后续拆分工作区视图不会再次修改窗口级结构。
 */
export function AppShell({
  repository,
  repositoryOpen,
  sidebarWidth,
  repositoryIcon,
  theme,
  operationCount,
  repositoryTabs,
  activeRepositoryId,
  branches,
  tags,
  selectedBranchId,
  selectedTagId,
  contextMenuOpen,
  busy,
  runtimeInfo,
  operationLabel,
  operationProgress = null,
  demoMode,
  toast,
  onToolbarAction,
  onToggleTheme,
  onOpenCommands,
  onSelectRepository,
  onCloseRepository,
  onCloseOtherRepositories,
  onCloseAllRepositories,
  onReorderRepositories,
  onRenameRepositoryTab,
  onRestoreRepositoryTabName,
  onRepositoryTabColorChange,
  onRepositoryIconChange,
  onAddRepository,
  onBranchSelect,
  onBranchCheckout,
  onBranchContextMenu,
  onCreateBranch,
  onTagSelect,
  onTagLocateRevision,
  onTagContextMenu,
  onCreateTag,
  onCloseToast,
  children,
  overlays
}: AppShellProps) {
  const { t } = useTranslation()

  return (
    <div
      className="app-shell"
      onContextMenu={(event) => {
        // Lore 使用对象级自定义菜单；其余区域也必须抑制浏览器菜单，避免桌面壳露出网页语义。
        event.preventDefault()
      }}
    >
      <TitleBar
        repository={repository}
        theme={theme}
        operationCount={operationCount}
        onAction={onToolbarAction}
        onToggleTheme={onToggleTheme}
      />
      <Toolbar
        repository={repository}
        repositoryOpen={repositoryOpen}
        sidebarWidth={sidebarWidth}
        repositoryIcon={repositoryIcon}
        repositoryTabs={repositoryTabs}
        activeRepositoryId={activeRepositoryId}
        branches={branches}
        tags={tags}
        selectedBranchId={selectedBranchId}
        selectedTagId={selectedTagId}
        contextMenuOpen={contextMenuOpen}
        busy={busy}
        onAction={onToolbarAction}
        onOpenCommands={onOpenCommands}
        onSelectRepository={onSelectRepository}
        onCloseRepository={onCloseRepository}
        onCloseOtherRepositories={onCloseOtherRepositories}
        onCloseAllRepositories={onCloseAllRepositories}
        onReorderRepositories={onReorderRepositories}
        onRenameRepositoryTab={onRenameRepositoryTab}
        onRestoreRepositoryTabName={onRestoreRepositoryTabName}
        onRepositoryTabColorChange={onRepositoryTabColorChange}
        onRepositoryIconChange={onRepositoryIconChange}
        onAddRepository={onAddRepository}
        onBranchSelect={onBranchSelect}
        onBranchCheckout={onBranchCheckout}
        onBranchContextMenu={onBranchContextMenu}
        onCreateBranch={onCreateBranch}
        onTagSelect={onTagSelect}
        onTagLocateRevision={onTagLocateRevision}
        onTagContextMenu={onTagContextMenu}
        onCreateTag={onCreateTag}
      />

      {children}

      <StatusBar
        repository={repository}
        runtimeInfo={runtimeInfo}
        operationLabel={operationLabel}
        progress={operationProgress}
        demoMode={demoMode}
      />
      {overlays}

      {toast && (
        <div className={`toast is-${toast.tone}`} role="status">
          <span>{toast.tone === 'success' ? <CheckCircle2 size={17} /> : <Info size={17} />}</span>
          <div>
            <strong>{toast.title}</strong>
            {/* 长错误允许在 Toast 内换行滚动；title 同时提供不受布局限制的悬停全文。 */}
            <small title={toast.detail}>{toast.detail}</small>
          </div>
          <button type="button" aria-label={t('closeNotification')} onClick={onCloseToast}>
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  )
}
