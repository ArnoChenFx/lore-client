import { View, Text, Scroll, Overlay, signal, computed, cleanup, type ViewRef, token } from 'nsh'
import { Input } from 'nsh/base'

import type { FileLockInfo } from '../app/desk'
import { nativeTimestamp } from '../features/native-reader/layout'
import { Icon, type Tone, type Glyph } from './Glyph'
export { Icon, type Tone, type Glyph } from './Glyph'
import { Hint, focusGroup, type UI } from './ui'

/** 无边框的工具栏按钮，不参与基础表单的蓝边框样式。 */
export function Tool(p: {
  id: string
  label: string
  icon: Glyph
  size?: number
  width?: number
  height?: number
  tone?: Tone
  onPress: () => void
  selected?: boolean
  disabled?: boolean
  bind?: (ref: ViewRef) => void
  outline?: boolean
  expanded?: boolean
  /** 作为浮层触发器时在鼠标按下阶段切换，避免浮层外部点击先关后开。 */
  popoverTrigger?: boolean
}) {
  return (
    <View
      testID={p.id}
      ref={(r) => p.bind?.(r)}
      role="button"
      focusable={!p.disabled}
      disabled={!!p.disabled}
      accessibilityLabel={p.label}
      accessibilityState={{ disabled: !!p.disabled, selected: !!p.selected, expanded: p.expanded }}
      tooltip={<Hint text={p.label} />}
      onPressDown={
        p.popoverTrigger
          ? (e) => {
              if (!p.disabled && e.clickCount > 0) p.onPress()
            }
          : undefined
      }
      onPress={(e) => {
        if (p.disabled) return
        if (p.popoverTrigger && e.clickCount > 0) return
        p.onPress()
      }}
      style={{
        width: p.width ?? 25,
        height: p.height ?? 24,
        flexShrink: 0,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 3,
        borderWidth: 1,
        borderColor: p.outline ? token('border') : 'transparent',
        opacity: p.disabled ? 0.45 : 1,
        backgroundColor: p.selected ? token('accent') : p.outline ? token('input') : 'transparent'
      }}
      focusVisibleStyle={{ borderColor: token('focus'), outlineWidth: 1, outlineColor: token('focus') }}
      hoverStyle={{ backgroundColor: token('hover') }}
      activeStyle={{ backgroundColor: token('press') }}
    >
      <Icon name={p.icon} size={p.size} tone={p.tone ?? (p.selected ? 'foreground' : 'muted-foreground')} />
    </View>
  )
}
export function Count(p: { value: number; blue?: boolean }) {
  return (
    <View
      style={{
        minWidth: 16,
        height: 15,
        borderRadius: 8,
        paddingHorizontal: 5,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: token(p.blue ? 'brandSurface' : 'badge')
      }}
    >
      <Text style={{ fontSize: 10, fontWeight: '600', color: token(p.blue ? 'brand' : 'badgeInk') }}>{p.value}</Text>
    </View>
  )
}

/** 输入框和搜索图标共享一个外边界。收窄面板时输入区可以变窄，右侧按钮不会挤进搜索文字。 */
export function Filter(p: {
  ui: UI
  id: string
  label: string
  value: string
  change: (next: string) => void
  small?: boolean
  submit?: () => void
  auto?: boolean
}) {
  return (
    <View
      class="flex-1 flex-row items-center"
      style={{
        minWidth: 0,
        height: p.small ? 23 : 27,
        paddingHorizontal: p.small ? 6 : 8,
        borderWidth: 1,
        borderRadius: 3,
        gap: 5,
        borderColor: token('border'),
        backgroundColor: token('input')
      }}
      hoverStyle={{ borderColor: token('focus') }}
      focusWithinStyle={{ borderColor: token('focus') }}
    >
      <Icon name="search" tone="muted-foreground" size={p.small ? 11 : 12} />
      <Input
        testID={p.id}
        accessibilityLabel={p.label}
        placeholder={p.label}
        value={p.value}
        autoFocus={p.auto}
        onChange={(e) => p.change(e.value)}
        onSubmit={() => p.submit?.()}
        autoCorrect={false}
        style={{
          flex: 1,
          minWidth: 0,
          height: p.small ? 21 : 25,
          padding: 0,
          borderWidth: 0,
          fontSize: 12,
          color: token('foreground'),
          placeholderColor: token('muted-foreground'),
          backgroundColor: 'transparent'
        }}
      />
      <If when={!!p.value}>
        <Tool
          id={p.id + '-clear'}
          label={p.ui.word('clearFilter')}
          icon="x"
          size={12}
          width={18}
          height={18}
          onPress={() => p.change('')}
        />
      </If>
    </View>
  )
}

/** 工具与设置都在左侧按列排列。焦点由调用处的方向键组管理，选中标记不占额外宽度。 */
export function RailButton(p: {
  id: string
  icon: Glyph
  label: string
  active: boolean
  press: () => void
  bind: (r: ViewRef) => void
  focus: () => void
}) {
  return (
    <View
      ref={p.bind}
      testID={p.id}
      role="tab"
      accessibilityState={{ selected: p.active }}
      accessibilityLabel={p.label}
      focusable
      onFocus={p.focus}
      onPress={p.press}
      class="gap-2 flex-row items-center"
      style={{
        paddingHorizontal: 11,
        borderRadius: 4,
        height: 34,
        backgroundColor: p.active ? token('accent') : 'transparent'
      }}
      hoverStyle={{ backgroundColor: token('hover') }}
      focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus'), backgroundColor: token('chosen') }}
    >
      <If when={p.active}>
        <View
          style={{ position: 'absolute', left: 0, top: 8, bottom: 8, width: 2, backgroundColor: token('primary') }}
        />
      </If>
      <Icon name={p.icon} tone={p.active ? 'brand' : 'muted-foreground'} size={15} />
      <Text
        style={{
          fontSize: 11,
          flex: 1,
          lineHeight: 14,
          numberOfLines: 2,
          color: token(p.active ? 'foreground' : 'soft'),
          fontWeight: p.active ? '600' : '400'
        }}
      >
        {p.label}
      </Text>
    </View>
  )
}

export interface MenuItem {
  id: string
  label: string
  detail?: string
  run: () => void
  checked?: boolean
  disabled?: boolean
  separate?: boolean
  danger?: boolean
  icon?: Glyph
  submenu?: MenuItem[]
}

function SubmenuOverlay(p: {
  anchor: ViewRef
  items: MenuItem[]
  id: string
  width: number
  keyboard: boolean
  closeAll: () => void
  closeSubmenu: () => void
  onHoverEnter?: () => void
}) {
  const items = computed(() => p.items)
  const group = focusGroup(
    () => items().length,
    (i) => !!items()[i]?.disabled
  )
  let mounted = true
  // 只有键盘展开子菜单时才自动聚焦首项；鼠标悬停不得抢走焦点导致切换菜单项时触发关闭。
  const later = p.keyboard
    ? setTimeout(() => {
        if (mounted) group.move('Home')
      }, 16)
    : undefined
  cleanup(() => {
    mounted = false
    if (later) clearTimeout(later)
  })
  return (
    <Overlay anchor={p.anchor} align="start" placement="right" margin={2} offset={-2} onCancel={p.closeSubmenu}>
      <View
        testID={p.id + '-submenu'}
        role="menu"
        onMouseEnter={() => p.onHoverEnter?.()}
        style={{
          width: p.width,
          padding: 5,
          backgroundColor: token('sheet'),
          borderWidth: 1,
          borderColor: token('lineStrong'),
          borderRadius: 5
        }}
        captureKeys={['ArrowUp', 'ArrowDown', 'ArrowLeft', 'Home', 'End']}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') p.closeSubmenu()
          else group.move(e.key)
        }}
      >
        <Scroll style={{ maxHeight: 520 }}>
          <Each of={items()} key={(item) => item.id}>
            {(item, i) => (
              <View>
                <If when={item().separate}>
                  <View
                    style={{ height: 1, marginVertical: 4, marginHorizontal: 6, backgroundColor: token('border') }}
                  />
                </If>
                <View
                  ref={(r) => group.bind(i(), r)}
                  onFocus={() => group.focus(i())}
                  testID={item().id}
                  role={item().checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
                  disabled={!!item().disabled}
                  focusable={!item().disabled}
                  accessibilityState={{ checked: item().checked, disabled: !!item().disabled }}
                  accessibilityLabel={item().label}
                  class="flex-row items-center"
                  style={{
                    gap: 7,
                    height: 30,
                    paddingHorizontal: 9,
                    borderRadius: 3,
                    opacity: item().disabled ? 0.48 : 1
                  }}
                  hoverStyle={{ backgroundColor: token('accent') }}
                  focusVisibleStyle={{ backgroundColor: token('chosen') }}
                  onPress={() => {
                    const action = item()
                    if (!action.disabled) {
                      p.closeAll()
                      action.run()
                    }
                  }}
                >
                  <If when={items().some((row) => row.icon)}>
                    <View style={{ width: 15, alignItems: 'center', justifyContent: 'center' }}>
                      <If when={item().icon}>
                        {(icon) => <Icon name={icon()} tone={item().danger ? 'destructive' : 'soft'} />}
                      </If>
                    </View>
                  </If>
                  <Text
                    style={{
                      flex: 1,
                      fontSize: 12,
                      color: token(item().danger ? 'destructive' : 'foreground'),
                      numberOfLines: 1
                    }}
                  >
                    {item().label}
                  </Text>
                  <If when={item().detail}>
                    {(detail) => (
                      <Text style={{ fontSize: 10, color: token('muted-foreground'), fontFamily: 'monospace' }}>
                        {detail()}
                      </Text>
                    )}
                  </If>
                  <If when={item().checked}>
                    <Icon name="check" tone="brand" size={14} />
                  </If>
                </View>
              </View>
            )}
          </Each>
        </Scroll>
      </View>
    </Overlay>
  )
}

/** 菜单按原生锚点定位，避开视口边界。按键只移动焦点，Enter 或点击才执行。 */
export function Menu(p: {
  anchor: ViewRef | { x: number; y: number }
  align?: 'start' | 'end'
  items: MenuItem[]
  id: string
  close: () => void
  header?: { title: string; subtitle?: string }
  switchMenu?: (direction: number) => void
  width?: number
  keyboard?: boolean
  children?: ReturnType<typeof View>
}) {
  const items = computed(() => p.items)
  const rowRefs = new Map<string, ViewRef>()
  const openSubmenuId = signal<string | null>(null)
  const openSubmenuByKeyboard = signal(false)
  let focusedIndex = -1
  const group = focusGroup(
    () => items().length,
    (i) => !!items()[i]?.disabled
  )
  let mounted = true
  let submenuCloseTimer: ReturnType<typeof setTimeout> | undefined
  const cancelSubmenuClose = () => {
    if (submenuCloseTimer !== undefined) {
      clearTimeout(submenuCloseTimer)
      submenuCloseTimer = undefined
    }
  }
  const scheduleSubmenuClose = () => {
    cancelSubmenuClose()
    // 给斜向移入子菜单的指针留出 130ms 缓冲，避免擦过相邻行瞬间合上子菜单。
    submenuCloseTimer = setTimeout(() => {
      submenuCloseTimer = undefined
      if (mounted) openSubmenuId.set(null)
    }, 130)
  }
  const later = setTimeout(() => {
    if (mounted && p.keyboard) group.move('Home')
  }, 24)
  cleanup(() => {
    mounted = false
    cancelSubmenuClose()
    clearTimeout(later)
  })
  const activeSubmenu = computed(() => {
    const id = openSubmenuId()
    if (!id) return null
    const found = items().find((item) => item.id === id && item.submenu?.length && !item.disabled)
    const anchor = found ? rowRefs.get(found.id) : undefined
    return found && anchor ? { item: found, anchor } : null
  })
  return (
    <Overlay
      anchor={p.anchor}
      align={p.align ?? 'start'}
      placement="bottom"
      margin={2}
      offset={-1}
      onPressOutside={p.close}
      onCancel={p.close}
    >
      <View>
        <View
          testID={p.id}
          role="menu"
          style={{
            width: p.width ?? 224,
            padding: 5,
            backgroundColor: token('sheet'),
            borderWidth: 1,
            borderColor: token('lineStrong'),
            borderBottomLeftRadius: 5,
            borderBottomRightRadius: 5
          }}
          captureKeys={['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']}
          onKeyDown={(e) => {
            cancelSubmenuClose()
            if (e.key === 'ArrowRight') {
              const current = focusedIndex >= 0 ? items()[focusedIndex] : undefined
              if (current?.submenu?.length && !current.disabled) {
                openSubmenuByKeyboard.set(true)
                openSubmenuId.set(current.id)
                return
              }
              p.switchMenu?.(1)
            } else if (e.key === 'ArrowLeft') {
              if (openSubmenuId()) {
                const restoreId = openSubmenuId()
                openSubmenuId.set(null)
                if (restoreId) rowRefs.get(restoreId)?.focus()
                return
              }
              p.switchMenu?.(-1)
            } else {
              openSubmenuId.set(null)
              group.move(e.key)
            }
          }}
        >
          <Scroll style={{ maxHeight: 680 }}>
            <If when={p.header}>
              {(header) => (
                <View
                  style={{
                    paddingHorizontal: 9,
                    paddingTop: 5,
                    paddingBottom: 7,
                    marginBottom: 4,
                    borderBottomWidth: 1,
                    borderColor: token('border'),
                    gap: 2
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: token('foreground'), numberOfLines: 1 }}>
                    {header().title}
                  </Text>
                  <If when={header().subtitle}>
                    {(subtitle) => (
                      <Text
                        style={{
                          fontSize: 10,
                          color: token('muted-foreground'),
                          numberOfLines: 1,
                          textOverflow: 'ellipsis-start'
                        }}
                      >
                        {subtitle()}
                      </Text>
                    )}
                  </If>
                </View>
              )}
            </If>
            <Each of={items()} key={(item) => item.id}>
              {(item, i) => (
                <View>
                  <If when={item().separate}>
                    <View
                      style={{ height: 1, marginVertical: 4, marginHorizontal: 6, backgroundColor: token('border') }}
                    />
                  </If>
                  <View
                    ref={(r) => {
                      group.bind(i(), r)
                      if (r) rowRefs.set(item().id, r)
                    }}
                    onFocus={() => {
                      focusedIndex = i()
                      group.focus(i())
                    }}
                    onMouseEnter={() => {
                      const current = item()
                      if (current.submenu?.length && !current.disabled) {
                        cancelSubmenuClose()
                        openSubmenuByKeyboard.set(false)
                        openSubmenuId.set(current.id)
                      } else {
                        const openId = openSubmenuId()
                        if (openId) {
                          const openIndex = items().findIndex((row) => row.id === openId)
                          // 指针擦过紧邻子菜单入口的 ±1 行时保留 130ms 斜向移入缓冲；移到更远行则立即收起子菜单。
                          if (openIndex >= 0 && Math.abs(i() - openIndex) <= 1) {
                            scheduleSubmenuClose()
                          } else {
                            cancelSubmenuClose()
                            openSubmenuId.set(null)
                          }
                        }
                      }
                    }}
                    testID={item().id}
                    role={item().checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
                    disabled={!!item().disabled}
                    focusable={!item().disabled}
                    accessibilityState={{
                      checked: item().checked,
                      disabled: !!item().disabled,
                      expanded: item().submenu?.length ? openSubmenuId() === item().id : undefined
                    }}
                    accessibilityLabel={item().label}
                    class="flex-row items-center"
                    style={{
                      gap: 7,
                      height: 30,
                      paddingHorizontal: 9,
                      borderRadius: 3,
                      backgroundColor: openSubmenuId() === item().id ? token('accent') : 'transparent',
                      opacity: item().disabled ? 0.48 : 1
                    }}
                    hoverStyle={{ backgroundColor: token('accent') }}
                    focusVisibleStyle={{ backgroundColor: token('chosen') }}
                    onPress={() => {
                      const action = item()
                      if (action.disabled) return
                      cancelSubmenuClose()
                      if (action.submenu?.length) {
                        openSubmenuByKeyboard.set(false)
                        openSubmenuId.set(openSubmenuId() === action.id ? null : action.id)
                        return
                      }
                      p.close()
                      action.run()
                    }}
                  >
                    <If when={items().some((row) => row.icon)}>
                      <View style={{ width: 15, alignItems: 'center', justifyContent: 'center' }}>
                        <If when={item().icon}>
                          {(icon) => <Icon name={icon()} tone={item().danger ? 'destructive' : 'soft'} />}
                        </If>
                      </View>
                    </If>
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 12,
                        color: token(item().danger ? 'destructive' : 'foreground'),
                        numberOfLines: 1
                      }}
                    >
                      {item().label}
                    </Text>
                    <If when={item().detail}>
                      {(detail) => (
                        <Text style={{ fontSize: 10, color: token('muted-foreground'), fontFamily: 'monospace' }}>
                          {detail()}
                        </Text>
                      )}
                    </If>
                    <If when={item().checked}>
                      <Icon name="check" tone="brand" size={14} />
                    </If>
                    <If when={item().submenu?.length}>
                      <Icon name="chevron-right" tone="muted-foreground" size={13} />
                    </If>
                  </View>
                </View>
              )}
            </Each>
            {p.children}
          </Scroll>
        </View>
        {/* 子菜单挂在父菜单 onKeyDown 容器之外作为兄弟节点，避免子菜单方向键冒泡到父菜单导致自身被立刻关闭。 */}
        <If when={activeSubmenu()}>
          {(sub) => (
            <SubmenuOverlay
              anchor={sub().anchor}
              items={sub().item.submenu ?? []}
              id={sub().item.id}
              width={p.width ?? 224}
              keyboard={openSubmenuByKeyboard()}
              onHoverEnter={cancelSubmenuClose}
              closeAll={p.close}
              closeSubmenu={() => {
                const restoreId = sub().item.id
                openSubmenuId.set(null)
                rowRefs.get(restoreId)?.focus()
              }}
            />
          )}
        </If>
      </View>
    </Overlay>
  )
}

export function Badge(p: { action: string }) {
  const role = (): 'add' | 'delete' | 'move' | 'copy' | 'modify' => {
    switch (p.action) {
      case 'add':
      case 'added':
        return 'add'
      case 'delete':
      case 'deleted':
        return 'delete'
      case 'move':
      case 'renamed':
        return 'move'
      case 'copy':
        return 'copy'
      default:
        return 'modify'
    }
  }
  const code = () => ({ add: 'A', modify: 'M', delete: 'D', move: 'R', copy: 'C' })[role()]
  const tone = () =>
    role() === 'add' ? 'success' : role() === 'delete' ? 'destructive' : role() === 'modify' ? 'alert' : 'brand'
  const surface = () =>
    role() === 'add' ? 'green' : role() === 'delete' ? 'red' : role() === 'modify' ? 'orange' : 'brandSurface'
  return (
    <View
      style={{
        width: 14,
        height: 15,
        backgroundColor: token(surface()),
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 2
      }}
    >
      <Text style={{ fontSize: 10, fontWeight: '600', color: token(tone()) }}>{code()}</Text>
    </View>
  )
}

/** 协作文件锁提示徽章：在本地更改、文件树与预览标题栏统一展示锁所有者与提示型协作说明。 */
export function LockBadge(p: { id: string; ui: UI; lock: FileLockInfo; compact?: boolean }) {
  const owner = () => p.lock.owner || p.ui.t('unidentifiedFileLockOwner')
  const tip = () => {
    const parts = [p.ui.t('collaborativeLockActive'), owner()]
    if (p.lock.lockedAt != null) parts.push(nativeTimestamp(p.lock.lockedAt))
    return `${parts.join(' · ')}\n${p.ui.t('collaborativeLockAdvisoryShort')}`
  }
  return (
    <View
      testID={p.id}
      class="gap-1 flex-row items-center"
      tooltip={<Hint text={tip()} />}
      style={{
        height: p.compact ? 17 : 19,
        paddingHorizontal: p.compact ? 5 : 6,
        borderRadius: 3,
        borderWidth: 1,
        borderColor: token('tag').slice(0, 7) + '66',
        backgroundColor: token('tagSurface'),
        flexShrink: 0,
        maxWidth: p.compact ? 112 : 180
      }}
    >
      <Icon name="lock-keyhole" size={10} tone="tag" />
      <Text
        style={{
          fontSize: 10,
          fontWeight: '600',
          color: token('tag'),
          numberOfLines: 1,
          textOverflow: 'ellipsis'
        }}
      >
        {owner()}
      </Text>
    </View>
  )
}
