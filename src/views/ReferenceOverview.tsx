import { View, Text, List, Scroll, computed, signal, token, type ViewRef } from 'nsh'

import { nativeTimestamp } from '../features/native-reader/layout'
import { compareEnglishNames } from '../shared/portable'
import type { LoreTag } from '../types'
import { Filter, Icon, Tool } from '../ui/Surface'
import { Action, Hint, Note, type UI } from '../ui/ui'

function formatTagTime(stamp: number | null | undefined) {
  if (stamp == null) return '—'
  const raw = nativeTimestamp(stamp)
  return raw.length >= 16 ? raw.slice(5, 16).replace('-', '/') : raw
}

const TAG_COLUMN_FLEX = [3, 2, 3, 2] as const

/** 标签表头与数据行共享列宽与分割线，以独立组件维持虚拟列表单元格复用。 */
function TagRowCells(p: { ui: UI; tag?: LoreTag }) {
  const { t } = p.ui
  return (
    <Each of={TAG_COLUMN_FLEX}>
      {(flex, i) => {
        const text = () => {
          const tag = p.tag
          if (!tag) return t((['tags', 'target', 'description', 'updated'] as const)[i()])
          const idx = i()
          if (idx === 0) return tag.name
          if (idx === 1) return tag.branch
          if (idx === 2) return tag.message || t('noTagDescription')
          return formatTagTime(tag.updatedAt)
        }
        return (
          <View
            class="px-2 justify-center"
            style={{
              flex: flex(),
              height: '100%',
              minWidth: 0,
              borderLeftWidth: i() === 0 ? 0 : 1,
              borderColor: token('border'),
              gap: 4
            }}
          >
            <Text
              style={{
                fontSize: p.tag ? 12 : 11,
                color: token(p.tag ? 'foreground' : 'muted-foreground'),
                fontWeight: p.tag && i() === 0 ? '600' : '400',
                numberOfLines: 1,
                textOverflow: 'ellipsis'
              }}
            >
              {text()}
            </Text>
            <If when={Boolean(p.tag) && i() < 2}>
              <Text
                style={{
                  fontSize: 10,
                  color: token('muted-foreground'),
                  fontFamily: i() === 1 ? 'monospace' : undefined,
                  numberOfLines: 1
                }}
              >
                {i() === 0 ? t('repositorySharedMetadata') : p.tag?.revision.slice(0, 8)}
              </Text>
            </If>
          </View>
        )
      }}
    </Each>
  )
}

/** 总览是临时的第四个工作区标签。浏览指针只更新检查器；检出需要双击或上下文菜单。 */
export function ReferenceOverview(p: { ui: UI; tags: boolean }) {
  const { desk, controller, t, state, word } = p.ui
  const search = signal(''),
    selected = signal('')
  const branchMenuAnchors = new Map<string, ViewRef>()
  const ws = computed(() => state().workspace)
  const visible = (name: string) => name.toLowerCase().includes(search().trim().toLowerCase())
  const visibleTag = (tag: LoreTag) => {
    const term = search().trim().toLowerCase()
    if (!term) return true
    return [tag.name, tag.branch, tag.message, tag.revision].some((text) => text.toLowerCase().includes(term))
  }
  const branches = computed(() =>
    [...(ws()?.branches ?? [])]
      .filter((b) => !b.archived && visible(b.name))
      .sort((a, b) => compareEnglishNames(a.name, b.name))
  )
  const tags = computed(() =>
    [...(ws()?.tags ?? [])].filter(visibleTag).sort((a, b) => compareEnglishNames(a.name, b.name))
  )
  const remoteByName = computed(() => {
    const map = new Map<string, { latest: string | null }>()
    for (const b of ws()?.branches ?? []) {
      if (!b.archived && b.remote) map.set(b.name, { latest: b.latest })
    }
    return map
  })
  function syncStatusText(b: { name: string; current: boolean; remote: boolean; latest: string | null }) {
    if (b.remote) return t('remotePointer')
    const data = ws()
    if (b.current) {
      const ahead = data?.ahead ?? 0
      const behind = data?.behind ?? 0
      if (ahead > 0 && behind > 0) return `↑${ahead} ↓${behind}`
      if (ahead > 0) return `↑${ahead}`
      if (behind > 0) return `↓${behind}`
      if (data?.remoteState === 'online') return t('synced')
      return t('workspaceAttached')
    }
    if (data?.remoteState !== 'online') return t('branchPointer')
    const remote = remoteByName().get(b.name)
    if (!remote) return t('localOnlyBranch')
    if (remote.latest && b.latest && remote.latest === b.latest) return t('synced')
    return t('branchPointer')
  }
  const current = () => ws()?.branches.find((b) => b.current && !b.archived)
  function locate(id: string, revision: string | null) {
    selected.set(id)
    if (!revision) return
    // 单击总览卡片仅更新检查器，不改写当前历史列表查询锚点，与 Tauri BranchOverview 一致。
    const entry = ws()?.entries.find((e) => e.revision === revision)
    if (entry) void controller.selectRevision(entry)
  }
  function add() {
    const data = ws()
    if (!data?.head) return
    if (p.tags) desk.form('lore_tag_create', { branch: data.branch, revision: data.head }, ['branch', 'revision'])
    else
      desk.form('lore_branch_create_from', { sourceBranch: data.branch, sourceRevision: data.head, branch: '' }, [
        'sourceBranch',
        'sourceRevision'
      ])
  }
  function branchColumn(remote: boolean) {
    const entries = computed(() => branches().filter((b) => b.remote === remote))
    const color = remote ? 'remote' : 'local'
    return (
      <View class="gap-2 flex-1">
        <View
          class="gap-1 flex-row items-center"
          style={{ height: 29, borderBottomWidth: 1, borderColor: token('border') }}
        >
          <Icon name={remote ? 'cloud' : 'git-branch'} tone={color} size={13} />
          <Text class="text-foreground text-xs font-semibold flex-1">
            {t(remote ? 'remoteBranches' : 'localBranches')}
          </Text>
          <Text style={{ fontSize: 10, color: token('muted-foreground') }}>
            {p.ui.count('visiblePointerCount', entries().length)}
          </Text>
        </View>
        <If when={!entries().length}>
          <Note text={t(remote ? 'noRemoteBranches' : 'noLocalBranches')} />
        </If>
        <Each of={entries()} key={(branch) => branch.id}>
          {(b) => (
            <View
              testID={'card-' + b().id}
              role="button"
              focusable
              accessibilityLabel={b().name}
              tooltip={<Hint text={b().name} />}
              style={{
                borderWidth: 1,
                borderColor: token('border'),
                borderLeftWidth: 3,
                borderLeftColor: token(color),
                height: 88,
                borderRadius: 4,
                paddingHorizontal: 10,
                paddingVertical: 7,
                gap: 4,
                backgroundColor: token(selected() === b().id || (!selected() && b().current) ? 'accent' : 'background')
              }}
              hoverStyle={{ backgroundColor: token('hover') }}
              focusVisibleStyle={{ borderColor: token('lineStrong') }}
              onContextMenu={(e) => {
                selected.set(b().id)
                desk.context({ branch: b() }, e.pagePosition)
              }}
              onPress={(e) => {
                locate(b().id, b().latest)
                if (e.clickCount === 2 && !b().current && !desk.status()?.conflict)
                  void desk.executeDirect('lore_branch_switch', { repositoryPath: desk.root(), branch: b().name })
              }}
            >
              <View class="gap-1 flex-row items-center">
                <Icon name={remote ? 'cloud' : 'git-branch'} tone={color} size={12} />
                <Text style={{ fontSize: 10, flex: 1, color: token('muted-foreground') }}>
                  {t(remote ? 'remote' : 'local')}
                </Text>
                <If when={b().current}>
                  <Text style={{ fontSize: 10, color: token('brand') }}>{t('current')}</Text>
                </If>
              </View>
              <Text class="text-foreground font-semibold text-xs" style={{ fontFamily: 'monospace', numberOfLines: 1 }}>
                {b().name}
              </Text>
              <Text style={{ fontSize: 11, color: token('muted-foreground') }}>{b().latest?.slice(0, 8) ?? '—'}</Text>
              <View class="flex-row items-center" style={{ borderTopWidth: 1, borderColor: token('lineSoft') }}>
                <Text style={{ fontSize: 10, flex: 1, color: token(b().current ? 'brand' : 'soft') }}>
                  {syncStatusText(b())}
                </Text>
                <Tool
                  id={'manage-' + b().id}
                  icon="ellipsis"
                  label={word('actions')}
                  size={12}
                  height={16}
                  bind={(r) => {
                    if (r) branchMenuAnchors.set(b().id, r)
                    else branchMenuAnchors.delete(b().id)
                  }}
                  onPress={() => desk.context({ branch: b() }, branchMenuAnchors.get(b().id), 'end')}
                />
              </View>
            </View>
          )}
        </Each>
      </View>
    )
  }
  return (
    <View class="flex-1">
      <View
        class="gap-2 px-3 flex-row items-center"
        style={{ height: 54, borderBottomWidth: 1, borderColor: token('border') }}
      >
        <Text class="text-foreground text-sm font-semibold">{t(p.tags ? 'tagList' : 'branchOverview')}</Text>
        <Filter
          id="refs-search"
          ui={p.ui}
          label={t(p.tags ? 'filterTags' : 'filterBranches')}
          value={search()}
          change={(v) => search.set(v)}
        />
        <Action id="refs-create" label={t(p.tags ? 'newTag' : 'newBranch')} disabled={!ws()?.head} onPress={add} />
      </View>
      <If
        when={p.tags}
        else={
          <If
            when={(ws()?.branches.filter((b) => !b.archived).length ?? 0) > 0}
            else={
              <View class="gap-3 p-6 flex-1 items-center justify-center">
                <Icon name="git-branch" size={26} tone="muted-foreground" />
                <Text class="text-muted-foreground text-xs">{t('thisRepositoryHasNoBranches')}</Text>
                <Action id="create-first-branch" primary label={t('newBranch')} disabled={!ws()?.head} onPress={add} />
              </View>
            }
          >
            <Scroll style={{ flex: 1 }} contentStyle={{ padding: 12, gap: 10 }}>
              <If when={current()}>
                {(b) => (
                  <View
                    class="gap-2 flex-row items-center"
                    style={{
                      borderRadius: 4,
                      borderWidth: 1,
                      borderColor: token('lineStrong'),
                      height: 70,
                      backgroundColor: token('secondary'),
                      padding: 10
                    }}
                  >
                    <Icon name="git-branch" size={22} tone="soft" />
                    <View class="gap-1 flex-1">
                      <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{t('current')}</Text>
                      <Text class="text-foreground font-semibold text-sm" style={{ numberOfLines: 1 }}>
                        {b().name}
                      </Text>
                      <Text class="text-muted-foreground text-xs" style={{ fontFamily: 'monospace' }}>
                        {b().latest ? p.ui.fmt('status.pointsToRevision', { id: b().latest!.slice(0, 8) }) : '—'}
                      </Text>
                    </View>
                    <View class="gap-1 flex-row items-center">
                      <Icon name="circle-check" size={13} tone="soft" />
                      <Text style={{ fontSize: 11, color: token('soft') }}>{t('workspaceAttached')}</Text>
                    </View>
                  </View>
                )}
              </If>
              <View class="gap-4 flex-row">
                {branchColumn(false)}
                {branchColumn(true)}
              </View>
            </Scroll>
          </If>
        }
      >
        <View
          class="flex-row"
          style={{ height: 30, borderBottomWidth: 1, borderColor: token('border'), backgroundColor: token('subtle') }}
        >
          <TagRowCells ui={p.ui} />
        </View>
        <If
          when={tags().length > 0}
          else={
            <View class="gap-3 p-6 flex-1 items-center justify-center">
              <Icon name="tags" size={26} tone="muted-foreground" />
              <Text class="text-muted-foreground text-xs">
                {t((ws()?.tags.length ?? 0) > 0 ? 'noMatchingTags' : 'thisRepositoryHasNoTags')}
              </Text>
              <If when={(ws()?.tags.length ?? 0) === 0}>
                <Action id="create-first-tag" primary label={t('newTag')} disabled={!ws()?.head} onPress={add} />
              </If>
            </View>
          }
        >
          <List
            testID="tag-table"
            style={{ flex: 1 }}
            each={tags()}
            keyExtractor={(tag) => tag.id}
            estimatedItemSize={52}
          >
            {(tag) => (
              <View
                testID={'overview-tag-' + tag().id}
                role="button"
                focusable
                accessibilityLabel={tag().name}
                tooltip={<Hint text={tag().name + ' · ' + tag().message} />}
                class="flex-row"
                style={{
                  height: 52,
                  borderBottomWidth: 1,
                  borderColor: token('border'),
                  backgroundColor: token(selected() === tag().id ? 'accent' : 'background')
                }}
                hoverStyle={{ backgroundColor: token('hover') }}
                focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
                onPress={(e) => {
                  locate(tag().id, tag().revision)
                  if (e.clickCount === 2) {
                    desk.activate('history')
                    if (!ws()?.entries.some((entry) => entry.revision === tag().revision)) {
                      void controller.browse(tag().revision)
                    }
                  }
                }}
                onContextMenu={(e) => {
                  selected.set(tag().id)
                  desk.context({ tag: tag() }, e.pagePosition)
                }}
              >
                <TagRowCells ui={p.ui} tag={tag()} />
              </View>
            )}
          </List>
        </If>
      </If>
    </View>
  )
}
