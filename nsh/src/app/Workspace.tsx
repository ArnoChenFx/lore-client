import { View, Text, token, computed, type ViewRef } from 'nsh'
import { ResizablePanel, ResizablePanelGroup } from 'nsh/base'

import { workspaceCenter, rail } from '../../../src/features/native-reader/layout'
import { Icon, Tool, Count, type Glyph } from '../ui/Surface'
import type { UI } from '../ui/ui'

/** 固定左树由工作区根节点持有。三个主视图只切换它右侧的内容，纵向分割线因此始终对齐。 */
const standard = ['browse', 'history', 'changes'] as const
type Tab = (typeof standard)[number] | 'allBranches' | 'allTags'
const icons = {
  browse: 'folder-tree',
  history: 'history',
  changes: 'file-stack',
  allBranches: 'git-branch',
  allTags: 'tags'
} satisfies Record<Tab, Glyph>
export function WorkspaceTabs(p: { ui: UI }) {
  const { desk, t, word } = p.ui
  const refs = new Map<Tab, ViewRef>()
  const views = computed<Tab[]>(() => (desk.overview() ? [...standard, desk.overview()!] : [...standard]))
  const current = () => desk.overview() ?? desk.tab()
  const label = (v: Tab) => (v === 'changes' ? t('changes') : word(v))
  const go = (v: Tab) => {
    if (v === 'allBranches' || v === 'allTags') desk.showOverview(v)
    else desk.activate(v)
  }
  function jump(key: string) {
    const tabs = views(),
      index = tabs.findIndex((v) => v === current())
    const n =
      key === 'Home'
        ? 0
        : key === 'End'
          ? tabs.length - 1
          : key === 'ArrowLeft'
            ? (index + tabs.length - 1) % tabs.length
            : key === 'ArrowRight'
              ? (index + 1) % tabs.length
              : -1
    if (tabs[n]) {
      const next = tabs[n]
      go(next)
      setTimeout(() => refs.get(next)?.focus(), 0)
    }
  }
  return (
    <View
      testID="view-tabs"
      role="tablist"
      captureKeys={['ArrowLeft', 'ArrowRight', 'Home', 'End']}
      onKeyDown={(e) => jump(e.key)}
      class="flex-row"
      style={{ height: 36, backgroundColor: token('subtle'), borderBottomWidth: 1, borderColor: token('border') }}
    >
      <Each of={views()}>
        {(v) => (
          <View
            ref={(r) => refs.set(v(), r)}
            testID={'view-' + v()}
            role="tab"
            accessibilityLabel={label(v())}
            focusable
            accessibilityState={{ selected: current() === v() }}
            class="gap-1 flex-1 flex-row items-center justify-center"
            style={{
              borderRightWidth: 1,
              borderColor: token('lineSoft'),
              backgroundColor: token(current() === v() ? 'background' : 'subtle')
            }}
            hoverStyle={{ backgroundColor: token('hover') }}
            focusVisibleStyle={{ borderColor: token('focus') }}
            onPress={() => go(v())}
          >
            <Icon name={icons[v()]} size={13} tone={current() === v() ? 'foreground' : 'muted-foreground'} />
            <Text
              style={{
                fontSize: 12,
                fontWeight: current() === v() ? '600' : '400',
                color: token(current() === v() ? 'foreground' : 'soft')
              }}
            >
              {label(v())}
            </Text>
            <If when={v() === 'changes' && !!desk.status()?.changes.length}>
              <Count value={desk.status()?.changes.length ?? 0} />
            </If>
            <If when={current() === v()}>
              <View
                style={{
                  position: 'absolute',
                  bottom: 0,
                  left: 0,
                  right: 0,
                  height: 2,
                  backgroundColor: token('primary')
                }}
              />
            </If>
          </View>
        )}
      </Each>
      <If when={desk.options().inspectorCollapsed}>
        <View class="px-2 justify-center">
          <Reveal ui={p.ui} />
        </View>
      </If>
    </View>
  )
}
export function Reveal(p: { ui: UI }) {
  const { desk, word } = p.ui
  const closed = () => !!desk.options().inspectorCollapsed
  return (
    <Tool
      id="toggle-inspector"
      label={word(closed() ? 'expandDetails' : 'collapseDetails')}
      selected={!closed()}
      icon={closed() ? 'panel-right-open' : 'panel-right-close'}
      onPress={() => desk.save({ inspectorCollapsed: !closed() })}
    />
  )
}
export function resetLayout(ui: UI) {
  ui.desk.flushLayout()
  ui.controller.configure({ sidebarWidth: rail.sidebar, inspectorWidth: rail.details, filesWidth: rail.files })
  ui.desk.save({
    primaryWidth: null,
    inspectorCollapsed: false,
    localChangesDiffVisible: true,
    revisionChangesDiffVisible: true,
    stageSplit: 0.58,
    localChangesCommitMessageHeight: 104,
    changesWidth: 385,
    browserWidth: 345
  })
}

/** 把宽度交还 NSH 处理鼠标拖动、键盘和双击复位；收起右面板不删除其首选宽度。 */
export function Split(p: { ui: UI; left: () => ReturnType<typeof View>; right: () => ReturnType<typeof View> }) {
  const { desk, state, t } = p.ui
  const preferred = () =>
    workspaceCenter(desk.width(), state().prefs.sidebar ? state().prefs.sidebarWidth : 0, desk.options().primaryWidth)
  return (
    <ResizablePanelGroup
      style={{ flex: 1 }}
      handleThumbStyle={{ display: 'none' }}
      handleAccessibilityLabel={t('resizeTheInspector')}
    >
      <ResizablePanel
        minSize={320}
        fixed={!desk.options().inspectorCollapsed}
        size={desk.options().inspectorCollapsed ? undefined : preferred()}
        class="border-border border-r"
        onResize={(e) => {
          if (!desk.options().inspectorCollapsed) desk.resize({ primaryWidth: e.size })
        }}
      >
        <View class="flex-1" testID="primary-panel">
          <WorkspaceTabs ui={p.ui} />
          {p.left()}
        </View>
      </ResizablePanel>
      <ResizablePanel minSize={350} visible={!desk.options().inspectorCollapsed}>
        <If when={!desk.options().inspectorCollapsed}>
          <View class="flex-1" testID="detail-panel">
            {p.right()}
          </View>
        </If>
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
