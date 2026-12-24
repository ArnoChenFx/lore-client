import { List, Text, View, computed, effect, signal, token, type ListRef } from 'nsh'
import { Input } from 'nsh/base'

import { projectRevisionHistory, calculateRevisionGraphLayout } from '../src/shared/portable'
import { Author } from './Author'
import { Graph } from './Graph'
import { Action, Hint, Note, type UI } from './ui'

export function History(props: { ui: UI }) {
  const ui = props.ui
  const { state, controller, t } = ui
  const workspace = computed(() => state().workspace)
  const active = computed(() => state().revision?.revision)
  const query = signal('')
  const rows = computed(() => {
    const current = workspace()
    if (!current) return []
    const labels = new Map<string, string[]>()
    for (const tag of current.tags) {
      const names = labels.get(tag.revision) ?? []
      names.push(tag.name)
      labels.set(tag.revision, names)
    }
    return projectRevisionHistory(current.entries, { revision: current.head ?? '' }, current.branches).map(
      (revision, i) => ({
        entry: current.entries[i],
        revision,
        tags: labels.get(revision.id) ?? []
      })
    )
  })
  // 筛选只限制已有历史。图谱按显示序列的真实 parentIds 重新计算，禁止按分支名猜连线。
  const filtered = computed(() => {
    const term = query().trim().toLowerCase()
    const data = term
      ? rows().filter(({ entry, tags, revision }) =>
          [
            entry.revision,
            entry.message,
            entry.authorIdentity,
            ...tags,
            ...revision.branchPointers.map((b) => b.name)
          ].some((text) => text.toLowerCase().includes(term))
        )
      : rows()
    const graph = calculateRevisionGraphLayout(data.map((r) => r.revision))
    return data.map((item, i) => ({ ...item, layout: graph.rows[i], lanes: graph.laneCount }))
  })
  const list = signal<ListRef | null>(null)
  effect(() => {
    const id = active()
    const data = filtered()
    const index = data.findIndex((item) => item.entry.revision === id)
    if (index >= 0) list()?.scrollToIndex({ index, viewPosition: 0.4, animated: false })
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
  const time = (stamp: number | null) => (stamp == null ? '' : new Date(stamp).toLocaleDateString(ui.language()))
  const author = (name: string, email?: string) =>
    name && email && name !== email ? name + ' <' + email + '>' : name || email || t('unknownAuthor')
  return (
    <View class="border-border border-r" style={{ flex: 1, minWidth: 320 }}>
      <View class="border-border px-3 gap-2 flex-row items-center border-b" style={{ height: 46 }}>
        <Text class="text-foreground font-semibold" style={{ fontSize: 14 }}>
          {t('revisionHistory')}
        </Text>
        <Text class="text-muted-foreground text-xs">{ui.count('nativeRows', filtered().length)}</Text>
        <View class="flex-1" />
        <If when={(workspace()?.entries.length ?? 0) === 100 && workspace()?.anchor}>
          <Action
            id="more"
            label={t('nativeHistoryLimit')}
            disabled={!!state().busy}
            onPress={() => void controller.browse(workspace()?.anchor ?? '', 1000, true)}
          />
        </If>
      </View>
      <View class="px-3 py-2">
        <Input
          testID="history-filter"
          accessibilityLabel={t('nativeSearch')}
          placeholder={t('nativeSearch')}
          value={query()}
          onChange={(e) => query.set(e.value)}
          style={{
            fontSize: 13,
            height: 31,
            paddingHorizontal: 10,
            borderRadius: 5,
            borderWidth: 1,
            borderColor: token('border'),
            color: token('foreground'),
            backgroundColor: token('card')
          }}
          focusStyle={{ borderColor: token('focus') }}
          hoverStyle={{ borderColor: token('focus') }}
        />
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
        estimatedItemSize={52}
        style={{ flex: 1 }}
        focusable={true}
        onKeyDown={(e) => navigate(e.key)}
        accessibilityLabel={t('revisionHistory')}
      >
        {(row) => (
          <View
            class="border-border flex-row items-center border-b"
            testID={'revision-' + row().entry.revision}
            role="button"
            accessibilityLabel={row().entry.message || row().entry.revision}
            accessibilityState={{ selected: active() === row().entry.revision }}
            tooltip={<Hint text={row().entry.message + '\n' + row().entry.authorIdentity} />}
            style={{
              height: 52,
              backgroundColor: token(row().entry.revision === active() ? 'accent' : 'background'),
              paddingRight: 10
            }}
            hoverStyle={{ backgroundColor: token('hover') }}
            onPress={() => void controller.selectRevision(row().entry)}
          >
            <Graph row={row().layout} lanes={row().lanes} />
            <Author identity={row().entry.authorIdentity} online={workspace()?.remoteState === 'online'} />
            <View style={{ flex: 1, gap: 4, marginLeft: 7 }}>
              <View class="gap-2 flex-row items-center">
                <Text
                  style={{
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                    flex: 1,
                    fontSize: 13,
                    fontWeight: '600',
                    color: token('foreground')
                  }}
                >
                  {row().entry.message.split('\n')[0] || t('nativeNoMessage')}
                </Text>
                <Text class="text-muted-foreground text-xs">{row().revision.shortId}</Text>
              </View>
              <View class="gap-2 flex-row items-center">
                <Each of={row().revision.branchPointers}>
                  {(b) => (
                    <Text
                      style={{
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                        fontSize: 11,
                        maxWidth: 104,
                        color: token(b().kind === 'local' ? 'local' : b().kind === 'remote' ? 'remote' : 'focus')
                      }}
                    >
                      {b().name}
                    </Text>
                  )}
                </Each>
                <If when={row().tags.length > 0}>
                  <Text
                    class="text-xs text-foreground"
                    style={{ numberOfLines: 1, textOverflow: 'ellipsis', maxWidth: 95 }}
                  >
                    {row().tags.join(' · ')}
                  </Text>
                </If>
                <Text
                  class="text-muted-foreground text-xs"
                  style={{ numberOfLines: 1, textOverflow: 'ellipsis', flex: 1 }}
                >
                  {author(row().revision.author, row().revision.authorEmail)}
                </Text>
                <Text class="text-muted-foreground text-xs">{time(row().entry.committedAt)}</Text>
              </View>
            </View>
          </View>
        )}
      </List>
    </View>
  )
}
