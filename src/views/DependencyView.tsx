import { Canvas, List, Text, Scroll, View, computed, signal, token, cleanup } from 'nsh'

import {
  layoutDependencyGraph,
  findDependencyCycle,
  dependencyPathLabel,
  dependencyPathDirectory
} from '../features/repository-tools/dependencyGraphModel'
import type { NativeCalls } from '../services/lore/nativeCalls'
import { Action, Hint, Note, type UI } from '../ui/ui'
import { useRead } from './Preview'

/** 直连边、反向查询和布局均使用共享模型。选择节点只筛选下方明细，不会修改仓库。 */
export function DependencyView(p: { ui: UI; args: NativeCalls['lore_file_dependency_list'] }) {
  const { ui, args } = p
  const { t, desk } = ui
  const selected = signal('')
  const zoom = signal(1)
  let live = true
  cleanup(() => {
    live = false
  })
  const result = useRead(
    () => args,
    (info) => ui.gateway.dependencies(info, () => live && desk.root() === info.repositoryPath)
  )
  const layout = computed(() => (result.value() ? layoutDependencyGraph(result.value()!) : null))
  const cycle = computed(() => findDependencyCycle(layout()?.edges ?? []))
  const links = computed(() =>
    (layout()?.edges ?? []).filter(
      (edge) => !selected() || edge.sourcePath === selected() || edge.dependencyPath === selected()
    )
  )
  return (
    <View class="gap-2 flex-1">
      <If when={result.loading()}>
        <Note text={t('loading')} />
      </If>
      <If when={result.error()}>
        <Note text={t('dependencyQueryFailed')} />
      </If>
      <If when={layout()}>
        {(plan) => (
          <View class="gap-2 flex-1">
            <View class="gap-2 flex-row items-center">
              <Text class="text-foreground text-xs flex-1" style={{ numberOfLines: 1 }}>
                {selected() || t(args.reverse ? 'reverseDependencyTraversal' : 'forwardDependencyTraversal')}
              </Text>
              <If when={result.value()?.truncated}>
                <Text class="text-muted-foreground text-xs">{ui.word('graphLimit')}</Text>
              </If>
              <Action
                id="graph-smaller"
                label="−"
                hint={t('zoomOut')}
                onPress={() => zoom.set(Math.max(0.65, zoom() - 0.1))}
              />
              <Action
                id="graph-scale"
                label={Math.round(zoom() * 100) + '%'}
                hint={t('dependencyGraphZoom')}
                onPress={() => zoom.set(1)}
              />
              <Action
                id="graph-larger"
                label="+"
                hint={t('zoomIn')}
                onPress={() => zoom.set(Math.min(2, zoom() + 0.1))}
              />
            </View>
            <If when={cycle()}>
              {(paths) => (
                <Text class="text-foreground text-xs" style={{ numberOfLines: 2 }}>
                  {t('dependencyCycleDetected') + ' · ' + paths().join(' → ')}
                </Text>
              )}
            </If>
            <Scroll style={{ flex: 1 }}>
              <Scroll horizontal>
                <View style={{ width: plan().width * zoom(), height: plan().height * zoom() }}>
                  <Canvas
                    testID="dependency-graph"
                    style={{
                      position: 'absolute',
                      left: 0,
                      top: 0,
                      width: plan().width * zoom(),
                      height: plan().height * zoom()
                    }}
                    draw={(ctx) => {
                      const scale = zoom()
                      const activePath = selected()
                      const focusColor = token('focus')
                      const mutedColor = token('muted-foreground')
                      for (const edge of plan().edges) {
                        const c = edge.curve
                        const ax = c[0] * scale
                        const ay = c[1] * scale
                        const bx = c[2] * scale
                        const by = c[3] * scale
                        const cx = c[4] * scale
                        const cy = c[5] * scale
                        const x = c[6] * scale
                        const y = c[7] * scale
                        const hit = activePath === edge.sourcePath || activePath === edge.dependencyPath
                        ctx.lineWidth = hit ? 2.5 : 1.4
                        ctx.strokeStyle = hit ? focusColor : mutedColor
                        ctx.beginPath()
                        ctx.moveTo(ax, ay)
                        ctx.bezierCurveTo(bx, by, cx, cy, x, y)
                        const sign = x > cx ? -1 : 1
                        ctx.moveTo(x + sign * 6, y - 4)
                        ctx.lineTo(x, y)
                        ctx.lineTo(x + sign * 6, y + 4)
                        ctx.stroke()
                      }
                    }}
                  />
                  <Each of={plan().nodes} key={(node) => node.path}>
                    {(node) => {
                      const isSelected = computed(() => selected() === node().path)
                      return (
                        <View
                          testID={'node-' + node().path}
                          role="button"
                          focusable
                          accessibilityLabel={node().path}
                          tooltip={<Hint text={node().path} />}
                          class="rounded-md px-2 justify-center border"
                          style={{
                            position: 'absolute',
                            left: node().x * zoom(),
                            top: node().y * zoom(),
                            width: node().width * zoom(),
                            height: node().height * zoom(),
                            backgroundColor: token(isSelected() ? 'accent' : 'card'),
                            borderColor: token(node().root ? 'focus' : 'border')
                          }}
                          focusVisibleStyle={{ borderColor: token('focus') }}
                          hoverStyle={{ backgroundColor: token('hover') }}
                          onPress={() => selected.set(isSelected() ? '' : node().path)}
                        >
                          <Text class="text-foreground text-xs" style={{ numberOfLines: 1 }}>
                            {dependencyPathLabel(node().path)}
                          </Text>
                          <Text class="text-muted-foreground" style={{ fontSize: 10, numberOfLines: 1 }}>
                            {dependencyPathDirectory(node().path)}
                          </Text>
                        </View>
                      )
                    }}
                  </Each>
                </View>
              </Scroll>
            </Scroll>
            <Text class="text-foreground text-xs">{t('dependencyGraphEdges') + ' · ' + links().length}</Text>
            <List each={links()} keyExtractor={(edge) => edge.id} estimatedItemSize={32} style={{ height: 124 }}>
              {(edge) => (
                <View class="gap-2 py-1 border-border flex-row items-center border-b">
                  <Text class="text-foreground text-xs flex-1" style={{ userSelect: 'text', numberOfLines: 1 }}>
                    {edge().sourcePath + ' → ' + edge().dependencyPath}
                  </Text>
                  <Text class="text-muted-foreground text-xs">{edge().tags.join(' · ')}</Text>
                  <If when={!args.revision}>
                    <Action
                      id={'remove-' + edge().id}
                      label={t('removeDependency')}
                      onPress={() =>
                        void desk.execute('lore_file_dependency_remove', {
                          repositoryPath: args.repositoryPath,
                          sourcePath: edge().sourcePath,
                          dependencyPath: edge().dependencyPath,
                          tags: edge().tags
                        })
                      }
                    />
                  </If>
                </View>
              )}
            </List>
          </View>
        )}
      </If>
    </View>
  )
}
