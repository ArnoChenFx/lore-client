import { FileStack, FolderTree, GitBranch, History, Tags } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { NavigationView } from '../../types'

interface WorkspaceTabsProps {
  activeView: NavigationView
  changeCount: number
  onViewChange: (view: NavigationView) => void
}

/**
 * 左侧工作区顶部的核心视图切换条（Changes / History / Files）。
 *
 * 与 GitHub Desktop 对齐：标签栏位于左栏顶部，右侧 Diff/Inspector/预览面板
 * 直接紧贴主工具栏，获得完整垂直高度。
 */
export function WorkspaceTabs({ activeView, changeCount, onViewChange }: WorkspaceTabsProps) {
  const { t } = useTranslation()

  // 总览由分支菜单、下拉或侧栏打开；离开后恢复三项常用导航，避免常驻挤占空间。
  const views = [
    { id: 'files', label: t('browseTab'), icon: FolderTree },
    { id: 'history', label: t('historyTab'), icon: History },
    { id: 'changes', label: t('changes'), icon: FileStack },
    ...(activeView === 'branches'
      ? [{ id: activeView, label: t('branchOverview'), icon: GitBranch }]
      : activeView === 'tags'
        ? [{ id: activeView, label: t('tagList'), icon: Tags }]
        : [])
  ] as const
  return (
    <nav
      className="workspace-tabs"
      role="tablist"
      aria-label={t('workspaceViews')}
      onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const index = views.findIndex((view) => view.id === activeView)
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? views.length - 1
              : (index + (event.key === 'ArrowLeft' ? -1 : 1) + views.length) % views.length
        event.currentTarget.querySelectorAll('button')[next]?.focus()
        onViewChange(views[next].id)
      }}
    >
      {views.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          role="tab"
          data-view={id}
          tabIndex={activeView === id ? 0 : -1}
          aria-selected={activeView === id}
          title={label}
          className={`workspace-tabs__item ${activeView === id ? 'is-active' : ''}`}
          onClick={() => onViewChange(id)}
        >
          <Icon size={14} aria-hidden="true" />
          <span>{label}</span>
          {id === 'changes' && changeCount > 0 && <b>{changeCount}</b>}
        </button>
      ))}
    </nav>
  )
}
