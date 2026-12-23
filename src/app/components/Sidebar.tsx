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
  ListTree,
  PanelLeftClose,
  Plus,
  Search,
  ShieldCheck,
  Tags
} from 'lucide-react'
import { useMemo, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'

import { useClientPreferences } from '../../hooks/useClientPreferences'
import {
  buildSidebarBranchTree,
  buildSidebarTagTree,
  sortBranchesByEnglishName,
  type SidebarBranchTreeNode,
  type SidebarPathTreeLeaf,
  type SidebarPathTreeNode,
  type SidebarTagTreeNode
} from '../../shared/lib'
import { IconButton, TextInput, type ContextMenuPoint } from '../../shared/ui'
import type { Branch, LoreTag, Repository } from '../../types'

export interface VersionTreeProps {
  repository: Repository
  branches: Branch[]
  tags: LoreTag[]
  selectedBranchId: string
  selectedTagId: string
  onBranchSelect: (branch: Branch) => void
  onBranchCheckout: (branch: Branch) => void
  onBranchContextMenu: (branch: Branch, point: ContextMenuPoint) => void
  onTagSelect: (tag: LoreTag) => void
  onTagLocateRevision: (tag: LoreTag) => void
  onTagContextMenu: (tag: LoreTag, point: ContextMenuPoint) => void
  onCreateBranch: () => void
  onCreateTag: () => void
  onOverview: (view: 'branches' | 'tags') => void
}

type TreeScope = 'local' | 'remote' | 'tag'
/**
 * 使用 Lore 返回的对象语义建立互斥分组。
 *
 * 已归档条目仍然属于本地元数据，但不能混入可检出的本地分支，否则点击与右键菜单会向
 * 已经归档的指针发送无效写操作。筛选条件对三个分组保持一致。
 */
export function groupSidebarBranches(branches: Branch[], branchFilter: string) {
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

interface VersionPathTreeProps<T> {
  nodes: SidebarPathTreeNode<T>[]
  scope: TreeScope
  repositoryId: string
  depth?: number
  collapsedFolders: ReadonlySet<string>
  onFolderToggle: (folderKey: string) => void
  renderLeaf: (leaf: SidebarPathTreeLeaf<T>, depth: number) => React.ReactNode
}

function VersionPathTree<T>({
  nodes,
  scope,
  repositoryId,
  depth = 0,
  collapsedFolders,
  onFolderToggle,
  renderLeaf
}: VersionPathTreeProps<T>) {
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
            <VersionPathTree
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
  onSelect,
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
  onSelect: (branch: Branch) => void
  onCheckout: (branch: Branch) => void
  onContextMenu: (branch: Branch, point: ContextMenuPoint) => void
}) {
  const { t } = useTranslation()

  return (
    <VersionPathTree
      nodes={nodes}
      scope={scope}
      repositoryId={repositoryId}
      collapsedFolders={collapsedFolders}
      onFolderToggle={onFolderToggle}
      renderLeaf={(node, depth) => {
        const branch = node.item
        const selected = branch.id === selectedBranchId
        const shortHash = branch.latest?.slice(0, 8)
        const tooltipParts = [
          t('status.selectDoubleClickCheckout', { name: branch.name }),
          shortHash,
          branch.author
        ].filter(Boolean)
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
              aria-pressed={selected}
              onClick={(event) => {
                // 双击前的第一次单击可以定位；下拉此时必须保持挂载，第二次才有明确的检出意图。
                if (event.detail < 2) onSelect(branch)
              }}
              onDoubleClick={() => onCheckout(branch)}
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
              aria-label={t('status.locateBranchInHistory', { name: branch.name })}
              title={t('locateRevisionInHistory')}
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
  onSelect,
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
  onSelect: (tag: LoreTag) => void
  onLocate: (tag: LoreTag) => void
  onContextMenu: (tag: LoreTag, point: ContextMenuPoint) => void
}) {
  const { t } = useTranslation()
  return (
    <VersionPathTree
      nodes={nodes}
      scope="tag"
      repositoryId={repositoryId}
      collapsedFolders={collapsedFolders}
      onFolderToggle={onFolderToggle}
      renderLeaf={(node, depth) => {
        const tag = node.item
        const selected = tag.id === selectedTagId
        const shortHash = tag.revision.slice(0, 8)
        const tooltipParts = [
          t('status.selectLocateRevisionNamed', { name: tag.name }),
          tag.branch,
          shortHash,
          tag.message.trim()
        ].filter(Boolean)
        return (
          <button
            key={`tag:${tag.id}`}
            type="button"
            className={`tree-row tree-row--tag tree-row--path-node toolbar-tag-row ${selected ? 'is-selected' : ''}`}
            style={{ '--tree-indent': `${23 + depth * 14}px` } as CSSProperties}
            aria-label={tag.name}
            aria-pressed={selected}
            onClick={() => onSelect(tag)}
            onDoubleClick={() => onLocate(tag)}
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

/** 分组折叠状态和目录折叠状态分离。筛选只改变数据投影，清空筛选后恢复用户的目录结构。 */
function TreeSection({
  title,
  action,
  createLabel,
  onCreate,
  onOverview,
  children
}: {
  title: string
  action: string
  createLabel: string
  onCreate: () => void
  onOverview: () => void
  children: React.ReactNode
}) {
  const [expanded, setExpanded] = useState(true)
  return (
    <section className="sidebar-section">
      <button
        type="button"
        className="sidebar-section__title"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span>{title}</span>
      </button>
      <IconButton
        className="sidebar-section__create"
        label={createLabel}
        icon={<Plus size={14} />}
        onClick={onCreate}
      />
      <IconButton
        className="sidebar-section__overview"
        label={action}
        icon={<ListTree size={14} />}
        onClick={onOverview}
      />
      {expanded && <div className="sidebar-section__content">{children}</div>}
    </section>
  )
}

/** 弹出选择器和固定树使用相同的叶子、归档边界与选区。两种容器独立保存筛选与折叠状态。 */
export function VersionTree({
  mode,
  filter,
  onDismiss,
  repository,
  branches,
  tags,
  selectedBranchId,
  selectedTagId,
  onBranchSelect,
  onBranchCheckout,
  onBranchContextMenu,
  onTagSelect,
  onTagLocateRevision,
  onTagContextMenu,
  onCreateBranch,
  onCreateTag,
  onOverview
}: VersionTreeProps & { mode: 'sidebar' | 'branches' | 'tags'; filter: string; onDismiss?: () => void }) {
  const { t } = useTranslation()
  const pinned = mode === 'sidebar'
  const [localExpanded, setLocalExpanded] = useState(true)
  const [remoteExpanded, setRemoteExpanded] = useState(!pinned)
  const [archivedExpanded, setArchivedExpanded] = useState(false)
  const [collapsedPathFolders, setCollapsedPathFolders] = useState<Set<string>>(() => new Set())
  const query = filter.trim().toLocaleLowerCase()
  const groups = useMemo(() => groupSidebarBranches(branches, query), [branches, query])
  const { localBranches, remoteBranches, archivedBranches } = groups
  const localBranchTree = useMemo(() => buildSidebarBranchTree(localBranches), [localBranches])
  const remoteBranchTree = useMemo(() => buildSidebarBranchTree(remoteBranches), [remoteBranches])
  const tagTree = useMemo(
    () =>
      buildSidebarTagTree(
        query
          ? tags.filter((tag) =>
              [tag.name, tag.branch, tag.message, tag.revision].some((value) =>
                value.toLocaleLowerCase().includes(query)
              )
            )
          : tags
      ),
    [query, tags]
  )
  const togglePathFolder = (folderKey: string) => {
    setCollapsedPathFolders((current) => {
      const next = new Set(current)
      if (next.has(folderKey)) next.delete(folderKey)
      else next.add(folderKey)
      return next
    })
  }
  const shared = {
    repositoryId: repository.id,
    collapsedFolders: collapsedPathFolders,
    onFolderToggle: togglePathFolder
  }
  const renderGroup = (
    scope: 'local' | 'remote',
    nodes: SidebarBranchTreeNode[],
    expanded: boolean,
    toggle: () => void
  ) => (
    <>
      <button type="button" className="tree-group-label" aria-expanded={expanded} onClick={toggle}>
        {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span>{t(scope)}</span>
      </button>
      {expanded && (
        <BranchListTree
          {...shared}
          nodes={nodes}
          scope={scope}
          selectedBranchId={selectedBranchId}
          onSelect={onBranchSelect}
          onLocate={(branch) => {
            onBranchSelect(branch)
            onDismiss?.()
          }}
          onCheckout={(branch) => {
            onDismiss?.()
            onBranchCheckout(branch)
          }}
          onContextMenu={onBranchContextMenu}
        />
      )}
    </>
  )
  const branchRows = (
    <>
      {renderGroup('local', localBranchTree, localExpanded, () => setLocalExpanded((v) => !v))}
      {renderGroup('remote', remoteBranchTree, remoteExpanded, () => setRemoteExpanded((v) => !v))}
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
    </>
  )
  const tagRows = (
    <>
      <TagListTree
        {...shared}
        nodes={tagTree}
        selectedTagId={selectedTagId}
        onSelect={onTagSelect}
        onLocate={(tag) => {
          onTagLocateRevision(tag)
          onDismiss?.()
        }}
        onContextMenu={onTagContextMenu}
      />
      {!tagTree.length && (
        <div className="toolbar-dropdown__empty">
          {tags.length ? t('noMatchingTags') : t('theCurrentRepositoryHasNoTags')}
        </div>
      )}
    </>
  )
  if (!pinned) return mode === 'branches' ? branchRows : tagRows
  return (
    <>
      <TreeSection
        createLabel={t('newBranch')}
        onCreate={onCreateBranch}
        title={t('branches')}
        action={t('branchOverview')}
        onOverview={() => onOverview('branches')}
      >
        {branchRows}
      </TreeSection>
      <TreeSection
        createLabel={t('newTag')}
        onCreate={onCreateTag}
        title={t('tags')}
        action={t('tagList')}
        onOverview={() => onOverview('tags')}
      >
        {tagRows}
      </TreeSection>
    </>
  )
}

/** 隐藏时不销毁树的状态。不同仓库由上层按工作区会话键隔离，避免筛选跨仓库串用。 */
export function Sidebar({ visible, ...tree }: VersionTreeProps & { visible: boolean }) {
  const { t } = useTranslation()
  const { update } = useClientPreferences()
  const [filter, setFilter] = useState('')
  // 首次固定才建立树。之后用 hidden 保留目录折叠、滚动位置和筛选，不重复构建隐藏的初始树。
  const [mounted, setMounted] = useState(visible)
  if (!mounted && visible) setMounted(true)
  if (!mounted && !visible) return null
  return (
    <aside className="sidebar" aria-label={t('branchTagSidebar')} hidden={!visible}>
      <div className="sidebar__controls">
        <label className="sidebar__filter composite-input">
          <Search size={13} aria-hidden="true" />
          <TextInput
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={t('filterBranchesAndTags')}
            aria-label={t('filterBranchesAndTags')}
          />
        </label>
        <IconButton
          icon={<PanelLeftClose size={15} />}
          label={t('hideBranchSidebar')}
          onClick={() => update({ branchSidebarVisible: false })}
        />
      </div>
      <div className="sidebar__scroll">
        <VersionTree {...tree} mode="sidebar" filter={filter} />
      </div>
    </aside>
  )
}
