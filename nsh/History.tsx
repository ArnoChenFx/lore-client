import { List, Scroll, Text, View, computed, effect, signal, token, type ListRef, type ViewRef } from 'nsh'

import { nativeTimestamp } from '../src/features/native-reader/layout'
import { branchFor } from '../src/features/native-reader/navigation'
import { revisionsForLaneMode, branchPointersForLaneMode } from '../src/features/revision-inspector/revisionHistoryMode'
import {
  projectRevisionHistory,
  calculateRevisionGraphLayout,
  calculateFlatRevisionGraphLayout
} from '../src/shared/portable'
import { Author } from './Author'
import { Graph } from './Graph'
import { Menu, Tool, Icon, Filter, type Tone } from './Surface'
import { Hint, Note, scrollListItemIntoView, type UI } from './ui'

export function History(props: { ui: UI }) {
  const ui = props.ui
  const { state, controller, t } = ui
  const workspace = computed(() => state().workspace)
  const active = computed(() => state().revision?.revision)
  const query = signal('')
  const projection = computed(() => {
    const current = workspace()
    if (!current) return null
    const labels = new Map<string, typeof current.tags>()
    for (const tag of current.tags) {
      const names = labels.get(tag.revision) ?? []
      names.push(tag)
      labels.set(tag.revision, names)
    }
    // 索引按已加载历史重建，普通点选只检查目标是否属于第一父集合，避免重复投影整段历史。
    const repo = { branch: current.branch, revision: current.head ?? '' }
    const branches = current.branches.map((b) => ({ ...b, latest: b.latest ?? undefined }))
    const revisions = projectRevisionHistory(current.entries, repo, current.branches)
    const all = revisions.map((revision, i) => ({
      entry: current.entries[i],
      revision,
      tags: labels.get(revision.id) ?? []
    }))
    if (!ui.desk.options().flatHistory) return { all, flat: null }
    const firstParents = new Set(revisionsForLaneMode(revisions, repo, branches, 'flat').map((r) => r.id))
    const flat = all
      .filter((item) => firstParents.has(item.revision.id))
      .map((item) => ({
        ...item,
        revision: {
          ...item.revision,
          branchPointers: branchPointersForLaneMode(item.revision.branchPointers, repo, branches, 'flat')
        }
      }))
    return { all, flat, firstParents }
  })
  // 用户显式定位到合并来源时，不能把被平铺隐藏的目标冒充为第一行。
  const isFlat = computed(() => {
    const id = active(),
      model = projection()
    return !!model?.flat && (!id || !!model.firstParents?.has(id))
  })
  const rows = computed(() => (isFlat() ? (projection()?.flat ?? []) : (projection()?.all ?? [])))
  // 筛选只限制已有历史。图谱按显示序列的真实 parentIds 重新计算，禁止按分支名猜连线。
  const filtered = computed(() => {
    const term = query().trim().toLowerCase()
    const data = term
      ? rows().filter(({ entry, tags, revision }) =>
          [
            entry.revision,
            entry.message,
            entry.authorIdentity,
            ...tags.map((tag) => tag.name),
            ...revision.branchPointers.map((b) => b.name)
          ].some((text) => text.toLowerCase().includes(term))
        )
      : rows()
    const graph = (isFlat() ? calculateFlatRevisionGraphLayout : calculateRevisionGraphLayout)(
      data.map((r) => r.revision)
    )
    return data.map((item, i) => ({ ...item, layout: graph.rows[i], lanes: graph.laneCount }))
  })
  const list = signal<ListRef | null>(null)
  const rowRefs = new Map<string, ViewRef>()
  effect(() => {
    const id = active()
    const data = filtered()
    const index = data.findIndex((item) => item.entry.revision === id)
    if (index >= 0) void scrollListItemIntoView(list(), id ? rowRefs.get(id) : undefined, index, 0.4)
  })
  function navigate(key: string) {
    const data = filtered()
    if (data.length === 0) return
    const index = data.findIndex((item) => item.entry.revision === active())
    const next =
      key === 'Home'
        ? 0
        : key === 'End'
          ? data.length - 1
          : key === 'ArrowUp'
            ? Math.max(index - 1, 0)
            : key === 'ArrowDown'
              ? Math.min(index + 1, data.length - 1)
              : -1
    if (next >= 0) void controller.selectRevision(data[next].entry)
  }
  const now = ui.desk.now
  function relative(stamp: number | null) {
    if (stamp === null) return t('unknownTime')
    const minutes = Math.max(0, Math.floor((now() - stamp) / 60000))
    return !minutes
      ? ui.justNow()
      : minutes < 60
        ? ui.count('minutesAgo', minutes)
        : minutes < 1440
          ? ui.count('hoursAgo', Math.floor(minutes / 60))
          : ui.count('daysAgo', Math.floor(minutes / 1440))
  }
  const width = signal(720)
  const authorWidth = () => Math.min(168, Math.max(73, Math.round(width() * 0.125)))
  const timeWidth = () => (width() > 760 ? 97 : 81)
  const columns = signal(false)
  const anchor = signal<ViewRef | null>(null)
  const caption = (name: string, email?: string) =>
    name && email && name !== email ? name + ' <' + email + '>' : name || email || t('unknownAuthor')
  const showAuthor = () => !ui.desk.options().hideAuthor
  const showTime = () => !ui.desk.options().hideTime
  function badge(
    label: string,
    kind: 'head' | 'local' | 'remote' | 'tag',
    id: string,
    menu: (at: { x: number; y: number }) => void
  ) {
    const tone: Tone = kind === 'head' ? 'brand' : kind
    const surface: Tone =
      kind === 'head'
        ? 'brandSurface'
        : kind === 'local'
          ? 'localSurface'
          : kind === 'tag'
            ? 'tagSurface'
            : 'remoteSurface'
    return (
      <View
        testID={id}
        tooltip={<Hint text={label} />}
        onContextMenu={(e) => menu(e.pagePosition)}
        style={{
          borderRadius: 2,
          borderWidth: 1,
          borderColor: token(tone).slice(0, 7) + '80',
          height: 16,
          paddingHorizontal: 4,
          justifyContent: 'center',
          backgroundColor: token(surface)
        }}
      >
        <Text
          style={{
            numberOfLines: 1,
            maxWidth: width() < 570 ? 79 : 127,
            fontSize: 10,
            color: token(tone),
            fontFamily: 'monospace'
          }}
        >
          {label}
        </Text>
      </View>
    )
  }
  return (
    <View class="flex-1" onLayout={(e) => width.set(e.bounds.size.width)}>
      <View
        class="flex-row items-center"
        style={{
          height: 40,
          paddingHorizontal: 10,
          gap: 5,
          backgroundColor: token('subtle'),
          borderBottomWidth: 1,
          borderColor: token('border')
        }}
      >
        <Filter
          ui={ui}
          id="history-filter"
          label={t('filterRevisions')}
          value={query()}
          change={(value) => query.set(value)}
        />
        <Tool
          id="history-filter-options"
          icon="list-filter"
          label={ui.word('historyOptions')}
          onPress={() =>
            ui.desk.form('lore_revision_history', { branch: workspace()?.branch, limit: 100, onlyBranch: isFlat() })
          }
        />
        <Tool
          id="columns"
          icon="columns-3"
          label={ui.word('columnOptions')}
          expanded={columns()}
          bind={(r) => {
            anchor.set(r)
          }}
          onPress={() => columns.set(!columns())}
        />
        <If when={columns()}>
          <Menu
            id="column-menu"
            anchor={anchor()!}
            close={() => columns.set(false)}
            items={[
              {
                id: 'column-author',
                label: t('author'),
                checked: showAuthor(),
                run: () => ui.desk.save({ hideAuthor: showAuthor() })
              },
              {
                id: 'column-time',
                label: t('time'),
                checked: showTime(),
                run: () => ui.desk.save({ hideTime: showTime() })
              },
              {
                id: 'flat-history',
                label: t('revisionLaneFlat'),
                checked: ui.desk.options().flatHistory,
                run: () => ui.desk.save({ flatHistory: !ui.desk.options().flatHistory })
              }
            ]}
          />
        </If>
      </View>
      <View
        class="flex-row items-center"
        testID="history-heading"
        style={{ height: 25, borderBottomWidth: 1, borderColor: token('lineSoft') }}
      >
        <Text style={{ fontSize: 10, color: token('muted-foreground'), paddingLeft: 63, flex: 1 }}>
          {t('revision')}
        </Text>
        <If when={showAuthor()}>
          <Text style={{ fontSize: 10, color: token('muted-foreground'), width: authorWidth() }}>{t('author')}</Text>
        </If>
        <If when={showTime()}>
          <Text style={{ fontSize: 10, color: token('muted-foreground'), width: timeWidth() }}>{t('time')}</Text>
        </If>
      </View>
      <If when={!filtered().length}>
        <Note text={t(rows().length ? 'nativeNoMatches' : 'nativeEmptyHistory')} />
      </If>
      <List
        ref={(r) => {
          list.set(r)
        }}
        testID="history"
        each={filtered()}
        keyExtractor={(row) => row.entry.revision}
        estimatedItemSize={50}
        style={{ flex: 1 }}
        focusable
        onKeyDown={(e) => navigate(e.key)}
        accessibilityLabel={t('revisionHistory')}
      >
        {(row) => (
          <View
            ref={(ref) => rowRefs.set(row().entry.revision, ref)}
            class="flex-row items-center"
            testID={'revision-' + row().entry.revision}
            role="button"
            accessibilityLabel={row().entry.message || row().entry.revision}
            accessibilityState={{ selected: active() === row().entry.revision }}
            tooltip={<Hint text={row().entry.message + '\n' + row().entry.authorIdentity} />}
            style={{ height: 50, backgroundColor: token(row().entry.revision === active() ? 'accent' : 'background') }}
            hoverStyle={{ backgroundColor: token('hover') }}
            onContextMenu={(e) => {
              void controller.selectRevision(row().entry)
              ui.desk.context({ revision: row().entry }, e.pagePosition)
            }}
            onPress={(e) => {
              const ws = workspace()
              if (!ws) return
              if (e.clickCount === 2) {
                if (ui.desk.status()?.conflict) return
                const branch = branchFor(row().entry, ws.branches, ws.entries)
                ui.desk.form(
                  'lore_revision_checkout',
                  { revision: row().entry.revision, branch },
                  branch ? ['revision', 'branch'] : ['revision']
                )
              } else void controller.selectRevision(row().entry)
            }}
          >
            <Graph
              row={row().layout}
              lanes={row().lanes}
              height={50}
              head={row().entry.revision === workspace()?.head}
            />
            <View style={{ flex: 1, minWidth: 0, gap: 3, paddingRight: 6, overflow: 'hidden' }}>
              <View class="gap-1 flex-row items-center">
                <If when={row().revision.parentCount > 1}>
                  <Icon name="git-merge" tone="tag" size={12} />
                </If>
                <Text
                  style={{
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                    fontSize: 12,
                    color: token('foreground'),
                    flex: 1
                  }}
                >
                  {row().entry.message.split('\n')[0] || t('nativeNoMessage')}
                </Text>
              </View>
              <View class="flex-row items-center" style={{ gap: 5, height: 16 }}>
                <Text style={{ fontFamily: 'monospace', fontSize: 10, color: token('muted-foreground') }}>
                  {row().revision.shortId}
                </Text>
                <Scroll
                  horizontal
                  style={{ flex: 1, height: 16 }}
                  contentStyle={{ flexDirection: 'row', gap: 4, alignItems: 'center' }}
                >
                  <Each of={row().revision.branchPointers} key={(pointer) => pointer.id}>
                    {(b) =>
                      badge(b().name, b().kind, 'pointer-' + b().id, (at) => {
                        // 上下文菜单只绑定精确指针，不能把标签右击冒泡给修订。
                        const branch = workspace()?.branches.find((item) => item.id === b().id)
                        ui.desk.context(branch ? { branch } : { revision: row().entry }, at)
                      })
                    }
                  </Each>
                  <Each of={row().tags} key={(tag) => tag.id}>
                    {(tag) =>
                      badge(tag().name, 'tag', 'tag-' + tag().name, (at) => ui.desk.context({ tag: tag() }, at))
                    }
                  </Each>
                </Scroll>
              </View>
            </View>
            <If when={showAuthor()}>
              <View
                class="gap-1 flex-row items-center"
                style={{ width: authorWidth(), paddingRight: 6 }}
                tooltip={<Hint text={row().entry.authorIdentity} />}
              >
                <Author identity={row().entry.authorIdentity} online={workspace()?.remoteState === 'online'} />
                <Text
                  style={{ flex: 1, numberOfLines: 1, textOverflow: 'ellipsis', fontSize: 11, color: token('soft') }}
                >
                  {caption(
                    ui.desk.authorNames().get(row().entry.authorIdentity) ?? row().revision.author,
                    row().revision.authorEmail
                  )}
                </Text>
              </View>
            </If>
            <If when={showTime()}>
              <View
                style={{ width: timeWidth(), paddingRight: 11, alignItems: 'flex-end' }}
                tooltip={<Hint text={nativeTimestamp(row().entry.committedAt)} />}
              >
                <Text style={{ fontSize: 11, color: token('muted-foreground'), numberOfLines: 1 }}>
                  {relative(row().entry.committedAt)}
                </Text>
                <If when={width() > 760}>
                  <Text style={{ fontSize: 10, color: token('faint') }}>
                    {nativeTimestamp(row().entry.committedAt).slice(5)}
                  </Text>
                </If>
              </View>
            </If>
          </View>
        )}
      </List>
      <If when={(workspace()?.entries.length ?? 0) === 100 && workspace()?.anchor}>
        <View
          testID="more"
          role="button"
          focusable
          onPress={() => {
            const ws = workspace()
            if (!ws) return
            if (isFlat())
              void ui.desk.execute('lore_revision_history', {
                repositoryPath: ws.root,
                branch: ws.branch,
                onlyBranch: true,
                limit: 1000
              })
            else void controller.browse(ws.anchor ?? '', 1000, true)
          }}
          class="p-2 items-center"
        >
          <Text class="text-foreground text-xs">{t('nativeHistoryLimit')}</Text>
        </View>
      </If>
    </View>
  )
}
