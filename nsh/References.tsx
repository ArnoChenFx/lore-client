import { View, Text, computed, signal, token } from 'nsh'
import { Input, Tree, type TreeItem } from 'nsh/base'

import { buildSidebarPathTree, type SidebarPathTreeNode } from '../src/shared/portable'
import { Action, Note, TreeRow, type UI, type Label } from './ui'

type Pointer = { id: string; name: string; revision: string | null; current: boolean }

/** 前缀区分同名分支、标签和目录，目录不能作为修订目标。单击定位精确修订，双击只允许检出活动的本地分支。 */
export function References(props: { ui: UI }) {
  const ui = props.ui
  const { controller, t, state } = ui
  const workspace = computed(() => state().workspace)
  const query = signal('')
  const selected = signal<string | null>(null)
  const expanded = signal<string[] | null>(null)
  const table = computed(() => {
    const ws = workspace()
    const map = new Map<string, Pointer>()
    const groups: TreeItem[] = []
    const expanded: string[] = []
    function add(name: Label, values: Pointer[]) {
      const items = values.filter((v) => v.name.toLowerCase().includes(query().trim().toLowerCase()))
      if (!items.length) return
      function project(nodes: SidebarPathTreeNode<Pointer>[]): TreeItem[] {
        return nodes.map((node) => {
          if (node.kind === 'folder') {
            const id = name + '/folder/' + node.path
            expanded.push(id)
            return { id, label: node.name, children: project(node.children) }
          }
          const pointer = node.item
          map.set(pointer.id, pointer)
          return { id: pointer.id, label: (pointer.current ? '● ' : '') + node.name, disabled: !pointer.revision }
        })
      }
      expanded.push(name)
      groups.push({
        id: name,
        label: t(name),
        children: project(
          buildSidebarPathTree(
            items,
            (v) => v.name,
            (v) => v.id
          )
        )
      })
    }
    if (ws) {
      const pointers = ws.branches.map((b) => ({ ...b, revision: b.latest }))
      add(
        'localBranches',
        pointers.filter((b) => !b.remote && !b.archived)
      )
      add(
        'remoteBranches',
        pointers.filter((b) => b.remote && !b.archived)
      )
      add(
        'archivedBranches',
        pointers.filter((b) => b.archived && !b.remote)
      )
      add(
        'tags',
        ws.tags.map((tag) => ({ id: 'tag:' + tag.id, name: tag.name, revision: tag.revision, current: false }))
      )
    }
    return { groups, map, expanded }
  })
  const actions = (id: string) => {
    const ws = workspace()
    if (!ws) return
    const tag = ws.tags.find((t) => 'tag:' + t.id === id)
    const branch = ws.branches.find((b) => b.id === id)
    if (tag || branch) {
      selected.set(id)
      ui.desk.context({ tag, branch })
    }
  }
  const navigate = (id: string) => {
    const pointer = table().map.get(id)
    if (!pointer?.revision) return
    selected.set(id)
    void controller.browse(pointer.revision)
  }
  return (
    <View class="bg-card border-border border-r" style={{ flex: 1 }}>
      <View class="border-border px-3 justify-center border-b" style={{ height: 46 }}>
        <Text class="text-foreground font-semibold text-sm">{t('nativeReference')}</Text>
      </View>
      <View class="p-2 gap-2">
        <Input
          testID="pointer-filter"
          accessibilityLabel={t('filterBranchesAndTags')}
          value={query()}
          placeholder={t('filterBranchesAndTags')}
          onChange={(e) => query.set(e.value)}
          style={{
            height: 31,
            fontSize: 13,
            borderColor: token('border'),
            borderWidth: 1,
            borderRadius: 4,
            paddingHorizontal: 8,
            color: token('foreground')
          }}
          focusStyle={{ borderColor: token('focus') }}
        />
        <Action
          id="current-history"
          label={t('nativeCurrentHistory')}
          onPress={() => {
            selected.set(null)
            void controller.open(workspace()?.root ?? '')
          }}
          disabled={!!state().busy}
        />
      </View>
      <If when={table().groups.length === 0}>
        <Note text={t(query() ? 'nativeNoMatches' : 'nativeNoReferences')} />
      </If>
      <If when={selected()}>
        <View class="p-2">
          <Action id="ref-actions" label={ui.word('actions')} onPress={() => actions(selected() ?? '')} />
        </View>
      </If>
      <Tree
        testID="references"
        items={table().groups}
        expanded={expanded() ?? table().expanded}
        onExpandedChange={(e) => expanded.set(e.expanded)}
        renderItem={(entry) => (
          <View onContextMenu={() => actions(entry.id)}>
            <TreeRow
              entry={entry}
              reference
              expanded={(expanded() ?? table().expanded).includes(entry.id)}
              selected={selected() === entry.id}
            />
          </View>
        )}
        selected={selected()}
        onSelectedChange={(e) => navigate(e.selected)}
        onAction={(e) => {
          const b = workspace()?.branches.find((b) => b.id === e.id)
          if (b && !b.archived && !b.remote && !b.current)
            void ui.desk.execute('lore_branch_switch', { repositoryPath: ui.desk.root(), branch: b.name })
          else actions(e.id)
        }}
        accessibilityLabel={t('nativeReference')}
        style={{ flex: 1 }}
        itemStyle={{ fontSize: 13, color: token('foreground') }}
      />
    </View>
  )
}
