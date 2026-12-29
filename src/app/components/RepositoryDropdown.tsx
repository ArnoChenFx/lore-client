import { Check, ChevronDown, CloudCog, FolderOpen, Plus, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import { useTranslation } from 'react-i18next'

import {
  RepositoryTabContextMenu,
  type RepositoryTab,
  type RepositoryTabMenuRequest
} from '../../features/repository-session'
import { useDismissiblePopover } from '../../hooks/useDismissiblePopover'
import type { RepositoryAccentColor } from '../../shared/lib'
import { RepositoryIconGlyph, TextInput, TextButton } from '../../shared/ui'
import type { Repository, RepositoryIconId } from '../../types'

interface RepositoryDropdownProps {
  repository: Repository
  repositoryOpen: boolean
  repositoryIcon: RepositoryIconId
  tabs: RepositoryTab[]
  activeId: string
  onSelect: (repositoryId: string) => void
  onClose: (repositoryId: string) => void
  onCloseOthers: (repositoryId: string) => void
  onCloseAll: () => void
  onReorder: (source: string, target: string) => void
  onRename: (repositoryPath: string, name: string) => void
  onRestoreName: (repositoryPath: string) => void
  onColorChange: (repositoryPath: string, color: RepositoryAccentColor | null) => void
  onIconChange: (repositoryPath: string, icon: RepositoryIconId | null) => void
  onAddLocal: () => void
  onOpenServer: () => void
}

/**
 * 顶部主工具栏的当前仓库下拉选择器。
 *
 * 替代常驻标签栏与侧栏标题：多仓库列表按需展开，并保留筛选、打开/克隆入口、
 * 内联重命名、颜色/图标定制与右键批量关闭能力。
 */
export function RepositoryDropdown({
  repository,
  repositoryOpen,
  repositoryIcon,
  tabs,
  activeId,
  onSelect,
  onClose,
  onCloseOthers,
  onCloseAll,
  onReorder,
  onRename,
  onRestoreName,
  onColorChange,
  onIconChange,
  onAddLocal,
  onOpenServer
}: RepositoryDropdownProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  // 拖放只接受同一列表发起的会话，外部文本、文件和路径都不能改变仓库顺序。
  const [dragging, setDragging] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const clearDrag = () => {
    setDragging(null)
    setDropTarget(null)
  }
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const [menuRequest, setMenuRequest] = useState<RepositoryTabMenuRequest | null>(null)
  const [editingSessionKey, setEditingSessionKey] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const filterInputRef = useRef<HTMLInputElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const addMenuRef = useDismissiblePopover<HTMLDivElement>(addMenuOpen, () => setAddMenuOpen(false))

  // 右键菜单通过 Portal 挂到 body，开启期间暂停外层关闭监听，避免点击菜单项前先卸载面板。
  const rootRef = useDismissiblePopover<HTMLDivElement>(open && !menuRequest, () => {
    setOpen(false)
    setAddMenuOpen(false)
    clearDrag()
    setEditingSessionKey(null)
  })

  const activeTab = useMemo(() => tabs.find((tab) => tab.sessionKey === activeId) ?? tabs[0] ?? null, [activeId, tabs])
  const filteredTabs = useMemo(() => {
    const query = filter.trim().toLocaleLowerCase()
    if (!query) return tabs
    return tabs.filter(
      (tab) =>
        tab.displayName.toLocaleLowerCase().includes(query) || tab.repository.path.toLocaleLowerCase().includes(query)
    )
  }, [filter, tabs])

  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => filterInputRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])

  useEffect(() => {
    if (!editingSessionKey) return
    const frame = requestAnimationFrame(() => {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [editingSessionKey])

  if (editingSessionKey && !tabs.some((tab) => tab.sessionKey === editingSessionKey)) {
    setEditingSessionKey(null)
  }

  const openContextMenu = (event: ReactMouseEvent<HTMLElement>, tab: RepositoryTab) => {
    event.preventDefault()
    event.stopPropagation()
    setMenuRequest({ tab, x: event.clientX, y: event.clientY, anchor: event.currentTarget })
  }

  const beginRename = (sessionKey: string) => {
    const tab = tabs.find((candidate) => candidate.sessionKey === sessionKey)
    if (!tab) return
    setOpen(true)
    setRenameDraft(tab.displayName)
    setEditingSessionKey(sessionKey)
  }

  const finishRename = () => {
    const tab = tabs.find((candidate) => candidate.sessionKey === editingSessionKey)
    const name = renameDraft.trim()
    setEditingSessionKey(null)
    if (tab && name && name !== tab.displayName) onRename(tab.repository.path, name)
  }

  const activeDisplayName = repositoryOpen ? (activeTab?.displayName ?? repository.name) : t('noRepositoryOpen')
  const activeColor = activeTab?.displayColor ?? repository.color

  return (
    <div ref={rootRef} className={`toolbar-dropdown ${open ? 'is-open' : ''}`}>
      <button
        type="button"
        className="toolbar-dropdown__trigger toolbar-dropdown__trigger--repository"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('currentRepository')}
        title={repositoryOpen ? repository.path : t('noRepositoryOpen')}
        onClick={() => {
          if (open) {
            setAddMenuOpen(false)
            setEditingSessionKey(null)
            clearDrag()
          }
          setOpen(!open)
        }}
        onContextMenu={(event) => {
          if (!repositoryOpen || !activeTab) return
          openContextMenu(event, activeTab)
        }}
        onKeyDown={(event) => {
          if (!repositoryOpen || !activeTab) return
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault()
            const anchor = event.currentTarget
            const rect = anchor.getBoundingClientRect()
            setMenuRequest({ tab: activeTab, x: rect.left + 20, y: rect.bottom, anchor })
          }
        }}
      >
        <span className="toolbar-dropdown__icon" data-repository-icon={repositoryIcon}>
          <RepositoryIconGlyph icon={repositoryIcon} size={16} />
        </span>
        <span className="toolbar-dropdown__copy">
          <small>{t('currentRepository')}</small>
          <strong>
            {repositoryOpen && (
              <i className="toolbar-dropdown__dot" style={{ '--repo-color': activeColor } as CSSProperties} />
            )}
            <span>{activeDisplayName}</span>
          </strong>
        </span>
        <ChevronDown className="toolbar-dropdown__chevron" size={14} aria-hidden="true" />
      </button>

      {open && (
        <section
          className="toolbar-dropdown__panel toolbar-dropdown__panel--repository"
          role="dialog"
          aria-label={t('openRepositories')}
        >
          <header className="toolbar-dropdown__controls">
            <label className="toolbar-dropdown__filter composite-input">
              <Search size={13} aria-hidden="true" />
              <TextInput
                ref={filterInputRef}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
                  event.preventDefault()
                  const options = rootRef.current?.querySelectorAll<HTMLButtonElement>('[role=option]')
                  if (options?.length) options[event.key === 'ArrowDown' ? 0 : options.length - 1]?.focus()
                }}
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder={t('filterRepositories')}
                aria-label={t('filterRepositories')}
              />
            </label>
            <div ref={addMenuRef} className="toolbar-dropdown__add-wrap">
              <TextButton
                className="toolbar-dropdown__add-btn"
                aria-haspopup="menu"
                aria-expanded={addMenuOpen}
                onClick={() => setAddMenuOpen((current) => !current)}
              >
                <Plus size={13} />
                <span>{t('addRepositoryMenu')}</span>
                <ChevronDown size={12} aria-hidden="true" />
              </TextButton>
              {addMenuOpen && (
                <div className="toolbar-dropdown__sub-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAddMenuOpen(false)
                      setOpen(false)
                      onAddLocal()
                    }}
                  >
                    <FolderOpen size={14} />
                    <span>{t('openLocalRepository')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAddMenuOpen(false)
                      setOpen(false)
                      onOpenServer()
                    }}
                  >
                    <CloudCog size={14} />
                    <span>{t('browseOrCloneRemoteRepositories_2')}</span>
                  </button>
                </div>
              )}
            </div>
          </header>

          <div className="toolbar-dropdown__list" role="listbox" aria-label={t('openRepositories')}>
            {filteredTabs.map((tab, index) => {
              const isActive = tab.sessionKey === activeId
              return (
                <div
                  key={tab.sessionKey}
                  className={`toolbar-repo-item ${isActive ? 'is-active' : ''}`}
                  onContextMenu={(event) => openContextMenu(event, tab)}
                  data-drop={
                    dropTarget === tab.sessionKey
                      ? filteredTabs.findIndex((item) => item.sessionKey === dragging) < index
                        ? 'after'
                        : 'before'
                      : undefined
                  }
                  onDragOver={(event) => {
                    if (!dragging || dragging === tab.sessionKey) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'move'
                    setDropTarget(tab.sessionKey)
                  }}
                  onDrop={(event) => {
                    event.preventDefault()
                    if (dragging && dragging !== tab.sessionKey) onReorder(dragging, tab.sessionKey)
                    clearDrag()
                  }}
                >
                  {editingSessionKey === tab.sessionKey ? (
                    <TextInput
                      ref={renameInputRef}
                      className="toolbar-repo-item__rename"
                      value={renameDraft}
                      maxLength={80}
                      aria-label={t('status.renameRepositoryTabInput', { name: tab.displayName })}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onBlur={finishRename}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          finishRename()
                        } else if (event.key === 'Escape') {
                          event.preventDefault()
                          setEditingSessionKey(null)
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className="toolbar-repo-item__select"
                      title={tab.repository.path}
                      draggable={filteredTabs.length > 1}
                      onDragStart={(event) => {
                        event.dataTransfer.effectAllowed = 'move'
                        event.dataTransfer.setData('application/x-lore-repository-tab', tab.sessionKey)
                        setDragging(tab.sessionKey)
                      }}
                      onDragEnd={clearDrag}
                      onKeyDown={(event) => {
                        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                          event.preventDefault()
                          const anchor = event.currentTarget
                          const rect = anchor.getBoundingClientRect()
                          setMenuRequest({ tab, x: rect.left + 20, y: rect.bottom, anchor })
                          return
                        }
                        // 同时兼容旧标签的左右方向键，纵向列表优先使用上下键。
                        const offset = ['ArrowDown', 'ArrowRight'].includes(event.key)
                          ? 1
                          : ['ArrowUp', 'ArrowLeft'].includes(event.key)
                            ? -1
                            : 0
                        if (!offset && !['Home', 'End'].includes(event.key)) return
                        event.preventDefault()
                        const next =
                          event.key === 'Home' ? 0 : event.key === 'End' ? filteredTabs.length - 1 : index + offset
                        const target = filteredTabs[next]
                        if (!target) return
                        if (event.altKey && offset) onReorder(tab.sessionKey, target.sessionKey)
                        else
                          event.currentTarget
                            .closest('[role=listbox]')
                            ?.querySelectorAll<HTMLButtonElement>('[role=option]')
                            [next]?.focus()
                      }}
                      onClick={() => {
                        onSelect(tab.sessionKey)
                        setOpen(false)
                      }}
                    >
                      <span className="toolbar-repo-item__glyph">
                        <i
                          className="toolbar-dropdown__dot"
                          style={{ '--repo-color': tab.displayColor } as CSSProperties}
                        />
                        <RepositoryIconGlyph icon={tab.displayIcon} size={14} />
                      </span>
                      <span className="toolbar-repo-item__copy">
                        <strong>{tab.displayName}</strong>
                        <small>{tab.repository.path}</small>
                      </span>
                      {(tab.repository.ahead > 0 || tab.repository.behind > 0) && (
                        <span className="toolbar-repo-item__counts">
                          {tab.repository.ahead > 0 && `↑${tab.repository.ahead}`}
                          {tab.repository.behind > 0 && ` ↓${tab.repository.behind}`}
                        </span>
                      )}
                      {isActive && <Check className="toolbar-repo-item__check" size={13} aria-hidden="true" />}
                    </button>
                  )}
                </div>
              )
            })}
            {filteredTabs.length === 0 && (
              <div className="toolbar-dropdown__empty">
                {tabs.length === 0 ? t('noOpenRepositories') : t('noMatchingRepositories')}
              </div>
            )}
          </div>
          {filteredTabs.length > 1 && <small className="toolbar-dropdown__sort-hint">{t('repositorySortHint')}</small>}
        </section>
      )}

      {menuRequest && (
        <RepositoryTabContextMenu
          request={menuRequest}
          tabCount={tabs.length}
          onClose={() => setMenuRequest(null)}
          onCloseTab={onClose}
          onCloseOthers={onCloseOthers}
          onCloseAll={() => {
            setOpen(false)
            onCloseAll()
          }}
          onRename={beginRename}
          onRestoreName={onRestoreName}
          onColorChange={onColorChange}
          onIconChange={onIconChange}
        />
      )}
    </div>
  )
}
