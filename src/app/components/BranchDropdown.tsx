import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Folder,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  HardDrive,
  History,
  Plus,
  Search,
  ShieldCheck,
  Tags
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'

import { useDismissiblePopover } from '../../hooks/useDismissiblePopover'
import {
  buildSidebarBranchTree,
  buildSidebarTagTree,
  sortBranchesByEnglishName,
  type SidebarBranchTreeNode,
  type SidebarPathTreeLeaf,
  type SidebarPathTreeNode,
  type SidebarTagTreeNode
} from '../../shared/lib'
import type { ContextMenuPoint } from '../../shared/ui'
import type { Branch, LoreTag, Repository } from '../../types'

type DropdownTab = 'branches' | 'tags'
type TreeScope = 'local' | 'remote' | 'tag'

interface BranchDropdownProps {
  repository: Repository
  repositoryOpen: boolean
  branches: Branch[]
  tags: LoreTag[]
  selectedBranchId: string
  selectedTagId: string
  contextMenuOpen: boolean
  onBranchSelect: (branch: Branch) => void
  onBranchCheckout: (branch: Branch) => void
  onBranchContextMenu: (branch: Branch, point: ContextMenuPoint) => void
  onCreateBranch: () => void
  onTagSelect: (tag: LoreTag) => void
  onTagLocateRevision: (tag: LoreTag) => void
  onTagContextMenu: (tag: LoreTag, point: ContextMenuPoint) => void
  onCreateTag: () => void
}

/**
 * 使用 Lore 返回的对象语义建立互斥分组。
 *
 * 已归档条目仍然属于本地元数据，但不能混入可检出的本地分支，否则点击与右键菜单会向
 * 已经归档的指针发送无效写操作。筛选条件对三个分组保持一致。
 */
export function groupDropdownBranches(branches: Branch[], branchFilter: string) {
  const normalizedFilter = branchFilter.trim().toLocaleLowerCase()
  const visibleBranches = normalizedFilter
    ? branches.filter((branch) => branch.name.toLocaleLowerCase().includes(normalizedFilter))
    : branches

  return {
    localBranches: sortBranchesByEnglishName(visibleBranches.filter((branch) => !branch.remote && !branch.archived)),
    remoteBranches: sortBranchesByEnglishName(visibleBranches.filter((branch) => branch.remote && !branch.archived)),
    archivedBranches: sortBranchesByEnglishName(visibleBranches.filter((branch) => branch.archived))
  }
}

interface DropdownPathTreeProps<T> {
  nodes: SidebarPathTreeNode<T>[]
  scope: TreeScope
  repositoryId: string
  depth?: number
  collapsedFolders: ReadonlySet<string>
  onFolderToggle: (folderKey: string) => void
  renderLeaf: (leaf: SidebarPathTreeLeaf<T>, depth: number) => React.ReactNode
}

function DropdownPathTree<T>({
  nodes,
  scope,
  repositoryId,
  depth = 0,
  collapsedFolders,
  onFolderToggle,
  renderLeaf
}: DropdownPathTreeProps<T>) {
  return nodes.map((node) => {
    if (node.kind === 'folder') {
      const folderKey = `${repositoryId}:${scope}:${node.path}`
      const expanded = !collapsedFolders.has(folderKey)
      return (
        <div key={`folder:${node.path}`} className={`sidebar-path-folder sidebar-path-folder--${scope}`}>
          <button
            type="button"
            className="tree-row tree-row--folder"
            style={{ '--tree-indent': `${9 + depth * 14}px` } as CSSProperties}
            aria-label={node.path}
            aria-expanded={expanded}
            onClick={() => onFolderToggle(folderKey)}
            title={node.path}
          >
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {expanded ? <FolderOpen size={13} /> : <Folder size={13} />}
            <span>{node.name}</span>
          </button>
          {expanded && (
            <DropdownPathTree
              nodes={node.children}
              scope={scope}
              repositoryId={repositoryId}
              depth={depth + 1}
              collapsedFolders={collapsedFolders}
              onFolderToggle={onFolderToggle}
              renderLeaf={renderLeaf}
            />
          )}
        </div>
      )
    }

    return renderLeaf(node, depth)
  })
}

function BranchSyncBadge({ branch }: { branch: Branch }) {
  const { t } = useTranslation()
  if (branch.remote) return null

  switch (branch.syncState) {
    case 'synced':
      return (
        <span className="toolbar-branch-row__sync is-synced" title={t('synced')}>
          <ShieldCheck size={11} />
        </span>
      )
    case 'ahead':
      return (
        <span className="toolbar-branch-row__sync is-ahead" title={t('status.aheadBy', { value: branch.ahead ?? 1 })}>
          <ArrowUp size={10} />
          {branch.ahead ?? 1}
        </span>
      )
    case 'behind':
      return (
        <span
          className="toolbar-branch-row__sync is-behind"
          title={t('status.behindBy', { value: branch.behind ?? 1 })}
        >
          <ArrowDown size={10} />
          {branch.behind ?? 1}
        </span>
      )
    case 'diverged':
      return (
        <span
          className="toolbar-branch-row__sync is-diverged"
          title={t('status.branchDivergedBy', { ahead: branch.ahead ?? 1, behind: branch.behind ?? 1 })}
        >
          <GitCompareArrows size={10} />
          {branch.ahead ?? 1}/{branch.behind ?? 1}
        </span>
      )
    case 'local-only':
      return (
        <span className="toolbar-branch-row__sync is-neutral" title={t('localOnlyBranch')}>
          <HardDrive size={11} />
        </span>
      )
    default:
      return branch.ahead ? (
        <span className="toolbar-branch-row__sync is-ahead">
          <ArrowUp size={10} />
          {branch.ahead}
        </span>
      ) : null
  }
}

function BranchListTree({
  nodes,
  scope,
  repositoryId,
  selectedBranchId,
  collapsedFolders,
  onFolderToggle,
  onLocate,
  onCheckout,
  onContextMenu
}: {
  nodes: SidebarBranchTreeNode[]
  scope: 'local' | 'remote'
  repositoryId: string
  selectedBranchId: string
  collapsedFolders: ReadonlySet<string>
  onFolderToggle: (folderKey: string) => void
  onLocate: (branch: Branch) => void
  onCheckout: (branch: Branch) => void
  onContextMenu: (branch: Branch, point: ContextMenuPoint) => void
}) {
  const { t } = useTranslation()

  return (
    <DropdownPathTree
      nodes={nodes}
      scope={scope}
      repositoryId={repositoryId}
      collapsedFolders={collapsedFolders}
      onFolderToggle={onFolderToggle}
      renderLeaf={(node, depth) => {
        const branch = node.item
        const selected = branch.id === selectedBranchId
        const shortHash = branch.latest?.slice(0, 8)
        const tooltipParts = [branch.name, shortHash, branch.author].filter(Boolean)
        const rowClasses = [
          'tree-row',
          `tree-row--${scope}`,
          'tree-row--path-node',
          'tree-row--branch-node',
          branch.current ? 'is-current' : '',
          selected ? 'is-selected' : ''
        ]
          .filter(Boolean)
          .join(' ')

        return (
          <div key={`branch:${branch.id}`} className="toolbar-branch-row">
            <button
              type="button"
              className={rowClasses}
              style={{ '--tree-indent': `${23 + depth * 14}px` } as CSSProperties}
              aria-label={branch.name}
              aria-current={branch.current ? 'true' : undefined}
              onClick={() => (branch.current ? onLocate(branch) : onCheckout(branch))}
              onContextMenu={(event) => {
                event.preventDefault()
                onContextMenu(branch, {
                  x: event.clientX,
                  y: event.clientY,
                  anchor: event.currentTarget
                })
              }}
              title={tooltipParts.join(' · ')}
            >
              <GitBranch size={13} />
              <span className="toolbar-branch-row__name">{node.name}</span>
              {branch.current && <CircleDot size={11} />}
              <BranchSyncBadge branch={branch} />
              {shortHash && <code className="toolbar-branch-row__hash">{shortHash}</code>}
            </button>
            <button
              type="button"
              className="toolbar-branch-row__locate"
              aria-label={`${t('locateInHistory')}: ${branch.name}`}
              title={t('locateInHistory')}
              onClick={(event) => {
                event.stopPropagation()
                onLocate(branch)
              }}
            >
              <History size={12} />
            </button>
          </div>
        )
      }}
    />
  )
}

function TagListTree({
  nodes,
  repositoryId,
  selectedTagId,
  collapsedFolders,
  onFolderToggle,
  onLocate,
  onContextMenu
}: {
  nodes: SidebarTagTreeNode[]
  repositoryId: string
  selectedTagId: string
  collapsedFolders: ReadonlySet<string>
  onFolderToggle: (folderKey: string) => void
  onLocate: (tag: LoreTag) => void
  onContextMenu: (tag: LoreTag, point: ContextMenuPoint) => void
}) {
  return (
    <DropdownPathTree
      nodes={nodes}
      scope="tag"
      repositoryId={repositoryId}
      collapsedFolders={collapsedFolders}
      onFolderToggle={onFolderToggle}
      renderLeaf={(node, depth) => {
        const tag = node.item
        const selected = tag.id === selectedTagId
        const shortHash = tag.revision.slice(0, 8)
        const tooltipParts = [tag.name, tag.branch, shortHash, tag.message.trim()].filter(Boolean)
        return (
          <button
            key={`tag:${tag.id}`}
            type="button"
            className={`tree-row tree-row--tag tree-row--path-node toolbar-tag-row ${selected ? 'is-selected' : ''}`}
            style={{ '--tree-indent': `${23 + depth * 14}px` } as CSSProperties}
            aria-label={tag.name}
            aria-pressed={selected}
            onClick={() => onLocate(tag)}
            onContextMenu={(event) => {
              event.preventDefault()
              onContextMenu(tag, {
                x: event.clientX,
                y: event.clientY,
                anchor: event.currentTarget
              })
            }}
            title={tooltipParts.join(' · ')}
          >
            <Tags size={13} />
            <span className="toolbar-branch-row__name">{node.name}</span>
            <code className="toolbar-branch-row__hash">{shortHash}</code>
          </button>
        )
      }}
    />
  )
}

/**
 * 顶部主工具栏的当前分支与标签下拉选择器。
 *
 * 承接本地/远程/归档分支树和标签树，展示短哈希与同步状态，点击分支直接切换，
 * 右键继续复用完整的 VersionContextMenu / TagContextMenu 操作集合。
 */
export function BranchDropdown({
  repository,
  repositoryOpen,
  branches,
  tags,
  selectedBranchId,
  selectedTagId,
  contextMenuOpen,
  onBranchSelect,
  onBranchCheckout,
  onBranchContextMenu,
  onCreateBranch,
  onTagSelect,
  onTagLocateRevision,
  onTagContextMenu,
  onCreateTag
}: BranchDropdownProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<DropdownTab>('branches')
  const [branchFilter, setBranchFilter] = useState('')
  const [tagFilter, setTagFilter] = useState('')
  const [localExpanded, setLocalExpanded] = useState(true)
  const [remoteExpanded, setRemoteExpanded] = useState(true)
  const [archivedExpanded, setArchivedExpanded] = useState(false)
  const [collapsedPathFolders, setCollapsedPathFolders] = useState<Set<string>>(() => new Set())
  const filterInputRef = useRef<HTMLInputElement>(null)

  // 右键菜单挂在 Portal 上，开启时暂停下拉外部点击关闭，避免触发菜单项前先收起浮层。
  const rootRef = useDismissiblePopover<HTMLDivElement>(open && !contextMenuOpen, () => setOpen(false))

  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => filterInputRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [activeTab, open])

  const { localBranches, remoteBranches, archivedBranches } = useMemo(
    () => groupDropdownBranches(branches, branchFilter),
    [branches, branchFilter]
  )
  const localBranchTree = useMemo(() => buildSidebarBranchTree(localBranches), [localBranches])
  const remoteBranchTree = useMemo(() => buildSidebarBranchTree(remoteBranches), [remoteBranches])
  const filteredTags = useMemo(() => {
    const query = tagFilter.trim().toLocaleLowerCase()
    if (!query) return tags
    return tags.filter(
      (tag) =>
        tag.name.toLocaleLowerCase().includes(query) ||
        tag.branch.toLocaleLowerCase().includes(query) ||
        tag.message.toLocaleLowerCase().includes(query)
    )
  }, [tagFilter, tags])
  const tagTree = useMemo(() => buildSidebarTagTree(filteredTags), [filteredTags])

  const togglePathFolder = (folderKey: string) => {
    setCollapsedPathFolders((current) => {
      const next = new Set(current)
      if (next.has(folderKey)) next.delete(folderKey)
      else next.add(folderKey)
      return next
    })
  }

  return (
    <div ref={rootRef} className={`toolbar-dropdown ${open ? 'is-open' : ''}`}>
      <button
        type="button"
        className="toolbar-dropdown__trigger toolbar-dropdown__trigger--branch"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('currentBranch')}
        disabled={!repositoryOpen}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="toolbar-dropdown__icon">
          <GitBranch size={16} />
        </span>
        <span className="toolbar-dropdown__copy">
          <small>{t('currentBranch')}</small>
          <strong>
            <span>{repositoryOpen ? repository.branch : '—'}</span>
            {repositoryOpen && (repository.ahead > 0 || repository.behind > 0) && (
              <span className="toolbar-dropdown__delta">
                {repository.ahead > 0 && `↑${repository.ahead}`}
                {repository.behind > 0 && ` ↓${repository.behind}`}
              </span>
            )}
          </strong>
        </span>
        <ChevronDown className="toolbar-dropdown__chevron" size={14} aria-hidden="true" />
      </button>

      {open && repositoryOpen && (
        <section
          className="toolbar-dropdown__panel toolbar-dropdown__panel--branch"
          role="dialog"
          aria-label={t('branches')}
        >
          <div className="toolbar-dropdown__tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'branches'}
              className={activeTab === 'branches' ? 'is-active' : ''}
              onClick={() => setActiveTab('branches')}
            >
              <GitBranch size={13} />
              <span>{t('branches')}</span>
              <b>{branches.filter((branch) => !branch.archived).length}</b>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'tags'}
              className={activeTab === 'tags' ? 'is-active' : ''}
              onClick={() => setActiveTab('tags')}
            >
              <Tags size={13} />
              <span>{t('tags')}</span>
              <b>{tags.length}</b>
            </button>
          </div>

          {activeTab === 'branches' ? (
            <>
              <header className="toolbar-dropdown__controls">
                <label className="toolbar-dropdown__filter composite-input">
                  <Search size={13} aria-hidden="true" />
                  <input
                    ref={filterInputRef}
                    value={branchFilter}
                    onChange={(event) => setBranchFilter(event.target.value)}
                    placeholder={t('filterBranches')}
                    aria-label={t('filterBranches')}
                  />
                </label>
                <button
                  type="button"
                  className="toolbar-dropdown__add-btn"
                  onClick={() => {
                    setOpen(false)
                    onCreateBranch()
                  }}
                >
                  <Plus size={13} />
                  <span>{t('newBranch')}</span>
                </button>
              </header>

              <div className="toolbar-dropdown__list toolbar-dropdown__list--tree">
                <button
                  type="button"
                  className="tree-group-label"
                  aria-expanded={localExpanded}
                  onClick={() => setLocalExpanded((value) => !value)}
                >
                  {localExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>{t('local')}</span>
                </button>
                {localExpanded && (
                  <BranchListTree
                    nodes={localBranchTree}
                    scope="local"
                    repositoryId={repository.id}
                    selectedBranchId={selectedBranchId}
                    collapsedFolders={collapsedPathFolders}
                    onFolderToggle={togglePathFolder}
                    onLocate={(branch) => {
                      onBranchSelect(branch)
                      setOpen(false)
                    }}
                    onCheckout={(branch) => {
                      onBranchCheckout(branch)
                      setOpen(false)
                    }}
                    onContextMenu={onBranchContextMenu}
                  />
                )}

                <button
                  type="button"
                  className="tree-group-label"
                  aria-expanded={remoteExpanded}
                  onClick={() => setRemoteExpanded((value) => !value)}
                >
                  {remoteExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>{t('remote')}</span>
                </button>
                {remoteExpanded && (
                  <BranchListTree
                    nodes={remoteBranchTree}
                    scope="remote"
                    repositoryId={repository.id}
                    selectedBranchId={selectedBranchId}
                    collapsedFolders={collapsedPathFolders}
                    onFolderToggle={togglePathFolder}
                    onLocate={(branch) => {
                      onBranchSelect(branch)
                      setOpen(false)
                    }}
                    onCheckout={(branch) => {
                      onBranchCheckout(branch)
                      setOpen(false)
                    }}
                    onContextMenu={onBranchContextMenu}
                  />
                )}

                <button
                  type="button"
                  className="sidebar__collapsed-row"
                  aria-expanded={archivedExpanded}
                  onClick={() => setArchivedExpanded((value) => !value)}
                >
                  {archivedExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>{t('archivedBranches')}</span>
                </button>
                {archivedExpanded &&
                  (archivedBranches.length > 0 ? (
                    archivedBranches.map((branch) => (
                      <button
                        key={branch.id}
                        type="button"
                        className={`tree-row tree-row--archived ${branch.id === selectedBranchId ? 'is-selected' : ''}`}
                        aria-pressed={branch.id === selectedBranchId}
                        onClick={() => {
                          onBranchSelect(branch)
                          setOpen(false)
                        }}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          onBranchContextMenu(branch, {
                            x: event.clientX,
                            y: event.clientY,
                            anchor: event.currentTarget
                          })
                        }}
                        title={t('status.selectArchivedBranchNamed', { name: branch.name })}
                      >
                        <GitBranch size={13} />
                        <span className="toolbar-branch-row__name">{branch.name}</span>
                        {branch.latest && <code className="toolbar-branch-row__hash">{branch.latest.slice(0, 8)}</code>}
                      </button>
                    ))
                  ) : (
                    <div className="sidebar__empty-tree-row">{t('noArchivedBranches')}</div>
                  ))}

                {localBranches.length === 0 && remoteBranches.length === 0 && archivedBranches.length === 0 && (
                  <div className="toolbar-dropdown__empty">{t('noMatchingBranches')}</div>
                )}
              </div>
            </>
          ) : (
            <>
              <header className="toolbar-dropdown__controls">
                <label className="toolbar-dropdown__filter composite-input">
                  <Search size={13} aria-hidden="true" />
                  <input
                    ref={filterInputRef}
                    value={tagFilter}
                    onChange={(event) => setTagFilter(event.target.value)}
                    placeholder={t('filterTags')}
                    aria-label={t('filterTags')}
                  />
                </label>
                <button
                  type="button"
                  className="toolbar-dropdown__add-btn"
                  onClick={() => {
                    setOpen(false)
                    onCreateTag()
                  }}
                >
                  <Plus size={13} />
                  <span>{t('newTag')}</span>
                </button>
              </header>

              <div className="toolbar-dropdown__list toolbar-dropdown__list--tree">
                <TagListTree
                  nodes={tagTree}
                  repositoryId={repository.id}
                  selectedTagId={selectedTagId}
                  collapsedFolders={collapsedPathFolders}
                  onFolderToggle={togglePathFolder}
                  onLocate={(tag) => {
                    onTagSelect(tag)
                    onTagLocateRevision(tag)
                    setOpen(false)
                  }}
                  onContextMenu={onTagContextMenu}
                />
                {filteredTags.length === 0 && (
                  <div className="toolbar-dropdown__empty">
                    {tags.length === 0 ? t('theCurrentRepositoryHasNoTags') : t('noMatchingTags')}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      )}
    </div>
  )
}
