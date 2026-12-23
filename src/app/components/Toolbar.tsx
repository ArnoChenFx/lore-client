import { ArrowDown, ArrowUp, CloudCog, Command, FolderOpen, Search, Settings2 } from 'lucide-react'
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'

import type { RepositoryTab } from '../../features/repository-session'
import type { RepositoryAccentColor } from '../../shared/lib'
import type { ContextMenuPoint } from '../../shared/ui'
import type { Branch, LoreTag, Repository, RepositoryIconId } from '../../types'
import { BranchDropdown } from './BranchDropdown'
import { RepositoryDropdown } from './RepositoryDropdown'

interface ToolbarProps {
  repository: Repository
  repositoryOpen: boolean
  sidebarWidth: number
  repositoryIcon: RepositoryIconId
  repositoryTabs: RepositoryTab[]
  activeRepositoryId: string
  branches: Branch[]
  tags: LoreTag[]
  selectedBranchId: string
  selectedTagId: string
  contextMenuOpen: boolean
  busy: boolean
  onAction: (action: string) => void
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
}

export function Toolbar({
  repository,
  repositoryOpen,
  sidebarWidth,
  repositoryIcon,
  repositoryTabs,
  activeRepositoryId,
  branches,
  tags,
  selectedBranchId,
  selectedTagId,
  contextMenuOpen,
  busy,
  onAction,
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
  onCreateTag
}: ToolbarProps) {
  const { t } = useTranslation()

  return (
    <section className="toolbar" aria-label={t('repositoryToolbar')}>
      {/* 固定树负责所有分支和标签操作；仓库选择器的右边线对齐侧栏分割线。 */}
      <div
        className="toolbar__segments"
        style={sidebarWidth ? ({ '--repository-picker-width': sidebarWidth + 3 + 'px' } as CSSProperties) : undefined}
      >
        <RepositoryDropdown
          repository={repository}
          repositoryOpen={repositoryOpen}
          repositoryIcon={repositoryIcon}
          tabs={repositoryTabs}
          activeId={activeRepositoryId}
          onSelect={onSelectRepository}
          onClose={onCloseRepository}
          onCloseOthers={onCloseOtherRepositories}
          onCloseAll={onCloseAllRepositories}
          onReorder={onReorderRepositories}
          onRename={onRenameRepositoryTab}
          onRestoreName={onRestoreRepositoryTabName}
          onColorChange={onRepositoryTabColorChange}
          onIconChange={onRepositoryIconChange}
          onAddLocal={onAddRepository}
          onOpenServer={() => onAction('server')}
        />

        {sidebarWidth === 0 && (
          <BranchDropdown
            key={activeRepositoryId}
            onOverview={onAction}
            repository={repository}
            repositoryOpen={repositoryOpen}
            branches={branches}
            tags={tags}
            selectedBranchId={selectedBranchId}
            selectedTagId={selectedTagId}
            contextMenuOpen={contextMenuOpen}
            onBranchSelect={onBranchSelect}
            onBranchCheckout={onBranchCheckout}
            onBranchContextMenu={onBranchContextMenu}
            onCreateBranch={onCreateBranch}
            onTagSelect={onTagSelect}
            onTagLocateRevision={onTagLocateRevision}
            onTagContextMenu={onTagContextMenu}
            onCreateTag={onCreateTag}
          />
        )}

        <div className="toolbar__sync-segment" role="group" aria-label={t('repository')}>
          <button
            type="button"
            className={`toolbar-segment-action${repositoryOpen && repository.behind > 0 ? ' is-accent' : ''}`}
            disabled={!repositoryOpen || busy}
            onClick={() => onAction('sync')}
            title={t('syncCurrentRepository')}
          >
            <ArrowDown size={15} strokeWidth={1.8} />
            <span className="toolbar-segment-action__label">{t('sync')}</span>
            {repositoryOpen && repository.behind > 0 && (
              <span className="toolbar-segment-action__badge">{repository.behind}</span>
            )}
          </button>
          <button
            type="button"
            className={`toolbar-segment-action${repositoryOpen && repository.ahead > 0 ? ' is-accent' : ''}`}
            disabled={!repositoryOpen || busy}
            onClick={() => onAction('push')}
            title={t('pushCurrentBranch')}
          >
            <ArrowUp size={15} strokeWidth={1.8} />
            <span className="toolbar-segment-action__label">{t('push')}</span>
            {repositoryOpen && repository.ahead > 0 && (
              <span className="toolbar-segment-action__badge">{repository.ahead}</span>
            )}
          </button>
        </div>
      </div>

      <div className="toolbar__group toolbar__group--end">
        <button
          type="button"
          className="toolbar-action toolbar-action--icon"
          onClick={() => onAction('open-workspace')}
          aria-label={t('openProjectDirectory')}
          title={t('openProjectDirectory')}
        >
          <FolderOpen size={18} strokeWidth={1.7} />
        </button>
        <span className="toolbar__divider" />
        <button
          type="button"
          className="toolbar-action toolbar-action--compact"
          onClick={onOpenCommands}
          title={t('openCommandPalette')}
        >
          <Command size={17} />
          <span>{t('command')}</span>
        </button>
        <button
          type="button"
          className="toolbar-action toolbar-action--icon"
          onClick={() => onAction('search')}
          aria-label={t('globalSearch')}
          title={t('globalSearch')}
        >
          <Search size={17} />
        </button>
        <button
          type="button"
          className="toolbar-action toolbar-action--icon"
          onClick={() => onAction('server')}
          aria-label={t('serverSettings')}
          title={t('serverSettings')}
        >
          <CloudCog size={18} />
        </button>
        <button
          type="button"
          className="toolbar-action toolbar-action--icon"
          onClick={() => onAction('settings')}
          aria-label={t('clientSettings')}
          title={t('clientSettings')}
        >
          <Settings2 size={18} />
        </button>
      </div>
    </section>
  )
}
