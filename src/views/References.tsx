import { List, View, Text, batch, computed, signal, token, type ListRef } from 'nsh'

import { buildSidebarPathTree, type SidebarPathTreeNode } from '../shared/portable'
import type { NativeReaderBranch, LoreTag } from '../types'
import { Icon, Tool, Filter, Count } from '../ui/Surface'
import { Hint, Note, type UI } from '../ui/ui'

type Pointer = { id: string; name: string; revision: string | null; branch?: NativeReaderBranch; tag?: LoreTag }
type Row = {
  id: string
  title: string
  level: number
  type: 'group' | 'section' | 'folder' | 'target'
  open: boolean
  pointer?: Pointer
  empty?: boolean
}

/** 固定树和下拉共用同一投影。目录、标签和同名本地/远端分支拥有不同的标识。
 * 展开操作只改变目录可见性；单击定位与需要确认的检出严格分开。 */
export function References(p: { ui: UI; popup?: boolean; dismiss?: () => void }) {
  const { controller, t, state, desk } = p.ui
  const ws = computed(() => state().workspace)
  const mode = signal<'branches' | 'tags'>('branches')
  const query = signal('')
  const filters = signal({ branches: '', tags: '' })
  function switchTab(next: 'branches' | 'tags') {
    if (next === mode()) return
    batch(() => {
      const nextFilters = { ...filters(), [mode()]: query() }
      filters.set(nextFilters)
      mode.set(next)
      query.set(nextFilters[next])
    })
  }
  const selected = signal('')
  const collapsed = signal(new Set(p.popup ? ['archive'] : ['remote', 'archive']))
  const focus = signal('')
  const list = signal<ListRef | null>(null)
  const searchTerm = computed(() => query().trim().toLowerCase())
  function matchesPointer(v: Pointer, term: string): boolean {
    if (!term) return true
    if (v.name.toLowerCase().includes(term)) return true
    if (v.revision?.toLowerCase().includes(term)) return true
    if (v.tag) {
      return v.tag.branch.toLowerCase().includes(term) || v.tag.message.toLowerCase().includes(term)
    }
    return false
  }
  // 将分支树与标签树拆分为按需惰性派生：下拉弹层切到分支页签或侧栏收起标签组时不构建未展示的树。
  const branchesTree = computed(() => {
    const data = ws()
    if (!data) return null
    const term = searchTerm()
    const branches = data.branches
      .map((branch) => ({ id: branch.id, name: branch.name, revision: branch.latest, branch }))
      .filter((v) => matchesPointer(v, term))
    return (['local', 'remote', 'archive'] as const).map((section) => {
      const entries = branches.filter(({ branch: b }) =>
        section === 'archive' ? b.archived && !b.remote : !b.archived && b.remote === (section === 'remote')
      )
      return {
        section,
        count: entries.length,
        nodes: buildSidebarPathTree(
          entries,
          (v) => v.name,
          (v) => v.id
        )
      }
    })
  })
  const tagsTree = computed(() => {
    const data = ws()
    if (!data) return null
    const term = searchTerm()
    const tags = data.tags
      .map((tag) => ({ id: 'tag:' + tag.id, name: tag.name, revision: tag.revision, tag }))
      .filter((v) => matchesPointer(v, term))
    return buildSidebarPathTree(
      tags,
      (v) => v.name,
      (v) => v.id
    )
  })
  const items = computed(() => {
    const rows: Row[] = []
    if (!ws()) return rows
    const term = searchTerm()
    const folded = collapsed()
    const open = (id: string) => (term ? true : !folded.has(id))
    function directory(group: string, nodes: SidebarPathTreeNode<Pointer>[], level: number) {
      for (const node of nodes) {
        if (node.kind === 'folder') {
          const id = group + '/folder/' + node.path
          rows.push({ id, title: node.name, level, type: 'folder', open: open(id) })
          if (open(id)) directory(group, node.children, level + 1)
        } else rows.push({ id: node.id, title: node.name, level, type: 'target', pointer: node.item, open: false })
      }
    }
    if (!p.popup) rows.push({ id: 'branches', title: t('branches'), type: 'group', level: 0, open: open('branches') })
    if ((!p.popup || mode() === 'branches') && open('branches')) {
      for (const { section, count, nodes } of branchesTree() ?? []) {
        if (term && !count) continue
        rows.push({
          id: section,
          title: t(section === 'local' ? 'local' : section === 'remote' ? 'remote' : 'archivedBranches'),
          level: 1,
          type: 'section',
          open: count > 0 && open(section),
          empty: !count
        })
        if (open(section)) directory(section, nodes, 1)
      }
    }
    if (!p.popup) rows.push({ id: 'tags', title: t('tags'), level: 0, type: 'group', open: open('tags') })
    if ((!p.popup || mode() === 'tags') && open('tags')) directory('tags', tagsTree() ?? [], 1)
    return rows
  })
  const match = (row: Row) => {
    const v = row.pointer
    if (!v) return false
    return selected() === row.id || (!selected() && !!v.branch?.current)
  }
  function toggle(id: string) {
    const next = new Set(collapsed())
    if (next.has(id)) next.delete(id)
    else next.add(id)
    collapsed.set(next)
  }
  function context(row: Row, point: { x: number; y: number }) {
    if (!row.pointer) return
    selected.set(row.id)
    p.dismiss?.()
    desk.context({ tag: row.pointer.tag, branch: row.pointer.branch }, point)
  }
  function locate(row: Row) {
    const target = row.pointer
    if (!target?.revision) return
    selected.set(target.id)
    const entry = ws()?.entries.find((item) => item.revision === target.revision)
    p.dismiss?.()
    desk.activate('history')
    if (entry) void controller.selectRevision(entry)
    else void controller.browse(target.revision)
  }
  function choose(row: Row, double = false) {
    focus.set(row.id)
    const target = row.pointer
    if (!target) {
      if (!row.empty) toggle(row.id)
      return
    }
    selected.set(target.id)
    const b = target.branch
    if (double && b && !b.archived && !b.current && !desk.status()?.conflict) {
      p.dismiss?.()
      void desk.executeDirect('lore_branch_switch', { repositoryPath: desk.root(), branch: b.name })
      return
    }
    // 弹出式下拉菜单中单击仅选中分支以便双击检出；点击行尾定位按钮或固定侧栏单击才跳转历史。
    if (p.popup && !double && b) return
    locate(row)
  }
  function add(tag: boolean) {
    const data = ws()
    if (!data?.head) return
    p.dismiss?.()
    if (tag) desk.form('lore_tag_create', { revision: data.head, branch: data.branch }, ['revision', 'branch'])
    else
      desk.form('lore_branch_create_from', { sourceRevision: data.head, sourceBranch: data.branch, branch: '' }, [
        'sourceRevision',
        'sourceBranch'
      ])
  }
  function keypress(key: string) {
    const rows = items(),
      i = rows.findIndex((row) => row.id === focus())
    const next =
      key === 'ArrowDown'
        ? i + 1
        : key === 'ArrowUp'
          ? i - 1
          : key === 'Home'
            ? 0
            : key === 'End'
              ? rows.length - 1
              : -1
    if (rows[next]) {
      focus.set(rows[next].id)
      list()?.scrollToIndex({ index: next, viewPosition: 0.5, animated: false })
    } else if (rows[i]) {
      const row = rows[i]
      if (key === 'Enter') choose(row)
      if (!row.pointer && ((key === 'ArrowRight' && !row.open) || (key === 'ArrowLeft' && row.open))) toggle(row.id)
    }
  }
  return (
    <View
      testID={p.popup ? 'floating-references' : 'pinned-references'}
      class="flex-1"
      style={{ backgroundColor: token(p.popup ? 'sheet' : 'background') }}
    >
      <If
        when={p.popup}
        else={
          <View
            class="gap-1 flex-row items-center"
            style={{
              height: 36,
              paddingHorizontal: 5,
              backgroundColor: token('chrome'),
              borderBottomWidth: 1,
              borderColor: token('border')
            }}
          >
            <Filter
              ui={p.ui}
              id="pointer-filter"
              label={t('filterBranchesAndTags')}
              value={query()}
              auto={p.popup}
              change={(value) => {
                query.set(value)
              }}
            />
            <Tool
              id="sidebar-pin"
              label={t(p.popup ? 'pinBranchSidebar' : 'hideBranchSidebar')}
              icon={p.popup ? 'pin' : 'panel-left-close'}
              onPress={() => {
                p.dismiss?.()
                controller.configure({ sidebar: !!p.popup })
              }}
            />
          </View>
        }
      >
        <View
          class="flex-row items-center"
          role="tablist"
          style={{
            height: 34,
            backgroundColor: token('background'),
            borderBottomWidth: 1,
            borderColor: token('border')
          }}
          captureKeys={['ArrowRight', 'ArrowLeft', 'Home', 'End']}
          onKeyDown={(e) => {
            if (['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key))
              switchTab(e.key === 'Home' || (e.key !== 'End' && mode() === 'tags') ? 'branches' : 'tags')
          }}
        >
          <Each of={['branches', 'tags'] as const}>
            {(id) => (
              <View
                testID={'picker-' + id()}
                role="tab"
                focusable
                onPress={() => switchTab(id())}
                accessibilityState={{ selected: mode() === id() }}
                class="gap-2 flex-1 flex-row items-center justify-center"
                style={{
                  height: 34,
                  borderBottomWidth: 2,
                  borderColor: mode() === id() ? token('primary') : 'transparent'
                }}
                hoverStyle={{ backgroundColor: token('hover') }}
                focusVisibleStyle={{ backgroundColor: token('chosen') }}
              >
                <Icon name={id() === 'branches' ? 'git-branch' : 'tags'} size={13} />
                <Text style={{ fontSize: 12, color: token(mode() === id() ? 'foreground' : 'muted-foreground') }}>
                  {t(id())}
                </Text>
                <If when={id() === 'branches'}>
                  <Count value={ws()?.branches.filter((b) => !b.archived).length ?? 0} />
                </If>
              </View>
            )}
          </Each>
          <Tool
            id="picker-pin"
            icon="panel-left"
            width={36}
            label={t('pinBranchSidebar')}
            onPress={() => {
              p.dismiss?.()
              controller.configure({ sidebar: true })
            }}
          />
        </View>
        <View
          class="gap-2 px-2 flex-row items-center"
          style={{ height: 47, borderBottomWidth: 1, borderColor: token('border') }}
        >
          <Filter
            id="pointer-filter"
            ui={p.ui}
            label={t(mode() === 'branches' ? 'filterBranches' : 'filterTags')}
            auto
            value={query()}
            change={(v) => {
              query.set(v)
            }}
          />
          <Tool
            id="picker-overview"
            icon="list-tree"
            label={t(mode() === 'branches' ? 'branchOverview' : 'tagList')}
            onPress={() => {
              p.dismiss?.()
              desk.showOverview(mode() === 'branches' ? 'allBranches' : 'allTags')
            }}
          />
          <View
            testID="picker-add"
            role="button"
            focusable
            class="gap-1 px-2 flex-row items-center"
            style={{ height: 30, borderRadius: 3, borderWidth: 1, borderColor: token('lineStrong') }}
            hoverStyle={{ borderColor: token('focus') }}
            onPress={() => add(mode() === 'tags')}
            disabled={!ws()?.head}
          >
            <Icon name="plus" size={12} />
            <Text class="text-foreground text-xs">{t(mode() === 'tags' ? 'newTag' : 'newBranch')}</Text>
          </View>
        </View>
      </If>
      <List
        testID="references"
        ref={(node) => list.set(node)}
        each={items()}
        keyExtractor={(row) => row.id}
        estimatedItemSize={25}
        style={{ flex: 1, paddingTop: 6 }}
        accessibilityLabel={t('branchTagSidebar')}
        focusable
        captureKeys={['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowLeft', 'ArrowRight', 'Enter']}
        onKeyDown={(e) => keypress(e.key)}
      >
        {(row) => {
          const isMatched = computed(() => match(row()))
          const isFocused = computed(() => focus() === row().id)
          return (
            <View
              class="flex-row items-center"
              style={{
                height: row().type === 'group' ? 29 : 25,
                marginHorizontal: 5,
                backgroundColor: isMatched() ? token('chosen') : 'transparent',
                borderRadius: 2
              }}
            >
              <View
                testID={'reference-' + row().id}
                role="button"
                focusable
                disabled={row().empty}
                accessibilityState={row().pointer ? { selected: isMatched() } : { expanded: row().open }}
                accessibilityLabel={row().pointer?.name ?? row().title}
                class="flex-1 flex-row items-center"
                style={{
                  height: '100%',
                  paddingLeft: 4 + row().level * 12,
                  gap: 4,
                  borderLeftWidth: 2,
                  borderColor: isMatched() ? token('primary') : 'transparent',
                  opacity: row().empty ? 0.62 : 1,
                  backgroundColor: isFocused() ? token('hover') : 'transparent'
                }}
                hoverStyle={{ backgroundColor: token(isMatched() ? 'chosen' : 'hover') }}
                focusVisibleStyle={{ borderColor: token('focus') }}
                onPress={(e) => choose(row(), e.clickCount === 2)}
                onContextMenu={(e) => context(row(), e.pagePosition)}
                tooltip={<Hint text={row().pointer?.name ?? row().title} />}
              >
                <If when={row().type !== 'target'}>
                  <Icon name={row().open ? 'chevron-down' : 'chevron-right'} size={11} tone="muted-foreground" />
                </If>
                <If when={row().type === 'folder'}>
                  <Icon name={row().open ? 'folder-open' : 'folder'} size={13} tone="muted-foreground" />
                </If>
                <If when={row().pointer}>
                  {(pointer) => (
                    <View style={{ marginLeft: 8 }}>
                      <Icon
                        size={13}
                        name={pointer().tag ? 'tag' : pointer().branch?.archived ? 'archive' : 'git-branch'}
                        tone={
                          pointer().tag
                            ? 'tag'
                            : pointer().branch?.remote
                              ? 'remote'
                              : pointer().branch?.archived
                                ? 'faint'
                                : 'local'
                        }
                      />
                    </View>
                  )}
                </If>
                <Text
                  style={{
                    fontSize: row().type === 'section' ? 11 : 12,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                    flex: 1,
                    fontWeight: isMatched() ? '600' : '400',
                    color: token(
                      row().type === 'target' ? 'foreground' : row().type === 'section' ? 'muted-foreground' : 'soft'
                    )
                  }}
                >
                  {row().title}
                </Text>
                <If when={row().pointer?.branch?.current}>
                  <Icon name="circle-dot" tone="brand" size={11} />
                  <If when={ws()?.ahead}>
                    {(n) => <Text style={{ fontSize: 10, color: token('brand'), marginRight: 4 }}>{'↑' + n()}</Text>}
                  </If>
                  <If when={ws()?.behind}>
                    {(n) => <Text style={{ fontSize: 10, color: token('alert'), marginRight: 4 }}>{'↓' + n()}</Text>}
                  </If>
                </If>
                <If when={p.popup && row().pointer?.revision}>
                  <Text
                    style={{
                      fontFamily: 'monospace',
                      fontSize: 10,
                      color: token('muted-foreground'),
                      width: 66,
                      textAlign: 'right',
                      marginRight: 2
                    }}
                  >
                    {row().pointer?.revision?.slice(0, 8)}
                  </Text>
                </If>
              </View>
              <If when={p.popup && row().pointer?.revision}>
                <Tool
                  id={'locate-' + row().id}
                  label={t('locateRevisionInHistory')}
                  icon="history"
                  size={12}
                  width={22}
                  height={22}
                  onPress={() => locate(row())}
                />
              </If>
              <If when={row().type === 'group'}>
                <Tool
                  id={row().id === 'tags' ? 'add-tag' : 'add-branch'}
                  label={t(row().id === 'tags' ? 'newTag_2' : 'newBranch_2')}
                  icon="plus"
                  disabled={!ws()?.head}
                  onPress={() => add(row().id === 'tags')}
                />
                <Tool
                  id={row().id === 'tags' ? 'all-tags' : 'all-branches'}
                  label={t(row().id === 'tags' ? 'tagList' : 'branchOverview')}
                  icon="list-tree"
                  onPress={() => {
                    p.dismiss?.()
                    desk.showOverview(row().id === 'tags' ? 'allTags' : 'allBranches')
                  }}
                />
              </If>
            </View>
          )
        }}
      </List>
      <If when={query() && !items().some((r) => r.pointer)}>
        <Note text={t('nativeNoMatches')} />
      </If>
    </View>
  )
}
