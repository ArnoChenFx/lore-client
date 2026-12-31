import {
  List,
  Overlay,
  Scroll,
  Text,
  View,
  cleanup,
  computed,
  effect,
  signal,
  token,
  type ListRef,
  type ViewRef
} from 'nsh'
import { Button } from 'nsh/base'

import { nativeTimestamp } from '../features/native-reader/layout'
import { branchFor } from '../features/native-reader/navigation'
import {
  revisionsForLaneMode,
  branchPointersForLaneMode,
  revisionIdsAheadOfHead
} from '../features/revision-inspector/revisionHistoryMode'
import { Choice } from '../settings/Shared'
import {
  projectRevisionHistory,
  calculateRevisionGraphLayout,
  calculateFlatRevisionGraphLayout,
  shouldDisplayRevisionAuthorEmail
} from '../shared/portable'
import { Author } from '../ui/Author'
import { Check, FieldInput } from '../ui/controls'
import { Menu, Tool, Icon, Filter, type Tone } from '../ui/Surface'
import { Action, Hint, Note, type UI } from '../ui/ui'
import { Graph } from './Graph'

export function History(props: { ui: UI }) {
  const ui = props.ui
  const { state, controller, t } = ui
  const workspace = computed(() => state().workspace)
  const active = computed(() => state().revision?.revision)
  const flatHistory = computed(() => Boolean(ui.desk.options().flatHistory))
  const showAuthor = computed(() => !ui.desk.options().hideAuthor)
  const showTime = computed(() => !ui.desk.options().hideTime)
  const query = signal('')
  const debouncedQuery = signal('')
  let queryTimer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => {
    if (queryTimer !== undefined) clearTimeout(queryTimer)
  })
  function setQuery(value: string) {
    query.set(value)
    if (queryTimer !== undefined) {
      clearTimeout(queryTimer)
      queryTimer = undefined
    }
    if (rows().length <= 300 || !value.trim()) {
      debouncedQuery.set(value)
      return
    }
    queryTimer = setTimeout(() => {
      queryTimer = undefined
      debouncedQuery.set(value)
    }, 90)
  }
  const mergesOnly = signal(false)
  const filterOpen = signal(false)
  const filterAnchor = signal<ViewRef | null>(null)
  const filterBranch = signal('')
  const filterStart = signal('')
  const filterBeforeDate = signal('')
  const filterLimit = signal('100')
  const filterOnlyBranch = signal(false)
  const hasActiveFilter = computed(
    () =>
      mergesOnly() ||
      Boolean(filterBranch().trim() || filterStart().trim() || filterBeforeDate().trim() || filterOnlyBranch())
  )
  function applyHistoryFilter() {
    const ws = workspace()
    if (!ws) return
    const limit = Math.max(1, Math.min(1000, Number.parseInt(filterLimit().trim(), 10) || 100))
    const rawDate = filterBeforeDate().trim()
    let beforeDateMs: number | undefined
    if (rawDate) {
      // 纯日期 YYYY-MM-DD 补齐到当天 23:59:59.999，与 Tauri HistoryPanel 对齐，避免漏掉当天修订。
      const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? `${rawDate}T23:59:59.999` : rawDate)
      if (Number.isFinite(parsed)) beforeDateMs = parsed
    }
    filterOpen.set(false)
    void ui.desk.execute('lore_revision_history', {
      repositoryPath: ws.root,
      branch: filterBranch().trim() || undefined,
      revision: filterStart().trim() || undefined,
      date: beforeDateMs,
      limit,
      onlyBranch: filterOnlyBranch() || undefined
    })
  }
  function clearHistoryFilter() {
    mergesOnly.set(false)
    filterBranch.set('')
    filterStart.set('')
    filterBeforeDate.set('')
    filterLimit.set('100')
    filterOnlyBranch.set(false)
    filterOpen.set(false)
    const ws = workspace()
    if (ws) void ui.desk.refresh()
  }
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
    const all = revisions.map((revision, i) => {
      const entry = current.entries[i]
      const entryTags = labels.get(revision.id) ?? []
      const searchParts = [entry.revision, entry.message, entry.authorIdentity]
      for (const tag of entryTags) searchParts.push(tag.name)
      for (const b of revision.branchPointers) searchParts.push(b.name)
      return {
        entry,
        revision,
        tags: entryTags,
        searchText: searchParts.join('\0').toLowerCase()
      }
    })
    if (!flatHistory()) return { all, flat: null }
    const firstParents = new Set(revisionsForLaneMode(revisions, repo, branches, 'flat').map((r) => r.id))
    const flat = all
      .filter((item) => firstParents.has(item.revision.id))
      .map((item) => {
        const branchPointers = branchPointersForLaneMode(item.revision.branchPointers, repo, branches, 'flat')
        let searchText = item.searchText
        if (branchPointers.length !== item.revision.branchPointers.length) {
          const parts = [item.entry.revision, item.entry.message, item.entry.authorIdentity]
          for (const tag of item.tags) parts.push(tag.name)
          for (const b of branchPointers) parts.push(b.name)
          searchText = parts.join('\0').toLowerCase()
        }
        return {
          ...item,
          searchText,
          revision: {
            ...item.revision,
            branchPointers
          }
        }
      })
    return { all, flat, firstParents }
  })
  // 用户显式定位到合并来源时，不能把被平铺隐藏的目标冒充为第一行。
  const isFlat = computed(() => {
    const id = active(),
      model = projection()
    return !!model?.flat && (!id || !!model.firstParents?.has(id))
  })
  const rows = computed(() => (isFlat() ? (projection()?.flat ?? []) : (projection()?.all ?? [])))
  // 与 Tauri HistoryPanel 一致，只对当前投影中排在 HEAD 之前的较新修订做柔和降权，不把其他并行分支的旧修订变淡。
  const aheadOfHeadIds = computed(() =>
    revisionIdsAheadOfHead(
      rows().map((item) => item.revision),
      workspace()?.head ?? ''
    )
  )
  // 筛选只限制已有历史。图谱按显示序列的真实 parentIds 重新计算，禁止按分支名猜连线。
  const filtered = computed(() => {
    const term = debouncedQuery().trim().toLowerCase()
    const onlyMerges = mergesOnly()
    let data = rows()
    if (onlyMerges) data = data.filter(({ revision }) => revision.parentCount > 1)
    if (term) {
      data = data.filter(({ searchText }) => searchText.includes(term))
    }
    const revs = data.map((r) => r.revision)
    const graph = isFlat()
      ? calculateFlatRevisionGraphLayout(revs)
      : calculateRevisionGraphLayout(revs, { pruneMissingParents: Boolean(term || onlyMerges) })
    return data.map((item, i) => ({ ...item, layout: graph.rows[i], lanes: graph.laneCount }))
  })
  const list = signal<ListRef | null>(null)
  // 鼠标点击/右击列表行时该行已在视口内，不自动移动滚动条；仅在键盘导航或跨面板定位修订时滚入视口。
  let suppressScrollRevision = ''
  let lastScrolledRevision = ''
  effect(() => {
    const id = active()
    if (!id) {
      lastScrolledRevision = ''
      return
    }
    if (id === lastScrolledRevision) return
    lastScrolledRevision = id
    if (id === suppressScrollRevision) {
      suppressScrollRevision = ''
      return
    }
    const index = filtered().findIndex((item) => item.entry.revision === id)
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
    if (next >= 0) {
      suppressScrollRevision = ''
      void controller.selectRevision(data[next].entry)
    }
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
  const isNarrow = computed(() => width() < 570)
  const isWide = computed(() => width() > 760)
  const authorWidth = computed(() => Math.min(168, Math.max(73, Math.round(width() * 0.125))))
  const timeWidth = computed(() => (isWide() ? 97 : 81))
  const columns = signal(false)
  const anchor = signal<ViewRef | null>(null)
  function badge(
    label: string,
    kind: 'head' | 'local' | 'remote' | 'tag',
    id: string,
    menu: (at: { x: number; y: number }) => void,
    tooltipText?: string,
    onClick?: () => void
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
        role={onClick ? 'button' : undefined}
        tooltip={<Hint text={tooltipText ?? label} />}
        onPress={() => onClick?.()}
        onContextMenu={(e) => menu(e.pagePosition)}
        style={{
          borderRadius: 2,
          borderWidth: 1,
          borderColor: token(tone).slice(0, 7) + '66',
          height: 16,
          paddingHorizontal: 4,
          justifyContent: 'center',
          backgroundColor: token(surface)
        }}
        hoverStyle={{
          borderColor: token(tone),
          outlineWidth: 1,
          outlineColor: token(tone).slice(0, 7) + '55'
        }}
        focusVisibleStyle={{
          borderColor: token('focus'),
          outlineWidth: 1,
          outlineColor: token('focus')
        }}
      >
        <Text
          style={{
            numberOfLines: 1,
            maxWidth: isNarrow() ? 79 : 127,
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
        <Filter ui={ui} id="history-filter" label={t('filterRevisions')} value={query()} change={setQuery} />
        <View onFocusOut={() => filterOpen.set(false)}>
          <Tool
            id="history-filter-options"
            icon="list-filter"
            popoverTrigger
            label={t('filterOptions')}
            selected={filterOpen() || hasActiveFilter()}
            expanded={filterOpen()}
            bind={(r) => filterAnchor.set(r)}
            onPress={() => {
              const next = !filterOpen()
              filterOpen.set(next)
              if (next) columns.set(false)
            }}
          />
          <If when={filterOpen()}>
            <Overlay
              anchor={filterAnchor()}
              align="end"
              placement="bottom"
              margin={4}
              onPressOutside={() => filterOpen.set(false)}
              onCancel={() => filterOpen.set(false)}
            >
              <View
                testID="history-filter-popover"
                role="dialog"
                accessibilityLabel={t('filterOptions')}
                style={{
                  width: 298,
                  padding: 9,
                  gap: 9,
                  backgroundColor: token('sheet'),
                  borderWidth: 1,
                  borderColor: token('lineStrong'),
                  borderRadius: 4
                }}
              >
                <View class="flex-row items-center" style={{ minHeight: 22, gap: 6 }}>
                  <Icon name="list-filter" size={13} tone="muted-foreground" />
                  <Text style={{ fontSize: 11, fontWeight: '600', color: token('foreground') }}>
                    {t('filterOptions')}
                  </Text>
                </View>
                <Check
                  id="filter-merges-only"
                  active={mergesOnly()}
                  label={t('mergeRevisionsOnly')}
                  set={(next) => mergesOnly.set(next)}
                />
                <View style={{ height: 1, backgroundColor: token('lineSoft') }} />
                <View style={{ gap: 7 }}>
                  <View class="flex-row items-center" style={{ gap: 8 }}>
                    <Text class="text-muted-foreground flex-1 text-[11px]">{t('historyStartingRevision')}</Text>
                    <View style={{ width: 148 }}>
                      <FieldInput
                        id="filter-start-revision"
                        label={t('historyStartingRevision')}
                        placeholder={t('revisionId')}
                        value={filterStart()}
                        set={(v) => filterStart.set(v)}
                        height={26}
                        mono
                      />
                    </View>
                  </View>
                  <View class="flex-row items-center" style={{ gap: 8 }}>
                    <Text class="text-muted-foreground flex-1 text-[11px]">{t('historyBranch')}</Text>
                    <View style={{ width: 148 }}>
                      <Choice
                        id="filter-branch-select"
                        label={t('historyBranch')}
                        value={filterBranch()}
                        options={[
                          { value: '', title: t('currentBranch') },
                          ...(workspace()?.branches ?? [])
                            .filter((b) => !b.archived && !b.remote)
                            .map((b) => ({ value: b.name, title: b.name }))
                        ]}
                        onChange={(value) => filterBranch.set(value)}
                      />
                    </View>
                  </View>
                  <View class="flex-row items-center" style={{ gap: 8 }}>
                    <Text class="text-muted-foreground flex-1 text-[11px]">{t('historyBeforeDate')}</Text>
                    <View style={{ width: 148 }}>
                      <FieldInput
                        id="filter-before-date"
                        label={t('historyBeforeDate')}
                        placeholder="YYYY-MM-DD"
                        value={filterBeforeDate()}
                        set={(v) => filterBeforeDate.set(v)}
                        height={26}
                      />
                    </View>
                  </View>
                  <View class="flex-row items-center" style={{ gap: 8 }}>
                    <Text class="text-muted-foreground flex-1 text-[11px]">{t('historyLimit')}</Text>
                    <View style={{ width: 148 }}>
                      <FieldInput
                        id="filter-limit"
                        label={t('historyLimit')}
                        value={filterLimit()}
                        set={(v) => filterLimit.set(v)}
                        height={26}
                        maxLength={4}
                      />
                    </View>
                  </View>
                </View>
                <Check
                  id="filter-only-branch"
                  active={filterOnlyBranch()}
                  label={t('historyOnlySelectedBranch')}
                  set={(next) => filterOnlyBranch.set(next)}
                />
                <View
                  class="gap-2 flex-row justify-end"
                  style={{ paddingTop: 8, borderTopWidth: 1, borderColor: token('lineSoft') }}
                >
                  <If when={hasActiveFilter()}>
                    <Action id="filter-reset" compact label={t('restoreDefaults')} onPress={clearHistoryFilter} />
                  </If>
                  <Action
                    id="filter-apply"
                    compact
                    primary
                    label={t('applyHistoryFilter')}
                    onPress={applyHistoryFilter}
                  />
                </View>
              </View>
            </Overlay>
          </If>
        </View>
        <View onFocusOut={() => columns.set(false)}>
          <Tool
            id="columns"
            icon="columns-3"
            popoverTrigger
            label={t('historyDisplayOptions')}
            selected={columns() || !showAuthor() || !showTime()}
            expanded={columns()}
            bind={(r) => {
              anchor.set(r)
            }}
            onPress={() => {
              const next = !columns()
              columns.set(next)
              if (next) filterOpen.set(false)
            }}
          />
          <If when={columns()}>
            <Overlay
              anchor={anchor()}
              align="end"
              placement="bottom"
              margin={4}
              onPressOutside={() => columns.set(false)}
              onCancel={() => columns.set(false)}
            >
              <View
                testID="column-menu"
                role="dialog"
                accessibilityLabel={t('historyDisplayOptions')}
                style={{
                  width: 298,
                  padding: 9,
                  gap: 9,
                  backgroundColor: token('sheet'),
                  borderWidth: 1,
                  borderColor: token('lineStrong'),
                  borderRadius: 4
                }}
              >
                <View class="flex-row items-center" style={{ minHeight: 22, gap: 6 }}>
                  <Icon name="columns-3" size={13} tone="muted-foreground" />
                  <Text style={{ fontSize: 11, fontWeight: '600', color: token('foreground') }}>
                    {t('visibleColumns')}
                  </Text>
                </View>
                <View class="flex-row" style={{ gap: 7 }}>
                  <View class="flex-1">
                    <Check
                      id="column-author"
                      active={showAuthor()}
                      label={t('showAuthor')}
                      set={(checked) => ui.desk.save({ hideAuthor: !checked })}
                    />
                  </View>
                  <View class="flex-1">
                    <Check
                      id="column-time"
                      active={showTime()}
                      label={t('showTime')}
                      set={(checked) => ui.desk.save({ hideTime: !checked })}
                    />
                  </View>
                </View>
                <View style={{ height: 1, backgroundColor: token('lineSoft') }} />
                <View class="flex-row items-center" style={{ minHeight: 22, gap: 6 }}>
                  <Icon name="git-graph" size={13} tone="muted-foreground" />
                  <Text style={{ fontSize: 11, fontWeight: '600', color: token('foreground') }}>
                    {t('revisionLanePresentation')}
                  </Text>
                </View>
                <View role="radiogroup" accessibilityLabel={t('revisionLanePresentation')} style={{ gap: 5 }}>
                  <Each
                    of={[
                      {
                        id: 'topology-history',
                        flat: false,
                        icon: 'git-graph' as const,
                        label: t('revisionLaneTopology'),
                        description: t('revisionLaneTopologyDescription')
                      },
                      {
                        id: 'flat-history',
                        flat: true,
                        icon: 'align-justify' as const,
                        label: t('revisionLaneFlat'),
                        description: t('revisionLaneFlatDescription')
                      }
                    ]}
                    key={(item) => item.id}
                  >
                    {(item) => {
                      const activeMode = () => flatHistory() === item().flat
                      return (
                        <Button
                          testID={item().id}
                          role="radio"
                          accessibilityLabel={item().label}
                          accessibilityState={{ checked: activeMode() }}
                          onPress={() => ui.desk.save({ flatHistory: item().flat })}
                          class="flex-row items-center"
                          style={{
                            minHeight: 42,
                            gap: 7,
                            paddingHorizontal: 7,
                            paddingVertical: 5,
                            borderRadius: 3,
                            borderWidth: 1,
                            borderColor: token(activeMode() ? 'lineStrong' : 'border'),
                            backgroundColor: token(activeMode() ? 'accent' : 'input')
                          }}
                          hoverStyle={{
                            borderColor: token('lineStrong'),
                            backgroundColor: token(activeMode() ? 'accent' : 'hover')
                          }}
                          focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
                        >
                          <View
                            class="items-center justify-center"
                            style={{
                              width: 14,
                              height: 14,
                              borderRadius: 7,
                              borderWidth: 1,
                              flexShrink: 0,
                              borderColor: token(activeMode() ? 'focus' : 'lineStrong'),
                              backgroundColor: token('card')
                            }}
                          >
                            <If when={activeMode()}>
                              <View
                                style={{
                                  width: 6,
                                  height: 6,
                                  borderRadius: 3,
                                  backgroundColor: token('focus')
                                }}
                              />
                            </If>
                          </View>
                          <Icon name={item().icon} size={14} tone={activeMode() ? 'foreground' : 'muted-foreground'} />
                          <View class="flex-1" style={{ gap: 2 }}>
                            <Text
                              style={{
                                fontSize: 11,
                                fontWeight: '600',
                                color: token(activeMode() ? 'foreground' : 'muted-foreground')
                              }}
                            >
                              {item().label}
                            </Text>
                            <Text style={{ fontSize: 10, color: token('faint') }}>{item().description}</Text>
                          </View>
                        </Button>
                      )
                    }}
                  </Each>
                </View>
              </View>
            </Overlay>
          </If>
        </View>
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
        {(row) => {
          const revId = () => row().entry.revision
          const isSelected = computed(() => active() === revId())
          const isHead = computed(() => workspace()?.head === revId())
          const isAhead = computed(() => aheadOfHeadIds().has(revId()))
          const timestamp = computed(() => nativeTimestamp(row().entry.committedAt))
          return (
            <View
              class="flex-row items-center"
              testID={'revision-' + revId()}
              role="button"
              accessibilityLabel={row().entry.message || revId()}
              accessibilityState={{ selected: isSelected() }}
              tooltip={<Hint text={row().entry.message + '\n' + row().entry.authorIdentity} />}
              style={{
                height: 50,
                backgroundColor: token(isSelected() ? 'accent' : isAhead() ? 'subtle' : 'background'),
                opacity: isAhead() && !isSelected() ? 0.68 : 1
              }}
              hoverStyle={{ backgroundColor: token('hover') }}
              onContextMenu={(e) => {
                suppressScrollRevision = revId()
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
                    { revision: revId(), branch },
                    branch ? ['revision', 'branch'] : ['revision']
                  )
                } else {
                  suppressScrollRevision = revId()
                  void controller.selectRevision(row().entry)
                }
              }}
            >
              <Graph row={row().layout} lanes={row().lanes} height={50} head={isHead()} selected={isSelected()} />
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
                <View class="flex-row items-center" style={{ gap: 5, height: 18 }}>
                  <Text style={{ fontFamily: 'monospace', fontSize: 10, color: token('muted-foreground') }}>
                    {row().revision.shortId}
                  </Text>
                  <If when={row().revision.branchPointers.length > 0 || row().tags.length > 0}>
                    <Scroll
                      horizontal
                      style={{ flex: 1, height: 18 }}
                      contentStyle={{ flexDirection: 'row', gap: 4, alignItems: 'center', paddingHorizontal: 1 }}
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
                          badge(
                            tag().name,
                            'tag',
                            'tag-' + tag().name,
                            (at) => ui.desk.context({ tag: tag() }, at),
                            [tag().name, tag().message, `${tag().branch} · ${tag().revision.slice(0, 8)}`]
                              .filter(Boolean)
                              .join('\n'),
                            () => void controller.selectRevision(row().entry)
                          )
                        }
                      </Each>
                    </Scroll>
                  </If>
                </View>
              </View>
              <If when={showAuthor()}>
                <View
                  class="gap-1.5 flex-row items-center"
                  style={{ width: authorWidth(), paddingRight: 6 }}
                  tooltip={<Hint text={row().entry.authorIdentity} />}
                >
                  <Author identity={row().entry.authorIdentity} online={workspace()?.remoteState === 'online'} />
                  <View class="flex-1" style={{ minWidth: 0, gap: 1 }}>
                    <Text
                      style={{
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                        fontSize: 11,
                        fontWeight: '500',
                        color: token('foreground')
                      }}
                    >
                      {ui.desk.authorNames().get(row().entry.authorIdentity) ?? row().revision.author}
                    </Text>
                    <If
                      when={shouldDisplayRevisionAuthorEmail(
                        ui.desk.authorNames().get(row().entry.authorIdentity) ?? row().revision.author,
                        row().revision.authorEmail
                      )}
                    >
                      <Text
                        style={{
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                          fontSize: 10,
                          color: token('muted-foreground')
                        }}
                      >
                        {row().revision.authorEmail}
                      </Text>
                    </If>
                  </View>
                </View>
              </If>
              <If when={showTime()}>
                <View
                  style={{ width: timeWidth(), paddingRight: 11, alignItems: 'flex-end' }}
                  tooltip={<Hint text={timestamp()} />}
                >
                  <Text style={{ fontSize: 11, color: token('muted-foreground'), numberOfLines: 1 }}>
                    {relative(row().entry.committedAt)}
                  </Text>
                  <If when={isWide()}>
                    <Text style={{ fontSize: 10, color: token('faint') }}>{timestamp().slice(5)}</Text>
                  </If>
                </View>
              </If>
            </View>
          )
        }}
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
