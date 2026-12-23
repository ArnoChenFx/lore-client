import { Bell, CircleHelp, Maximize2, Minus, Moon, PanelsTopLeft, Sun, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useClientPreferences } from '../../hooks/useClientPreferences'
import { useDismissiblePopover } from '../../hooks/useDismissiblePopover'
import { IconButton } from '../../shared/ui'
import type { Repository, ResolvedTheme } from '../../types'

type WindowAction = 'minimize' | 'maximize' | 'close'

async function runWindowAction(action: WindowAction) {
  // 浏览器预览没有 Tauri IPC；此分支让同一套 UI 可在 Vite 中独立验收。
  if (!('__TAURI_INTERNALS__' in window)) return
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  const currentWindow = getCurrentWindow()
  if (action === 'minimize') await currentWindow.minimize()
  else if (action === 'close') await currentWindow.close()
  else if (await currentWindow.isMaximized()) await currentWindow.unmaximize()
  else await currentWindow.maximize()
}

interface TitleBarProps {
  repository: Repository
  theme: ResolvedTheme
  operationCount: number
  onAction: (action: string) => void
  onToggleTheme: () => void
}

type TitleBarMenuItem = { kind: 'separator'; id: string } | { kind?: 'action'; label: string; action: string }

interface TitleBarMenu {
  id: string
  label: string
  items: TitleBarMenuItem[]
}

/** 原生风格标题栏菜单，所有菜单项都映射到可执行的应用命令。 */
export function TitleBar({ repository, theme, operationCount, onAction, onToggleTheme }: TitleBarProps) {
  const { t } = useTranslation()
  const { preferences, update } = useClientPreferences()
  // 菜单文案必须在渲染期取 t()，不能写在模块顶层，否则语言切换后仍冻结为导入时语言。
  const menus: TitleBarMenu[] = [
    {
      id: 'file',
      label: t('files'),
      items: [
        { label: t('openLocalRepository'), action: 'repository' },
        { label: t('browseOrCloneRemoteRepositories_2'), action: 'server' },
        { kind: 'separator', id: 'file-sep-1' },
        { label: t('optionsEllipsis'), action: 'options' }
      ]
    },
    {
      id: 'view',
      label: t('view'),
      items: [
        { label: t('toggleDarkLightTheme'), action: 'toggle-theme' },
        { label: t('showBranchSidebar'), action: 'toggle-sidebar' },
        { label: t('restoreDefaultPaneWidths'), action: 'reset-layout' },
        { kind: 'separator', id: 'view-sep-1' },
        { label: t('openCommandPalette'), action: 'commands' },
        { kind: 'separator', id: 'view-sep-2' },
        { label: t('minimize'), action: 'window-minimize' },
        { label: t('maximizeRestore'), action: 'window-maximize' }
      ]
    },
    {
      id: 'repository',
      label: t('repository'),
      items: [
        { label: t('syncCurrentRepository'), action: 'sync' },
        { label: t('pushCurrentBranch'), action: 'push' },
        { kind: 'separator', id: 'repo-sep-1' },
        { label: t('verifyRepositoryStatus'), action: 'verify' },
        { kind: 'separator', id: 'repo-sep-2' },
        { label: t('settingsMenuItem'), action: 'configuration' }
      ]
    },
    {
      id: 'branch',
      label: t('branch'),
      items: [
        { label: t('branchOverview'), action: 'branches' },
        { label: t('tagList'), action: 'tags' },
        { kind: 'separator', id: 'branch-sep-1' },
        { label: t('newBranch_2'), action: 'new-branch' },
        { label: t('newTag_2'), action: 'new-tag' }
      ]
    },
    {
      id: 'help',
      label: t('help'),
      items: [
        { label: t('aboutLoreClient'), action: 'about' },
        { label: t('viewOperationHistory'), action: 'operations' }
      ]
    }
  ]
  const [openMenu, setOpenMenu] = useState<string | null>(null)
  const menuRef = useDismissiblePopover<HTMLElement>(openMenu !== null, () => setOpenMenu(null))

  const runAction = (action: string) => {
    setOpenMenu(null)
    if (action === 'toggle-sidebar') update({ branchSidebarVisible: !preferences.branchSidebarVisible })
    else if (action === 'toggle-theme') onToggleTheme()
    else if (action === 'window-minimize') void runWindowAction('minimize')
    else if (action === 'window-maximize') void runWindowAction('maximize')
    else onAction(action)
  }

  return (
    <header className="titlebar">
      <nav ref={menuRef} className="titlebar__menus" aria-label={t('applicationMenu')}>
        {menus.map((menu) => (
          <div key={menu.id} className="titlebar-menu" data-menu={menu.id}>
            <button
              type="button"
              className={openMenu === menu.id ? 'is-open' : ''}
              aria-expanded={openMenu === menu.id}
              onClick={() => setOpenMenu((value) => (value === menu.id ? null : menu.id))}
            >
              {menu.label}
            </button>
            {openMenu === menu.id && (
              <div className="titlebar-menu__popup" role="menu">
                {menu.items.map((item) =>
                  item.kind === 'separator' ? (
                    <hr key={item.id} className="titlebar-menu__divider" />
                  ) : (
                    <button
                      key={item.action}
                      data-action={item.action}
                      type="button"
                      role={item.action === 'toggle-sidebar' ? 'menuitemcheckbox' : 'menuitem'}
                      aria-checked={item.action === 'toggle-sidebar' ? preferences.branchSidebarVisible : undefined}
                      onClick={() => runAction(item.action)}
                    >
                      {item.label}
                      {item.action === 'toggle-sidebar' && preferences.branchSidebarVisible && (
                        <span className="titlebar-menu__check" aria-hidden="true">
                          ✓
                        </span>
                      )}
                    </button>
                  )
                )}
              </div>
            )}
          </div>
        ))}
      </nav>

      <div className="titlebar__drag-region" data-tauri-drag-region>
        <PanelsTopLeft size={14} aria-hidden="true" />
        <span className="titlebar__title">Lore</span>
        <span className="titlebar__separator">/</span>
        <span className="titlebar__workspace">{repository.name}</span>
      </div>

      <div className="titlebar__status">
        <span className="titlebar__connection">
          <i aria-hidden="true" className={repository.online ? '' : 'is-offline'} />
          {repository.remoteState === 'online'
            ? t('remoteAvailable')
            : repository.remoteState === 'unauthorized'
              ? t('remoteAuthenticationRequired')
              : repository.remoteState === 'offline'
                ? t('offline')
                : t('localMode')}
        </span>
        <IconButton
          icon={theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          label={theme === 'dark' ? t('switchToLightTheme') : t('switchToDarkTheme')}
          onClick={onToggleTheme}
        />
        <IconButton
          icon={<Bell size={14} />}
          label={t('operationHistory')}
          badge={operationCount || undefined}
          onClick={() => onAction('operations')}
        />
        <IconButton icon={<CircleHelp size={14} />} label={t('aboutLoreClient')} onClick={() => onAction('about')} />
      </div>

      <div className="window-controls" aria-label={t('windowControls')}>
        <button type="button" aria-label={t('minimizeWindow')} onClick={() => void runWindowAction('minimize')}>
          <Minus size={15} />
        </button>
        <button
          type="button"
          aria-label={t('maximizeOrRestoreWindow')}
          onClick={() => void runWindowAction('maximize')}
        >
          <Maximize2 size={13} />
        </button>
        <button
          type="button"
          className="window-controls__close"
          aria-label={t('closeWindow')}
          onClick={() => void runWindowAction('close')}
        >
          <X size={15} />
        </button>
      </div>
    </header>
  )
}
