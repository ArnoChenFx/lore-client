import { FileStack, FolderTree, History } from 'lucide-react'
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

  return (
    <nav className="workspace-tabs" role="tablist" aria-label={t('workspaceViews')}>
      <button
        type="button"
        role="tab"
        aria-selected={activeView === 'files'}
        className={`workspace-tabs__item ${activeView === 'files' ? 'is-active' : ''}`}
        onClick={() => onViewChange('files')}
      >
        <FolderTree size={14} aria-hidden="true" />
        <span>{t('browseTab')}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeView === 'history'}
        className={`workspace-tabs__item ${activeView === 'history' ? 'is-active' : ''}`}
        onClick={() => onViewChange('history')}
      >
        <History size={14} aria-hidden="true" />
        <span>{t('historyTab')}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeView === 'changes'}
        className={`workspace-tabs__item ${activeView === 'changes' ? 'is-active' : ''}`}
        onClick={() => onViewChange('changes')}
      >
        <FileStack size={14} aria-hidden="true" />
        <span>{t('changes')}</span>
        {changeCount > 0 && <b>{changeCount}</b>}
      </button>
    </nav>
  )
}
