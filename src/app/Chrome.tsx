import { platform } from 'os'

import {
  View,
  Text,
  Scroll,
  Overlay,
  signal,
  computed,
  effect,
  reduceMotion,
  token,
  setColorScheme,
  colorScheme,
  type ViewRef
} from 'nsh'
import { Input } from 'nsh/base'
import { currentWindow } from 'nsh/desktop'

import { pathName, rail } from '../features/native-reader/layout'
import { reorderProjects } from '../features/native-reader/navigation'
import {
  DEFAULT_REPOSITORY_ICON_ID,
  REPOSITORY_ICON_IDS,
  deriveProgressView,
  describeOperationProgress,
  isRepositoryIconId
} from '../shared/portable'
import { isRepositoryAccentColor, REPOSITORY_TAB_COLOR_MATRIX, repositoryAccentFromIndex } from '../shared/portable'
import type { RepositoryIconId } from '../types'
import { Count, Filter, Icon, Menu, Tool, type MenuItem, type Glyph } from '../ui/Surface'
import { Hint, type Label, type UI } from '../ui/ui'
import { useRead } from '../views/Preview'
import { References } from '../views/References'
import { resetLayout } from './Workspace'

type Top = 'file' | 'view' | 'repository' | 'branch' | 'help'
const top: Top[] = ['file', 'view', 'repository', 'branch', 'help']
type Flyout = Top | 'projects' | 'pointers' | 'create'
const titleLabels = { file: 'files', view: 'view', repository: 'repository', branch: 'branch', help: 'help' } as const
/** 5×5 调色板与多语言颜色名的一一映射，为每个色块提供可读名称与提示。 */
const REPOSITORY_TAB_COLOR_LABELS: Record<string, Label> = {
  '#df5a5a': 'repositoryTabColorRed',
  '#d87568': 'repositoryTabColorCoral',
  '#e47a3f': 'repositoryTabColorOrange',
  '#c8943c': 'repositoryTabColorAmber',
  '#9b684a': 'repositoryTabColorBrown',
  '#d6a92f': 'repositoryTabColorGold',
  '#858d3a': 'repositoryTabColorOlive',
  '#91b83e': 'repositoryTabColorLime',
  '#43a866': 'repositoryTabColorGreen',
  '#36ad84': 'repositoryTabColorEmerald',
  '#69b99b': 'repositoryTabColorMint',
  '#4aa7ad': 'repositoryTabColorTeal',
  '#39b6c8': 'repositoryTabColorCyan',
  '#3a8395': 'repositoryTabColorOcean',
  '#4aa1dc': 'repositoryTabColorSky',
  '#78a4ff': 'repositoryTabColorBlue',
  '#4f78d1': 'repositoryTabColorCobalt',
  '#49648f': 'repositoryTabColorNavy',
  '#5d61c9': 'repositoryTabColorIndigo',
  '#a277bd': 'repositoryTabColorViolet',
  '#985bc1': 'repositoryTabColorPurple',
  '#80517f': 'repositoryTabColorPlum',
  '#c458b7': 'repositoryTabColorFuchsia',
  '#df6292': 'repositoryTabColorPink',
  '#c94e6d': 'repositoryTabColorRose'
}

/** 按 Tauri 端 4×4 图标矩阵分组，避免窄菜单内折行不齐。 */
const REPOSITORY_ICON_ROWS: readonly (readonly RepositoryIconId[])[] = Array.from(
  { length: Math.ceil(REPOSITORY_ICON_IDS.length / 4) },
  (_, row) => REPOSITORY_ICON_IDS.slice(row * 4, row * 4 + 4)
)
export function changeTheme(ui: UI) {
  const theme = colorScheme() === 'dark' ? 'light' : 'dark'
  setColorScheme(theme)
  ui.controller.configure({ theme })
}
export function changeLanguage(ui: UI) {
  ui.controller.configure({ language: ui.language() === 'zh-CN' ? 'en-US' : 'zh-CN' })
}

function saveRepositoryCustomization(
  ui: UI,
  path: string,
  patch: { name?: string | null; color?: string | null; icon?: RepositoryIconId | null }
) {
  const { desk } = ui
  const current = desk.options().repositoryTabCustomizations ?? []
  const existing = current.find((item) => item.repositoryPath === path)
  const name = patch.name === undefined ? existing?.name : patch.name?.trim().slice(0, 80) || undefined
  const color =
    patch.color === undefined ? existing?.color : isRepositoryAccentColor(patch.color) ? patch.color : undefined
  let icon: RepositoryIconId | undefined = existing?.icon
  if (patch.icon !== undefined)
    icon = isRepositoryIconId(patch.icon) && patch.icon !== DEFAULT_REPOSITORY_ICON_ID ? patch.icon : undefined
  const next = current.filter((item) => item.repositoryPath !== path)
  if (name || color || icon) next.push({ repositoryPath: path, name, color, icon })
  desk.save({ repositoryTabCustomizations: next })
}

/** 仓库切换器顶栏按钮与仓库下拉列表项共用的项目右键菜单。 */
function RepositoryTabMenu(p: {
  ui: UI
  path: string
  point: { x: number; y: number }
  close: () => void
  closePicker?: () => void
  onRename: (path: string) => void
}) {
  const { desk, t } = p.ui
  const path = p.path
  const customization = () =>
    (desk.options().repositoryTabCustomizations ?? []).find((item) => item.repositoryPath === path)
  const displayName = () => customization()?.name || pathName(path)
  const displayIcon = (): RepositoryIconId => {
    const icon = customization()?.icon
    return isRepositoryIconId(icon) ? icon : DEFAULT_REPOSITORY_ICON_ID
  }
  const openCount = () => desk.options().openRoots.length
  const busy = () => !!desk.busy() || p.ui.state().busy === 'opening'
  const items: MenuItem[] = [
    {
      id: 'tab-close',
      label: t('closeRepositoryTab'),
      icon: 'x',
      disabled: busy(),
      run: () => {
        p.close()
        p.closePicker?.()
        void desk.closeTab(path)
      }
    },
    {
      id: 'tab-close-others',
      label: t('closeOtherRepositoryTabs'),
      icon: 'files',
      disabled: openCount() <= 1 || busy(),
      run: () => {
        p.close()
        p.closePicker?.()
        void desk.closeOtherTabs(path)
      }
    },
    {
      id: 'tab-close-all',
      label: t('closeAllRepositoryTabs'),
      icon: 'x',
      separate: true,
      disabled: busy(),
      run: () => {
        p.close()
        p.closePicker?.()
        void desk.closeAllTabs()
      }
    },
    {
      id: 'tab-rename',
      label: t('renameRepositoryTab'),
      icon: 'pencil',
      separate: true,
      run: () => p.onRename(path)
    }
  ]
  if (customization()?.name) {
    items.push({
      id: 'tab-restore-name',
      label: t('restoreRepositoryTabName'),
      icon: 'history',
      run: () => {
        saveRepositoryCustomization(p.ui, path, { name: null })
        p.close()
      }
    })
  }
  return (
    <Menu
      anchor={p.point}
      id="repository-tab-menu"
      header={{ title: displayName(), subtitle: path }}
      width={220}
      close={p.close}
      items={items}
      keyboard
    >
      <View style={{ height: 1, marginVertical: 4, marginHorizontal: 6, backgroundColor: token('border') }} />
      <View style={{ paddingHorizontal: 8, paddingTop: 5, paddingBottom: 8, gap: 7 }}>
        <Text style={{ fontSize: 10, color: token('faint') }}>{t('repositoryTabColor')}</Text>
        <View style={{ alignItems: 'center' }}>
          <View testID="repository-tab-color-grid" style={{ gap: 8 }}>
            <Each of={REPOSITORY_TAB_COLOR_MATRIX}>
              {(row) => (
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Each of={row()} key={(color) => color}>
                    {(color) => {
                      const labelKey = REPOSITORY_TAB_COLOR_LABELS[color()]
                      const colorLabel = labelKey ? t(labelKey) : color()
                      return (
                        <View
                          role="button"
                          focusable
                          testID={'repository-tab-color-' + color().slice(1)}
                          accessibilityLabel={colorLabel}
                          tooltip={<Hint text={colorLabel} />}
                          accessibilityState={{ checked: customization()?.color === color() }}
                          style={{
                            width: 18,
                            height: 18,
                            borderRadius: 9,
                            backgroundColor: color(),
                            borderWidth: 1,
                            borderColor: customization()?.color === color() ? token('foreground') : token('lineStrong'),
                            outlineWidth: customization()?.color === color() ? 1 : 0,
                            outlineColor: token('soft'),
                            outlineOffset: 2
                          }}
                          hoverStyle={{
                            borderColor: token('foreground'),
                            outlineWidth: 1,
                            outlineColor: token('focus'),
                            outlineOffset: 2
                          }}
                          focusVisibleStyle={{
                            borderColor: token('foreground'),
                            outlineWidth: 1,
                            outlineColor: token('focus'),
                            outlineOffset: 2
                          }}
                          onPress={() => {
                            saveRepositoryCustomization(p.ui, path, { color: color() })
                            p.close()
                          }}
                        />
                      )
                    }}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>
      <View
        role="button"
        focusable
        testID="repository-tab-color-auto"
        accessibilityLabel={t('automaticRepositoryTabColor')}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 7,
          height: 30,
          paddingHorizontal: 9,
          borderRadius: 3
        }}
        hoverStyle={{ backgroundColor: token('accent') }}
        focusVisibleStyle={{ backgroundColor: token('chosen') }}
        onPress={() => {
          saveRepositoryCustomization(p.ui, path, { color: null })
          p.close()
        }}
      >
        <View style={{ width: 15, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="history" size={14} />
        </View>
        <Text style={{ flex: 1, fontSize: 12, color: token('foreground'), numberOfLines: 1 }}>
          {t('automaticRepositoryTabColor')}
        </Text>
        <If when={!customization()?.color}>
          <Icon name="check" tone="brand" size={14} />
        </If>
      </View>
      <View style={{ height: 1, marginVertical: 4, marginHorizontal: 6, backgroundColor: token('border') }} />
      <View style={{ paddingHorizontal: 8, paddingTop: 5, paddingBottom: 8, gap: 7 }}>
        <Text style={{ fontSize: 10, color: token('faint') }}>{t('workspaceIcon')}</Text>
        <View style={{ alignItems: 'center' }}>
          <View testID="repository-tab-icon-grid" style={{ gap: 6 }}>
            <Each of={REPOSITORY_ICON_ROWS}>
              {(row) => (
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  <Each of={row()} key={(icon) => icon}>
                    {(icon) => {
                      const iconId = icon()
                      return (
                        <View
                          role="button"
                          focusable
                          testID={'repository-tab-icon-' + iconId}
                          accessibilityLabel={p.ui.fmt(`workspaceIcons.${iconId}`)}
                          tooltip={<Hint text={p.ui.fmt(`workspaceIcons.${iconId}`)} />}
                          accessibilityState={{ checked: displayIcon() === iconId }}
                          style={{
                            width: 30,
                            height: 28,
                            alignItems: 'center',
                            justifyContent: 'center',
                            borderRadius: 4,
                            borderWidth: 1,
                            borderColor: displayIcon() === iconId ? token('soft') : token('border'),
                            backgroundColor: displayIcon() === iconId ? token('chosen') : token('secondary'),
                            outlineWidth: displayIcon() === iconId ? 1 : 0,
                            outlineColor: token('soft'),
                            outlineOffset: 1
                          }}
                          hoverStyle={{ borderColor: token('focus'), backgroundColor: token('hover') }}
                          focusVisibleStyle={{ borderColor: token('focus'), backgroundColor: token('chosen') }}
                          onPress={() => {
                            saveRepositoryCustomization(p.ui, path, { icon: iconId })
                            p.close()
                          }}
                        >
                          <Icon
                            testID={'repository-tab-icon-glyph-' + iconId}
                            name={iconId}
                            size={15}
                            tone={displayIcon() === iconId ? 'foreground' : 'muted-foreground'}
                          />
                        </View>
                      )
                    }}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>
      <View
        role="button"
        focusable
        testID="repository-tab-icon-auto"
        accessibilityLabel={t('automaticWorkspaceIcon')}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 7,
          height: 30,
          paddingHorizontal: 9,
          borderRadius: 3
        }}
        hoverStyle={{ backgroundColor: token('accent') }}
        focusVisibleStyle={{ backgroundColor: token('chosen') }}
        onPress={() => {
          saveRepositoryCustomization(p.ui, path, { icon: null })
          p.close()
        }}
      >
        <View style={{ width: 15, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="history" size={14} />
        </View>
        <Text style={{ flex: 1, fontSize: 12, color: token('foreground'), numberOfLines: 1 }}>
          {t('automaticWorkspaceIcon')}
        </Text>
        <If when={!customization()?.icon}>
          <Icon name="check" tone="brand" size={14} />
        </If>
      </View>
    </Menu>
  )
}

function Projects(p: {
  ui: UI
  close: () => void
  add: () => void
  initialRename?: string | null
  clearInitialRename?: () => void
}) {
  const { desk, word, t } = p.ui
  const filter = signal('')
  const menuPath = signal<string | null>(null)
  const menuPoint = signal<{ x: number; y: number } | null>(null)
  const customMap = computed(
    () => new Map((desk.options().repositoryTabCustomizations ?? []).map((item) => [item.repositoryPath, item]))
  )
  const customization = (path: string) => customMap().get(path)
  const displayName = (path: string) => customization(path)?.name || pathName(path)
  const initialTarget = p.initialRename || null
  // 将父状态清理延后到微任务，避免在组件初始化求值期间同步写回外部 signal。
  if (initialTarget) queueMicrotask(() => p.clearInitialRename?.())
  const renamePath = signal<string | null>(initialTarget)
  const renameValue = signal(initialTarget ? displayName(initialTarget) : '')
  const menuSelection = computed(() => {
    const path = menuPath(),
      point = menuPoint()
    return path && point ? { path, point } : null
  })
  const roots = computed(() => {
    const term = filter().trim().toLowerCase()
    const all = desk.options().openRoots
    if (!term) return all
    return all.filter((path) => displayName(path).toLowerCase().includes(term) || path.toLowerCase().includes(term))
  })
  const displayColor = (path: string) => {
    const selected = customization(path)?.color
    const stableIndex = Math.max(0, desk.options().openRoots.indexOf(path))
    return isRepositoryAccentColor(selected) ? selected : repositoryAccentFromIndex(stableIndex)
  }
  function closeMenu() {
    menuPath.set(null)
    menuPoint.set(null)
  }
  function rename(path: string) {
    // 关闭右键菜单后在仓库列表对应行内联编辑，对齐 Tauri RepositoryDropdown 交互。
    closeMenu()
    renamePath.set(path)
    renameValue.set(displayName(path))
  }
  function finishRename(path: string) {
    saveRepositoryCustomization(p.ui, path, { name: renameValue() })
    renamePath.set(null)
  }
  function cancelRename() {
    renamePath.set(null)
  }
  const displayIcon = (path: string): RepositoryIconId => {
    const icon = customization(path)?.icon
    return isRepositoryIconId(icon) ? icon : DEFAULT_REPOSITORY_ICON_ID
  }
  const choose = (path: string) => {
    closeMenu()
    p.close()
    if (path !== desk.root()) void desk.open(path)
  }
  function move(source: unknown, target: string, after: boolean) {
    const original = desk.options().openRoots
    const next = reorderProjects(original, source, target, after)
    if (original !== next) desk.save({ openRoots: next })
  }
  return (
    <View
      testID="projects-picker"
      style={{
        width: 368,
        padding: 7,
        backgroundColor: token('sheet'),
        borderColor: token('lineStrong'),
        borderWidth: 1,
        borderBottomLeftRadius: 5,
        borderBottomRightRadius: 5
      }}
    >
      <View
        class="gap-2 flex-row items-center"
        style={{ paddingBottom: 8, marginBottom: 7, borderBottomWidth: 1, borderColor: token('border') }}
      >
        <Filter
          ui={p.ui}
          id="project-filter"
          value={filter()}
          change={(s) => filter.set(s)}
          label={t('filterRepositories')}
          auto
          submit={() => {
            const path = roots()[0]
            if (path) choose(path)
          }}
        />
        <View
          role="button"
          focusable
          accessibilityLabel={t('addRepositoryMenu')}
          testID="add-repository"
          onPress={p.add}
          class="gap-1 px-2 flex-row items-center"
          style={{
            height: 28,
            borderWidth: 1,
            borderColor: token('lineStrong'),
            borderRadius: 4,
            backgroundColor: token('secondary')
          }}
          hoverStyle={{ borderColor: token('focus') }}
          focusVisibleStyle={{ borderColor: token('focus') }}
        >
          <Icon name="plus" size={12} />
          <Text class="text-foreground text-xs">{t('addRepositoryMenu')}</Text>
          <Icon name="chevron-down" size={11} />
        </View>
      </View>
      <Scroll style={{ maxHeight: 375 }}>
        <Each of={roots()}>
          {(path, index) => (
            <View
              testID={'repo-' + path()}
              role="button"
              focusable
              accessibilityLabel={displayName(path())}
              onPress={() => choose(path())}
              onContextMenu={(e) => {
                menuPath.set(path())
                menuPoint.set(e.pagePosition)
              }}
              dragValue={path()}
              canDrop={(source) =>
                typeof source === 'string' && source !== path() && desk.options().openRoots.includes(source)
              }
              onDrop={(e) => move(e.value, path(), e.y >= e.height / 2)}
              onKeyDown={(e) => {
                if (!e.modifiers.alt || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
                const down = e.key === 'ArrowDown'
                const target = roots()[index() + (down ? 1 : -1)]
                if (target) move(path(), target, down)
              }}
              tooltip={<Hint text={t('repositorySortHint')} />}
              class="gap-2 flex-row items-center"
              style={{
                height: 42,
                paddingHorizontal: 8,
                borderRadius: 4,
                backgroundColor: path() === desk.root() ? token('chosen') : 'transparent'
              }}
              hoverStyle={{ backgroundColor: token('hover') }}
              focusVisibleStyle={{ backgroundColor: token('chosen') }}
            >
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 4,
                  backgroundColor: displayColor(path())
                }}
              />
              <Icon name={displayIcon(path())} />
              <View class="flex-1">
                <If
                  when={renamePath() === path()}
                  else={
                    <View>
                      <Text style={{ color: token('foreground'), fontSize: 13, fontWeight: '600', numberOfLines: 1 }}>
                        {displayName(path())}
                      </Text>
                      <Text
                        style={{
                          color: token('muted-foreground'),
                          fontSize: 11,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis-start'
                        }}
                      >
                        {path()}
                      </Text>
                    </View>
                  }
                >
                  <View
                    class="gap-1 flex-row items-center"
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') cancelRename()
                    }}
                  >
                    <Input
                      testID="repository-tab-rename"
                      value={renameValue()}
                      autoFocus
                      accessibilityLabel={t('renameRepositoryTab')}
                      autoCorrect={false}
                      style={{
                        flex: 1,
                        height: 26,
                        paddingHorizontal: 6,
                        borderWidth: 1,
                        borderRadius: 3,
                        borderColor: token('focus'),
                        color: token('foreground'),
                        backgroundColor: token('input'),
                        fontSize: 12
                      }}
                      onChange={(e) => renameValue.set(e.value)}
                      onSubmit={() => finishRename(path())}
                    />
                    <Tool
                      id="repository-tab-rename-save"
                      label={word('save')}
                      icon="check"
                      tone="brand"
                      size={13}
                      width={24}
                      height={24}
                      onPress={() => finishRename(path())}
                    />
                    <Tool
                      id="repository-tab-rename-cancel"
                      label={t('cancel')}
                      icon="x"
                      size={12}
                      width={24}
                      height={24}
                      onPress={cancelRename}
                    />
                  </View>
                </If>
              </View>
              <If when={path() === desk.root() && renamePath() !== path()}>
                <View class="gap-1 flex-row items-center">
                  <If when={p.ui.state().workspace?.ahead}>
                    {(n) => <Text style={{ fontSize: 10, color: token('brand') }}>{'↑' + n()}</Text>}
                  </If>
                  <If when={p.ui.state().workspace?.behind}>
                    {(n) => <Text style={{ fontSize: 10, color: token('alert') }}>{'↓' + n()}</Text>}
                  </If>
                  <Icon name="check" tone="brand" />
                </View>
              </If>
              <Tool
                id={'close-' + path()}
                label={word('closeTab')}
                icon="x"
                size={12}
                width={18}
                onPress={() => {
                  p.close()
                  void desk.closeTab(path())
                }}
              />
            </View>
          )}
        </Each>
      </Scroll>
      <If when={!roots().length}>
        <Text class="p-3 text-muted-foreground text-xs">
          {t(desk.options().openRoots.length ? 'noMatchingRepositories' : 'noOpenRepositories')}
        </Text>
      </If>
      <If when={desk.options().openRoots.length > 1}>
        <Text
          style={{
            fontSize: 10,
            color: token('faint'),
            paddingHorizontal: 8,
            paddingTop: 6,
            marginTop: 4,
            borderTopWidth: 1,
            borderColor: token('lineSoft')
          }}
        >
          {t('repositorySortHint')}
        </Text>
      </If>
      <If when={menuSelection()}>
        {(selection) => (
          <RepositoryTabMenu
            ui={p.ui}
            path={selection().path}
            point={selection().point}
            close={closeMenu}
            closePicker={p.close}
            onRename={rename}
          />
        )}
      </If>
    </View>
  )
}

export function Chrome(p: { ui: UI; welcome: boolean; choose: () => void }) {
  const { t, desk, word, state, controller, command } = p.ui
  const win = currentWindow()
  const active = signal<Flyout | null>(null)
  const keyboard = signal(false)
  const repoContextMenu = signal<{ path: string; point: { x: number; y: number } } | null>(null)
  const pendingRename = signal<string | null>(null)
  const anchors = new Map<Flyout, ViewRef>()
  const busy = () => !!desk.busy() || state().busy === 'opening'
  const close = () => active.set(null)
  // Windows 可能在新按钮已经打开面板后才送达旧浮层的外部点击。只允许关闭事件所属的那一层。
  const dismiss = (owner: Flyout) => () => {
    if (active() === owner) active.set(null)
  }
  const open = (menu: Flyout, byKey = false) => {
    keyboard.set(byKey)
    active.set(active() === menu ? null : menu)
  }
  const root = desk.root
  const currentCustomization = computed(() =>
    (desk.options().repositoryTabCustomizations ?? []).find((item) => item.repositoryPath === root())
  )
  const name = () => currentCustomization()?.name || pathName(root())
  const currentIcon = (): RepositoryIconId => {
    const customIcon = currentCustomization()?.icon
    return isRepositoryIconId(customIcon) ? customIcon : DEFAULT_REPOSITORY_ICON_ID
  }
  const currentColor = () => {
    const selectedColor = currentCustomization()?.color
    if (isRepositoryAccentColor(selectedColor)) return selectedColor
    const idx = Math.max(0, desk.options().openRoots.indexOf(root()))
    return repositoryAccentFromIndex(idx)
  }
  const branch = () => state().workspace?.branch || t('noAttachedBranch')
  const side = () => state().prefs.sidebar
  const pinned = () => controller.configure({ sidebar: !side() })
  const popup = (kind: 'settings' | 'about' | 'activity' | 'commands' | 'search' | 'tools') => desk.popup.set({ kind })
  const create = (tag: boolean) => {
    const ws = state().workspace
    if (!ws?.head) return
    if (tag) desk.form('lore_tag_create', { branch: ws.branch, revision: ws.head }, ['branch', 'revision'])
    else
      desk.form('lore_branch_create_from', { branch: '', sourceBranch: ws.branch, sourceRevision: ws.head }, [
        'sourceBranch',
        'sourceRevision'
      ])
  }
  const cycle = (id: Top, direction: number) => {
    keyboard.set(true)
    active.set(top[(top.indexOf(id) + direction + top.length) % top.length])
  }
  function items(id: Top | 'create'): MenuItem[] {
    const unavailable = !root() || p.welcome || busy()
    switch (id) {
      case 'file':
        return [
          { id: 'open-local', label: t('openLocalRepository'), run: p.choose },
          {
            id: 'open-server',
            label: t('browseOrCloneRemoteRepositories_2'),
            run: () => desk.form('lore_repository_list')
          },
          { id: 'file-new', label: word('newTab'), run: () => desk.showingPicker.set(true) },
          {
            id: 'file-close',
            label: t('closeRepositoryTab'),
            run: () => void desk.closeTab(root()),
            disabled: unavailable
          },
          { id: 'file-settings', separate: true, label: t('optionsEllipsis'), run: () => popup('settings') }
        ]
      case 'view':
        return [
          { id: 'sidebar', label: t('showBranchSidebar'), checked: side(), run: pinned },
          { id: 'reset-layout', label: t('restoreDefaultPaneWidths'), run: () => resetLayout(p.ui) },
          {
            id: 'palette',
            separate: true,
            label: t('openCommandPalette'),
            detail: platform() === 'darwin' ? '⌘P' : 'Ctrl+P',
            run: () => popup('commands')
          }
        ]
      case 'repository':
        return [
          {
            id: 'menu-sync',
            label: t('syncCurrentRepository'),
            disabled: unavailable || !!desk.status()?.conflict,
            run: () =>
              void desk.executeDirect('lore_sync', {
                repositoryPath: root(),
                dependencyRootFiles: [],
                dependencyTags: [],
                dependencyRecursive: false,
                dependencyDepthLimit: 0
              })
          },
          { id: 'menu-push', label: t('pushCurrentBranch'), disabled: unavailable, run: () => desk.form('lore_push') },
          { id: 'refresh', label: t('refresh'), disabled: unavailable, separate: true, run: () => void desk.refresh() },
          {
            id: 'verify',
            label: t('verifyRepositoryStatus'),
            disabled: unavailable,
            run: () => desk.form('lore_repository_verify')
          },
          {
            id: 'repo-settings',
            label: t('settingsMenuItem'),
            disabled: unavailable,
            separate: true,
            run: () => popup('tools')
          }
        ]
      case 'branch':
        return [
          {
            id: 'all-branches',
            label: t('branchOverview'),
            disabled: unavailable,
            run: () => desk.showOverview('allBranches')
          },
          { id: 'all-tags', label: t('tagList'), disabled: unavailable, run: () => desk.showOverview('allTags') },
          {
            id: 'new-branch',
            label: t('newBranch_2'),
            disabled: unavailable || !state().workspace?.head,
            separate: true,
            run: () => create(false)
          },
          {
            id: 'new-tag',
            label: t('newTag_2'),
            disabled: unavailable || !state().workspace?.head,
            run: () => create(true)
          }
        ]
      case 'help':
        return [
          { id: 'about-menu', label: t('aboutLoreClient'), run: () => popup('about') },
          {
            id: 'check-updates-menu',
            label: t('checkForUpdates'),
            run: () => {
              desk.popup.set({ kind: 'update' })
              void p.ui.updater.check({ quiet: false })
            }
          }
        ]
      case 'create':
        return [
          { id: 'new-tab', label: word('newTab'), run: () => desk.showingPicker.set(true) },
          { id: 'add-folder', label: t('openLocalRepository'), run: p.choose },
          { id: 'add-clone', label: word('clone'), run: () => desk.form('lore_repository_clone') },
          { id: 'add-init', label: word('initialize'), run: () => desk.form('lore_repository_initialize') }
        ]
    }
  }
  return (
    <View>
      <View
        testID="titlebar"
        class="flex-row items-center"
        style={{
          height: 30,
          paddingLeft: 5,
          backgroundColor: token('chrome'),
          borderBottomWidth: 1,
          borderColor: token('lineSoft')
        }}
      >
        <Each of={top}>
          {(item) => (
            <View
              ref={(node) => anchors.set(item(), node)}
              testID={'menu-' + item()}
              role="button"
              focusable
              accessibilityLabel={t(titleLabels[item()])}
              accessibilityState={{ expanded: active() === item() }}
              onPress={(e) => open(item(), e.clickCount === 0)}
              onMouseEnter={() => {
                const id = active()
                if (id && top.some((k) => k === id) && id !== item()) active.set(item())
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' && !active()) open(item(), true)
                if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') cycle(item(), e.key === 'ArrowRight' ? 1 : -1)
              }}
              style={{
                height: 29,
                paddingHorizontal: 8,
                justifyContent: 'center',
                backgroundColor: active() === item() ? token('accent') : 'transparent'
              }}
              hoverStyle={{ backgroundColor: token('chrome-hover') }}
              focusVisibleStyle={{ backgroundColor: token('chosen') }}
            >
              <Text class="text-foreground" style={{ fontSize: 12 }}>
                {t(titleLabels[item()])}
              </Text>
            </View>
          )}
        </Each>
        <View
          desktop={{ windowDrag: true }}
          class="gap-2 flex-1 flex-row items-center justify-center"
          style={{ height: 29 }}
        >
          <Icon name="panels-top-left" tone="faint" size={13} />
          <Text class="text-foreground text-xs font-semibold">Lore</Text>
          <If when={!p.welcome}>
            <Text class="text-muted-foreground text-xs" style={{ maxWidth: 275, numberOfLines: 1 }}>
              {'/  ' + name()}
            </Text>
          </If>
        </View>
        <If when={p.welcome}>
          <Tool
            id="language"
            label={t('nativeLanguage')}
            icon="globe"
            width={30}
            onPress={() => changeLanguage(p.ui)}
          />
        </If>
        <Tool
          id="theme"
          icon={colorScheme() === 'dark' ? 'sun' : 'moon'}
          width={29}
          label={t(colorScheme() === 'dark' ? 'switchToLightTheme' : 'switchToDarkTheme')}
          onPress={() => changeTheme(p.ui)}
        />
        <View class="flex-row items-center">
          <Tool id="activity" icon="bell" width={29} label={t('operationHistory')} onPress={() => popup('activity')} />
          <If when={desk.busy() ? 1 : 0}>
            {(count) => (
              <View style={{ marginLeft: -8, marginRight: 4, pointerEvents: 'none' }}>
                <Count value={count()} blue />
              </View>
            )}
          </If>
        </View>
        <If when={p.welcome}>
          <Tool id="settings" label={t('clientSettings')} icon="sliders-horizontal" onPress={() => popup('settings')} />
        </If>
        <Each of={['minimize', 'maximize', 'close'] as const}>
          {(key) => (
            <View
              desktop={{ windowControl: key() }}
              testID={'caption-' + key()}
              role="button"
              accessibilityLabel={t(
                ({ minimize: 'minimizeWindow', maximize: 'maximizeOrRestoreWindow', close: 'closeWindow' } as const)[
                  key()
                ]
              )}
              tooltip={
                <Hint
                  text={t(
                    (
                      { minimize: 'minimizeWindow', maximize: 'maximizeOrRestoreWindow', close: 'closeWindow' } as const
                    )[key()]
                  )}
                />
              }
              style={{ height: 29, width: 44, alignItems: 'center', justifyContent: 'center' }}
              hoverStyle={{ backgroundColor: token(key() === 'close' ? 'red' : 'hover') }}
            >
              <Icon
                name={
                  key() === 'minimize'
                    ? 'minus'
                    : key() === 'close'
                      ? 'x'
                      : win.state()?.mode === 'maximized'
                        ? 'minimize-2'
                        : 'maximize-2'
                }
                size={13}
              />
            </View>
          )}
        </Each>
      </View>
      <If when={!p.welcome}>
        <View
          testID="toolbar"
          class="flex-row items-center"
          style={{ height: 46, backgroundColor: token('chrome'), borderBottomWidth: 1, borderColor: token('border') }}
        >
          {/* 桌面菜单在鼠标按下时切换锚点，避免旧层卸载使整次点击被取消。键盘和辅助技术只发出默认激活。 */}
          <Each of={side() ? (['projects'] as const) : (['projects', 'pointers'] as const)}>
            {(kind) => (
              <View onFocusOut={dismiss(kind())}>
                {/* 锚点和浮层属于同一焦点范围。输入框将焦点交还锚点时不能先关闭再重新打开。 */}
                <View
                  role="button"
                  focusable
                  testID={kind() === 'projects' ? 'switch-repository' : 'current-branch'}
                  ref={(r) => anchors.set(kind(), r)}
                  accessibilityLabel={t(kind() === 'projects' ? 'currentRepository' : 'currentBranch')}
                  accessibilityState={{ expanded: active() === kind() }}
                  tooltip={<Hint text={kind() === 'projects' ? root() : branch()} />}
                  class="flex-row items-center"
                  style={{
                    width:
                      kind() === 'projects' ? (side() ? state().prefs.sidebarWidth + 1 : rail.repository) : rail.branch,
                    height: 45,
                    paddingLeft: 16,
                    paddingRight: 11,
                    gap: 13,
                    borderRightWidth: 1,
                    borderColor: token('border'),
                    backgroundColor: active() === kind() ? token('sheet') : 'transparent'
                  }}
                  hoverStyle={{ backgroundColor: token('chrome-hover') }}
                  focusVisibleStyle={{ backgroundColor: token('accent') }}
                  onPressDown={(e) => {
                    if (e.clickCount > 0) {
                      repoContextMenu.set(null)
                      open(kind())
                    }
                  }}
                  onPress={(e) => {
                    if (e.clickCount === 0) {
                      repoContextMenu.set(null)
                      open(kind(), true)
                    }
                  }}
                  onContextMenu={(e) => {
                    if (kind() === 'projects' && root()) {
                      active.set(null)
                      repoContextMenu.set({ path: root(), point: e.pagePosition })
                    }
                  }}
                >
                  <Icon name={kind() === 'projects' ? currentIcon() : 'git-branch'} size={16} />
                  <View class="flex-1">
                    <Text style={{ fontSize: 10, color: token('muted-foreground') }}>
                      {t(kind() === 'projects' ? 'currentRepository' : 'currentBranch')}
                    </Text>
                    <View class="gap-1 flex-row items-center">
                      <If when={kind() === 'projects'}>
                        <View
                          style={{
                            height: 7,
                            width: 7,
                            borderRadius: 4,
                            backgroundColor: currentColor()
                          }}
                        />
                      </If>
                      <Text
                        class="text-foreground font-semibold"
                        style={{ fontSize: 14, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}
                      >
                        {kind() === 'projects' ? name() : branch()}
                      </Text>
                    </View>
                  </View>
                  <Icon name={active() === kind() ? 'chevron-up' : 'chevron-down'} size={13} tone="muted-foreground" />
                </View>
                <If when={active() === kind()}>
                  <Overlay
                    anchor={anchors.get(kind())}
                    align="start"
                    onPressOutside={dismiss(kind())}
                    onCancel={dismiss(kind())}
                  >
                    <If
                      when={kind() === 'projects'}
                      else={
                        <View
                          testID="branch-picker"
                          style={{
                            width: 368,
                            height: 520,
                            backgroundColor: token('sheet'),
                            borderWidth: 1,
                            borderColor: token('lineStrong'),
                            borderBottomLeftRadius: 5,
                            borderBottomRightRadius: 5
                          }}
                        >
                          <References ui={p.ui} popup dismiss={close} />
                        </View>
                      }
                    >
                      <Projects
                        ui={p.ui}
                        close={close}
                        add={() => open('create')}
                        initialRename={pendingRename()}
                        clearInitialRename={() => pendingRename.set(null)}
                      />
                    </If>
                  </Overlay>
                </If>
              </View>
            )}
          </Each>
          <Each of={['sync', 'push'] as const}>
            {(action) => {
              const count = () => (action() === 'sync' ? state().workspace?.behind : state().workspace?.ahead)
              return (
                <View
                  class="gap-1 flex-row items-center justify-center"
                  testID={action()}
                  role="button"
                  focusable
                  accessibilityLabel={t(action() === 'sync' ? 'syncCurrentRepository' : 'pushCurrentBranch')}
                  disabled={busy() || (action() === 'sync' && !!desk.status()?.conflict)}
                  style={{
                    height: 45,
                    width: rail[action()],
                    borderRightWidth: 1,
                    borderColor: token('border'),
                    backgroundColor: (count() ?? 0) > 0 ? token('brandSurface') : 'transparent'
                  }}
                  hoverStyle={{ backgroundColor: token('hover') }}
                  focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
                  onPress={() => {
                    if (action() === 'sync') {
                      void desk.executeDirect('lore_sync', {
                        repositoryPath: root(),
                        dependencyRootFiles: [],
                        dependencyTags: [],
                        dependencyRecursive: false,
                        dependencyDepthLimit: 0
                      })
                      return
                    }
                    desk.form('lore_push')
                  }}
                >
                  <Icon
                    name={action() === 'sync' ? 'arrow-down' : 'arrow-up'}
                    tone={(count() ?? 0) > 0 ? 'brand' : 'soft'}
                    size={15}
                  />
                  <Text class="text-foreground text-xs font-semibold">{t(action())}</Text>
                  <If when={count()}>{(value) => <Count value={value()} blue />}</If>
                </View>
              )
            }}
          </Each>
          <View class="flex-1" />
          <Tool
            id="show-project"
            label={t('openProjectDirectory')}
            icon="folder-open"
            tone="soft"
            width={42}
            height={34}
            size={16}
            onPress={() => void desk.execute('lore_open_workspace', { repositoryPath: root() })}
          />
          <View style={{ height: 23, width: 1, backgroundColor: token('border'), marginHorizontal: 9 }} />
          <Tool
            id="search"
            width={46}
            height={34}
            size={16}
            tone="soft"
            label={t('globalSearch')}
            icon="search"
            onPress={() => popup('search')}
          />
          <Tool
            id="server"
            width={50}
            height={34}
            size={16}
            tone="soft"
            label={t('serverSettings')}
            icon="cloud-cog"
            onPress={() => desk.form('lore_repository_list')}
          />
          <Tool
            id="settings"
            width={50}
            height={34}
            size={16}
            tone="soft"
            label={t('clientSettings')}
            icon="sliders-horizontal"
            onPress={() => popup('settings')}
          />
          <View style={{ width: 6 }} />
        </View>
      </If>
      <Each of={active() && active() !== 'projects' && active() !== 'pointers' ? [active()!] : []} key={(id) => id}>
        {(key) => (
          <Menu
            anchor={anchors.get(key() === 'create' ? 'projects' : key())!}
            id={'popup-' + key()}
            close={dismiss(key())}
            items={items(key() as Top | 'create')}
            keyboard={keyboard()}
            switchMenu={(dir) => cycle(key() as Top, dir)}
          />
        )}
      </Each>
      <If when={repoContextMenu()}>
        {(selection) => (
          <RepositoryTabMenu
            ui={p.ui}
            path={selection().path}
            point={selection().point}
            close={() => repoContextMenu.set(null)}
            onRename={(path) => {
              repoContextMenu.set(null)
              pendingRename.set(path)
              active.set('projects')
            }}
          />
        )}
      </If>
    </View>
  )
}

function StatusCell(p: { icon: Glyph; text: string; action: () => void; tone?: 'brand' | 'muted-foreground' }) {
  return (
    <View
      class="gap-1 flex-row items-center"
      role="button"
      focusable
      accessibilityLabel={p.text}
      tooltip={<Hint text={p.text} />}
      style={{ paddingHorizontal: 9, height: 24, borderRightWidth: 1, borderColor: token('lineSoft') }}
      onPress={p.action}
      hoverStyle={{ backgroundColor: token('hover') }}
      focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
    >
      <Icon name={p.icon} size={12} tone={p.tone ?? 'muted-foreground'} />
      <Text style={{ fontSize: 10, color: token('soft'), numberOfLines: 1, maxWidth: 295 }}>{p.text}</Text>
    </View>
  )
}

function OperationProgressCell(p: { ui: UI; pending: string }) {
  const { desk, command, word, t, fmt } = p.ui
  const now = signal(Date.now())
  const pulse = signal(0)
  // 派生布尔开关，避免每 250 ms 的进度快照重置 1 秒计时器导致不确定进度条与停滞计时不推进。
  const hasStream = computed(() => Boolean(desk.busy() && desk.progress()))
  effect(() => {
    if (!hasStream()) return
    const timer = setInterval(() => {
      now.set(Date.now())
      pulse.update((n) => (n + 1) % 3)
    }, 1000)
    return () => clearInterval(timer)
  })

  const active = () => desk.busy()
  const stream = () => (active() ? desk.progress() : null)
  const view = () => deriveProgressView(stream(), now())
  const described = () => {
    const s = stream()
    const v = view()
    return s && v ? describeOperationProgress(s.tagName, s.progress, v, fmt) : null
  }
  const label = () => {
    const op = active()
    if (!op) return p.pending || t('idle')
    const d = described()
    return d ? `${command(op)} · ${d.summary}` : `${command(op)} ${word('running')}`
  }
  const tooltipText = () => {
    const op = active()
    if (!op) return p.pending || t('idle')
    const d = described()
    return d ? `${command(op)} · ${d.detail}` : `${command(op)} ${word('running')}`
  }
  const percent = () => {
    const fraction = view()?.fraction
    return fraction === null || fraction === undefined ? null : Math.floor(fraction * 100)
  }

  return (
    <View
      testID="status-operation-progress"
      class="gap-1.5 flex-row items-center"
      role="button"
      focusable
      accessibilityLabel={tooltipText()}
      tooltip={<Hint text={tooltipText()} />}
      style={{ paddingHorizontal: 9, height: 24, borderRightWidth: 1, borderColor: token('lineSoft') }}
      onPress={() => desk.popup.set({ kind: 'activity' })}
      hoverStyle={{ backgroundColor: token('hover') }}
      focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
    >
      <Icon name="activity" size={12} tone={view()?.stalled ? 'alert' : active() ? 'brand' : 'muted-foreground'} />
      <If
        when={active() && described()}
        else={<Text style={{ fontSize: 10, color: token('soft'), numberOfLines: 1, maxWidth: 295 }}>{label()}</Text>}
      >
        {(text) => (
          <View class="gap-1.5 flex-row items-center">
            <Text style={{ fontSize: 10, fontWeight: '600', color: token('foreground'), numberOfLines: 1 }}>
              {command(active()!)}
            </Text>
            <View
              testID="status-progress-track"
              style={{
                width: 60,
                height: 5,
                borderRadius: 2.5,
                backgroundColor: token('strong'),
                overflow: 'hidden',
                flexShrink: 0
              }}
            >
              <View
                style={
                  percent() !== null
                    ? {
                        width: `${percent() ?? 0}%`,
                        height: 5,
                        borderRadius: 2.5,
                        backgroundColor: token(view()?.stalled ? 'alert' : 'primary')
                      }
                    : {
                        width: 22,
                        height: 5,
                        borderRadius: 2.5,
                        marginLeft: reduceMotion() || view()?.stalled ? 19 : pulse() * 19,
                        backgroundColor: token(view()?.stalled ? 'alert' : 'primary')
                      }
                }
              />
            </View>
            <Text
              style={{
                fontSize: 10,
                color: token(view()?.stalled ? 'alert' : 'soft'),
                numberOfLines: 1,
                maxWidth: 340
              }}
            >
              {text().summary}
            </Text>
          </View>
        )}
      </If>
    </View>
  )
}

export function StatusBar(p: { ui: UI; pending: string }) {
  const { t, desk, state } = p.ui
  const remote = () => state().workspace?.remoteState ?? 'local'
  const info = useRead(
    () => true,
    async () => (await p.ui.gateway.call('lore_runtime_info', {})).value as { libraryVersion: string }
  )
  const conflictLabel = () => {
    const snap = desk.status()
    if (!snap?.conflict) return t('noActiveConflicts')
    const unresolved =
      snap.changes.filter((f) => f.conflictUnresolved).length + (snap.conflict.linkConflicts?.length ?? 0)
    const total = snap.changes.filter((f) => f.conflict).length + (snap.conflict.linkConflicts?.length ?? 0)
    if (unresolved > 0) return p.ui.fmt('status.unresolvedConflicts', { count: unresolved })
    return p.ui.fmt('status.conflictsResolved', { count: Math.max(1, total) })
  }
  return (
    <View
      testID="statusbar"
      class="flex-row items-center"
      style={{ height: 25, backgroundColor: token('input'), borderTopWidth: 1, borderColor: token('border') }}
    >
      <If when={!!desk.root()}>
        <StatusCell
          icon="cloud"
          text={t(
            (
              {
                online: 'remoteAuthorized',
                offline: 'offline',
                unauthorized: 'remoteAuthenticationRequired',
                local: 'localMode'
              } as const
            )[remote()]
          )}
          action={() => desk.popup.set({ kind: 'settings', page: 'accounts' })}
        />
      </If>
      <OperationProgressCell ui={p.ui} pending={p.pending} />
      <View class="flex-1" />
      <If when={!!desk.root()}>
        <StatusCell icon="lock-keyhole" text={conflictLabel()} action={() => desk.activate('changes')} />
      </If>
      <Text style={{ fontSize: 10, color: token('muted-foreground'), paddingHorizontal: 10 }}>
        {'Lore Core ' + (info.value()?.libraryVersion ?? t('checking'))}
      </Text>
    </View>
  )
}
