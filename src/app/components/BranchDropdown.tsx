import { ChevronDown, GitBranch, Tags, PanelLeftOpen, ListTree, Plus, Search } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useClientPreferences } from '../../hooks/useClientPreferences'
import { useDismissiblePopover } from '../../hooks/useDismissiblePopover'
import { IconButton, TextButton, TextInput } from '../../shared/ui'
import { VersionTree, type VersionTreeProps } from './Sidebar'

interface BranchDropdownProps extends VersionTreeProps {
  repositoryOpen: boolean
  contextMenuOpen: boolean
}

export function BranchDropdown({
  repositoryOpen,
  contextMenuOpen,
  onCreateBranch,
  onCreateTag,
  ...tree
}: BranchDropdownProps) {
  const { t } = useTranslation()
  const { update } = useClientPreferences()
  const [open, setOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<'branches' | 'tags'>('branches')
  const [filters, setFilters] = useState({ branches: '', tags: '' })
  const isBranch = activeTab === 'branches'
  const filterInputRef = useRef<HTMLInputElement>(null)
  const dismiss = () => setOpen(false)
  // 右键菜单位于 Portal 内。菜单收起前不能让下拉因焦点移出而卸载。
  const rootRef = useDismissiblePopover<HTMLDivElement>(open && !contextMenuOpen, dismiss)
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => filterInputRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])
  const { repository, branches } = tree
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
          <div className="toolbar-dropdown__tabs">
            <div
              role="tablist"
              aria-label={t('branchTagSidebar')}
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                const next = event.key === 'Home' || (event.key !== 'End' && !isBranch) ? 'branches' : 'tags'
                setActiveTab(next)
                event.currentTarget.querySelectorAll('button')[next === 'branches' ? 0 : 1]?.focus()
              }}
            >
              {(['branches', 'tags'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  tabIndex={activeTab === tab ? 0 : -1}
                  aria-selected={activeTab === tab}
                  className={activeTab === tab ? 'is-active' : ''}
                  onClick={() => setActiveTab(tab)}
                >
                  {tab === 'branches' ? <GitBranch size={13} /> : <Tags size={13} />}
                  <span>{t(tab)}</span>
                  {tab === 'branches' && <b>{branches.filter((b) => !b.archived).length}</b>}
                </button>
              ))}
            </div>
            <IconButton
              className="toolbar-dropdown__pin"
              icon={<PanelLeftOpen size={15} />}
              label={t('pinBranchSidebar')}
              onClick={() => {
                update({ branchSidebarVisible: true })
                dismiss()
              }}
            />
          </div>
          <header className="toolbar-dropdown__controls">
            <label className="toolbar-dropdown__filter composite-input">
              <Search size={13} aria-hidden="true" />
              <TextInput
                ref={filterInputRef}
                value={filters[activeTab]}
                onChange={(event) => setFilters({ ...filters, [activeTab]: event.target.value })}
                placeholder={isBranch ? t('filterBranches') : t('filterTags')}
                aria-label={isBranch ? t('filterBranches') : t('filterTags')}
              />
            </label>
            <IconButton
              icon={<ListTree size={15} />}
              label={isBranch ? t('branchOverview') : t('tagList')}
              onClick={() => {
                dismiss()
                tree.onOverview(activeTab)
              }}
            />
            <TextButton
              className="toolbar-dropdown__add-btn"
              onClick={() => {
                dismiss()
                if (isBranch) onCreateBranch()
                else onCreateTag()
              }}
            >
              <Plus size={13} />
              <span>{isBranch ? t('newBranch') : t('newTag')}</span>
            </TextButton>
          </header>
          <div className="toolbar-dropdown__list toolbar-dropdown__list--tree" role="tabpanel">
            <VersionTree
              {...tree}
              onCreateBranch={onCreateBranch}
              onCreateTag={onCreateTag}
              mode={activeTab}
              filter={filters[activeTab]}
              onDismiss={dismiss}
            />
          </div>
        </section>
      )}
    </div>
  )
}
