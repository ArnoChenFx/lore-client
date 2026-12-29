import { View, Scroll, Text, signal, token } from 'nsh'

import { RailButton } from '../ui/Surface'
import { Action, focusGroup, type UI } from '../ui/ui'
import { BranchSettings, Dependencies } from './Collaboration'
import { Diagnostics } from './Diagnostics'
import { Recovery, Metadata } from './Recovery'
import { RepositoryConfig, ViewRules } from './RepositoryConfig'
import { Resources, Locks, MaintenanceActions } from './Resources'

const pages = [
  ['config', 'configuration', 'settings-2', RepositoryConfig],
  ['viewRules', 'selectiveSyncView', 'sliders-horizontal', ViewRules],
  ['layers', 'layers', 'layers', ({ ui }: { ui: UI }) => <Resources ui={ui} layer />],
  ['links', 'links', 'link', ({ ui }: { ui: UI }) => <Resources ui={ui} layer={false} />],
  ['dependencies', 'dependencies', 'network', Dependencies],
  ['locks', 'collaborativeLocks', 'lock-keyhole', Locks],
  ['branchTools', 'branchCollaboration', 'cloud-cog', BranchSettings],
  ['revisionTools', 'revisionRecovery', 'history', Recovery],
  ['metadataTools', 'metadata', 'database', Metadata],
  ['instances', 'advancedDiagnostics', 'stethoscope', Diagnostics],
  ['maintenance', 'maintenance', 'shield-check', MaintenanceActions]
] as const

/** 当前分类只有一份挂载实例。面板切换、刷新或确认完成后重新从仓库读取。
 * 左侧保留独立滚动区域，小窗口中也能通过方向键、Home 和 End 访问全部分类。 */
export function RepositorySettings(p: { ui: UI; initial?: number }) {
  const { t, desk } = p.ui
  const active = signal(p.initial ?? 0)
  desk.toolIndex.set(p.initial ?? 0)
  const refresh = signal(0)
  const group = focusGroup(() => pages.length)
  function navigate(next: number) {
    if (!pages[next]) return
    active.set(next)
    desk.toolIndex.set(next)
  }
  function content(index: number) {
    const Page = pages[index][3]
    return <Page ui={p.ui} />
  }
  return (
    <View class="flex-1 flex-row">
      <View style={{ width: 190, backgroundColor: token('subtle'), borderRightWidth: 1, borderColor: token('border') }}>
        <View
          class="flex-1"
          role="tablist"
          accessibilityLabel={t('repositoryToolCategories')}
          captureKeys={['ArrowDown', 'ArrowUp', 'Home', 'End']}
          onKeyDown={(e) => {
            const next = group.move(e.key)
            if (next !== undefined) navigate(next)
          }}
        >
          <Scroll style={{ flex: 1 }} contentStyle={{ padding: 8, gap: 2 }}>
            <Each of={pages}>
              {(item, i) => (
                <RailButton
                  id={'tools-' + item()[0]}
                  icon={item()[2]}
                  label={t(item()[1])}
                  active={active() === i()}
                  bind={(r) => group.bind(i(), r)}
                  focus={() => group.focus(i())}
                  press={() => navigate(i())}
                />
              )}
            </Each>
          </Scroll>
        </View>
        <If when={[2, 3, 5].includes(active())}>
          <View class="p-2" style={{ borderTopWidth: 1, borderColor: token('border') }}>
            <Action
              id="repository-tools-refresh"
              label={t('refresh')}
              glyph="refresh-cw"
              disabled={!!desk.busy()}
              onPress={() => refresh.update((n) => n + 1)}
            />
          </View>
        </If>
      </View>
      <Each of={[{ index: active(), sequence: refresh(), root: desk.root() }]} key={(item) => JSON.stringify(item)}>
        {(item) => (
          <Scroll
            style={{ flex: 1 }}
            testID={'tool-page-' + pages[item().index][0]}
            contentStyle={{ paddingHorizontal: 14, paddingVertical: 12, gap: 10 }}
          >
            <If when={desk.panelError()}>
              <Text style={{ fontSize: 12, color: token('destructive') }}>{p.ui.errorText()}</Text>
            </If>
            {content(item().index)}
          </Scroll>
        )}
      </Each>
    </View>
  )
}
