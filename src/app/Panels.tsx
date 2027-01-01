import {
  appInfo,
  Clipboard,
  Image,
  reduceMotion,
  keymap,
  cleanup,
  effect,
  List,
  Scroll,
  Text,
  View,
  signal,
  computed,
  token,
  type ListRef
} from 'nsh'
import { Dialog, Input, TextView } from 'nsh/base'

import icon from '../../assets/lore.png'
import { computeUpdatePercent } from '../features/native-reader/updater'
import { publicFields } from '../features/native-reader/forms'
import type { Command } from '../services/lore/nativeGateway'
import { ClientSettings } from '../settings/ClientSettings'
import { RepositorySettings } from '../settings/RepositorySettings'
import { deriveProgressView, describeOperationProgress, formatBytes } from '../shared/portable'
import { Tool, Icon, type Glyph } from '../ui/Surface'
import { Action, Hint, Note, type UI } from '../ui/ui'
import { DependencyView } from '../views/DependencyView'
import { useRead } from '../views/Preview'
import type { Field, Word, Popup } from './desk'
import {
  BranchCreateForm,
  CloneForm,
  FileMergeabilityForm,
  FormPanel,
  LockFilesForm,
  ResultRows,
  TagForm,
  TargetFilesCard,
  normalizePathList
} from './Forms'
import { FileLog, ObjectActions } from './Objects'
import { ServerDialog } from './ServerDialog'

function Search(p: { ui: UI; mode: 'commands' | 'search' }) {
  const { desk, word, t, state, controller } = p.ui
  const query = signal('')
  const debouncedQuery = signal('')
  const active = signal(0)
  const list = signal<ListRef | null>(null)
  const palette = p.mode === 'commands'
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => {
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
  })
  // 搜索输入框可能先消费 Esc 来结束编辑。只在该弹层存活时安装快捷键，
  // 避免依赖事件能跨原生对话框边界冒泡，关闭后其他输入框恢复默认处理。
  cleanup(keymap.bind('escape', () => desk.popup.set(null), { when: 'always', overFocused: true }))
  const placeholder = () => t(palette ? 'typeACommandOrSearchActions' : 'searchRevisionsBranchesOrFilePaths')
  const applyQuery = (value: string) => {
    query.set(value)
    active.set(0)
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
    const ws = state().workspace
    const largeRepo = !palette && (ws?.entries.length ?? 0) + (desk.status()?.changes.length ?? 0) > 300
    if (!largeRepo || !value.trim()) {
      debouncedQuery.set(value)
      if (rows().length) list()?.scrollToIndex({ index: 0, viewPosition: 0, animated: false })
      return
    }
    // 仅在大型仓库的全局搜索模式下启用短防抖，保证小仓库零延迟响应、大仓库连续输入不掉帧。
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      debouncedQuery.set(value)
      if (rows().length) list()?.scrollToIndex({ index: 0, viewPosition: 0, animated: false })
    }, 90)
  }
  const rows = computed(() => {
    const term = (palette ? query() : debouncedQuery()).trim().toLowerCase()
    const items: { icon: Glyph; label: string; description: string; badge?: string; run: () => void }[] = []
    function add(icon: Glyph, label: string, description: string, run: () => void, badge?: string) {
      if (items.length >= 150 || (term && !(label + ' ' + description).toLowerCase().includes(term))) return
      items.push({ icon, label, description, badge, run })
    }
    const ws = state().workspace
    // 高频导航与专用工具页排在前列；仓库工具路由到对应的 RepositorySettings 分类，与 Tauri 对齐。
    if (palette) {
      if (ws) {
        add('history', word('history'), ws.branch, () => desk.activate('history'))
        add('folder-tree', word('browse'), ws.root, () => desk.activate('browse'))
        add('file-stack', word('changes'), ws.root, () => desk.activate('changes'))
        add('git-branch', t('branchOverview'), ws.branch, () => desk.showOverview('allBranches'))
        add('tags', t('tagList'), ws.root, () => desk.showOverview('allTags'))
        if (ws.head) {
          add('git-branch-plus', t('newBranch_2'), ws.branch, () =>
            desk.form('lore_branch_create_from', { branch: '', sourceBranch: ws.branch, sourceRevision: ws.head }, [
              'sourceBranch',
              'sourceRevision'
            ])
          )
          add('tag', t('newTag_2'), ws.branch, () =>
            desk.form('lore_tag_create', { branch: ws.branch, revision: ws.head }, ['branch', 'revision'])
          )
        }
        add('search', t('searchCurrentRepository'), ws.root, () => desk.popup.set({ kind: 'search' }))
        add('panel-left', t(state().prefs.sidebar ? 'hideBranchSidebar' : 'showBranchSidebar'), t('view'), () =>
          controller.configure({ sidebar: !state().prefs.sidebar })
        )
        add('refresh-cw', t('refresh'), ws.root, () => void desk.refresh())
        const toolRoutes: ReadonlyArray<[number, Glyph, Parameters<typeof t>[0]]> = [
          [0, 'settings-2', 'configuration'],
          [1, 'sliders-horizontal', 'selectiveSyncView'],
          [2, 'layers', 'compositionLayersLinks'],
          [3, 'network', 'dependencies'],
          [4, 'lock-keyhole', 'collaborativeLocks'],
          [5, 'cloud-cog', 'branchCollaboration'],
          [6, 'history', 'revisionRecovery'],
          [7, 'database', 'metadata'],
          [8, 'shield-check', 'maintenanceAndDiagnostics']
        ]
        for (const [index, iconName, titleKey] of toolRoutes) {
          add(iconName, t(titleKey), t('repositoryTools'), () => desk.popup.set({ kind: 'tools', initial: index }))
        }
      }
      add('folder-open', t('openProjectDirectory'), word('repositories'), () => desk.showingPicker.set(true))
      add('key-round', t('manageLoreAccounts'), t('clientSettings'), () =>
        desk.popup.set({ kind: 'settings', page: 'accounts' })
      )
      add('settings-2', t('clientSettings'), t('client'), () => desk.popup.set({ kind: 'settings' }))
      add('bell', t('operationHistory'), t('client'), () => desk.popup.set({ kind: 'activity' }))
    }
    if (ws && !palette) {
      // 全局搜索在空输入时展示居中引导空态，不倾倒 150 条混合记录（对齐 Tauri SearchDialog）。
      if (!term) return items
      const noMsg = t('nativeNoMessage')
      const revBadge = t('revisions')
      const branchBadge = t('branches')
      const tagBadge = t('tags')
      const wsBadge = t('workspace')
      const inspectorDesc = t('revisionInspector')
      const changesBadge = t('changes')
      const repoLabel = word('repositories')
      const go = (id: string) => {
        const entry = ws.entries.find((row) => row.revision === id)
        desk.activate('history')
        if (entry) void controller.selectRevision(entry)
        else void controller.browse(id)
      }
      for (const row of ws.entries) {
        if (items.length >= 150) break
        const title = row.message.split('\n')[0] || noMsg
        const desc = row.revision.slice(0, 8) + ' · ' + row.authorIdentity
        if (!(title + ' ' + desc).toLowerCase().includes(term)) continue
        items.push({
          icon: 'git-commit-horizontal',
          label: title,
          description: desc,
          badge: revBadge,
          run: () => go(row.revision)
        })
      }
      for (const ref of ws.branches) {
        if (items.length >= 150) break
        if (!ref.latest) continue
        const desc = ref.latest.slice(0, 8)
        if (!(ref.name + ' ' + desc).toLowerCase().includes(term)) continue
        items.push({
          icon: 'git-branch',
          label: ref.name,
          description: desc,
          badge: branchBadge,
          run: () => go(ref.latest!)
        })
      }
      for (const tag of ws.tags) {
        if (items.length >= 150) break
        const desc = `${tag.branch} · ${tag.revision.slice(0, 8)}`
        if (!(tag.name + ' ' + desc).toLowerCase().includes(term)) continue
        items.push({ icon: 'tag', label: tag.name, description: desc, badge: tagBadge, run: () => go(tag.revision) })
      }
      for (const file of desk.status()?.changes ?? []) {
        if (items.length >= 150) break
        if (!(file.name + ' ' + file.path).toLowerCase().includes(term)) continue
        items.push({
          icon: 'file-diff',
          label: file.name,
          description: file.path,
          badge: wsBadge,
          run: () => {
            desk.fileFocus.set(file.id)
            desk.activate('changes')
          }
        })
      }
      const currentRevChanges =
        state().changesRevision?.revision === state().revision?.revision ? (state().changes ?? []) : []
      for (const file of currentRevChanges) {
        if (items.length >= 150) break
        if (!(file.path + ' ' + inspectorDesc).toLowerCase().includes(term)) continue
        items.push({
          icon: 'file',
          label: file.path,
          description: inspectorDesc,
          badge: changesBadge,
          run: () => {
            desk.activate('history')
            const key = JSON.stringify([desk.root(), state().revision?.revision, 'changes', state().compareParentIndex])
            desk.revisionSelection.set({ key, paths: [file.path], primary: file.path, anchor: file.path })
            void controller.inspector('changes').then(() => controller.selectFile(file))
          }
        })
      }
      for (const path of desk.options().recentRoots) {
        if (items.length >= 150) break
        if (!(path + ' ' + repoLabel).toLowerCase().includes(term)) continue
        items.push({
          icon: 'boxes',
          label: path,
          description: repoLabel,
          badge: repoLabel,
          run: () => void desk.open(path)
        })
      }
    }
    return items
  })
  const flushQuery = () => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
    if (debouncedQuery() !== query()) {
      debouncedQuery.set(query())
    }
  }
  function choose(index: number) {
    flushQuery()
    const item = rows()[index]
    if (item) {
      desk.popup.set(null)
      item.run()
    }
  }
  function move(key: string) {
    if (!rows().length) return
    const next =
      key === 'ArrowUp'
        ? (active() + rows().length - 1) % rows().length
        : key === 'ArrowDown'
          ? (active() + 1) % rows().length
          : -1
    if (next >= 0) {
      active.set(next)
      list()?.scrollToIndex({ index: next, viewPosition: 0.45, animated: false })
    }
  }
  return (
    <View class="flex-1" captureKeys={['ArrowUp', 'ArrowDown']} onKeyDown={(e) => move(e.key)}>
      <View
        class="px-3 gap-2 flex-row items-center"
        style={{ height: 48, borderBottomWidth: 1, borderColor: token('border') }}
      >
        <Icon name={palette ? 'command' : 'search'} size={17} tone="brand" />
        <Input
          testID="query"
          accessibilityLabel={placeholder()}
          value={query()}
          placeholder={placeholder()}
          autoFocus
          autoCorrect={false}
          style={{
            flex: 1,
            fontSize: 12,
            color: token('foreground'),
            backgroundColor: 'transparent',
            height: 42,
            padding: 0,
            borderWidth: 0,
            placeholderColor: token('muted-foreground')
          }}
          onChange={(e) => applyQuery(e.value)}
          onSubmit={() => choose(active())}
        />
        <Tool id="close-panel" label={t('close')} icon="x" onPress={() => desk.popup.set(null)} />
      </View>
      <View class="flex-1">
        <List
          each={rows()}
          keyExtractor={(_, i) => String(i)}
          ref={(r) => {
            list.set(r)
          }}
          estimatedItemSize={43}
          style={{ flex: 1, padding: 6 }}
        >
          {(item, i) => {
            const isActive = computed(() => active() === i())
            return (
              <View
                class="gap-2 px-2 flex-row items-center"
                role="button"
                testID={'find-' + i()}
                focusable
                accessibilityLabel={item().label}
                onFocus={() => active.set(i())}
                onMouseEnter={() => active.set(i())}
                onPress={() => choose(i())}
                style={{
                  height: 43,
                  borderRadius: 3,
                  backgroundColor: isActive() ? token('accent') : 'transparent'
                }}
                focusVisibleStyle={{ backgroundColor: token('chosen') }}
              >
                <View
                  style={{
                    width: 27,
                    height: 27,
                    borderWidth: 1,
                    borderColor: token('border'),
                    borderRadius: 3,
                    backgroundColor: token('secondary'),
                    justifyContent: 'center',
                    alignItems: 'center'
                  }}
                >
                  <Icon name={item().icon} tone={isActive() ? 'foreground' : 'muted-foreground'} />
                </View>
                <View class="gap-1 flex-1">
                  <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                    {item().label}
                  </Text>
                  <Text
                    style={{
                      fontSize: 10,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                      color: token('muted-foreground')
                    }}
                  >
                    {item().description}
                  </Text>
                </View>
                <If when={item().badge}>
                  {(badgeText) => (
                    <Text style={{ fontSize: 10, color: token('muted-foreground'), paddingHorizontal: 6 }}>
                      {badgeText()}
                    </Text>
                  )}
                </If>
                <If when={isActive()}>
                  <Icon name="corner-down-left" tone="muted-foreground" size={13} />
                </If>
              </View>
            )
          }}
        </List>
        <If when={!rows().length && (palette || query() === debouncedQuery())}>
          <View
            class="gap-2 p-6 items-center justify-center"
            style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
          >
            <Icon name={palette ? 'command' : 'search'} size={24} tone="faint" />
            <Text class="text-foreground text-xs font-semibold">
              {!palette && !debouncedQuery().trim() ? t('enterAKeywordToStartSearching') : t('noMatchingResults')}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {!palette && !debouncedQuery().trim()
                ? t('searchLimitedCurrentlyLoadedRepository_c907')
                : t('tryTitleAuthorIdBranch_90ac')}
            </Text>
          </View>
        </If>
      </View>
      <View
        class="px-3 gap-1 flex-row items-center"
        style={{ height: 30, borderTopWidth: 1, borderColor: token('border') }}
      >
        <Text style={{ flex: 1, fontSize: 10, color: token('muted-foreground') }}>
          {t(palette ? 'commandPalette' : 'searchLimitedCurrentlyLoadedRepository_c907')}
        </Text>
        <Text style={{ fontSize: 10, color: token('soft') }}>
          {(rows().length ? active() + 1 : 0) + ' / ' + rows().length}
        </Text>
      </View>
    </View>
  )
}

/** 在会话操作历史面板内实时展示当前流式操作的本地化进度详情。 */
function ActivityLiveProgress(p: { ui: UI }) {
  const { desk, fmt } = p.ui
  const now = signal(Date.now())
  const hasStream = computed(() => Boolean(desk.busy() && desk.progress()))
  effect(() => {
    if (!hasStream()) return
    const timer = setInterval(() => now.set(Date.now()), 1000)
    return () => clearInterval(timer)
  })
  const detail = () => {
    const active = desk.progress()
    const view = deriveProgressView(active, now())
    if (!active || !view) return ''
    return describeOperationProgress(active.tagName, active.progress, view, fmt).detail
  }
  return (
    <If when={detail()}>
      {(text) => (
        <Text testID="activity-live-progress" style={{ fontSize: 11, color: token('soft') }}>
          {text()}
        </Text>
      )}
    </If>
  )
}

function Body(p: { ui: UI; panel: Popup }) {
  const { desk, command, word } = p.ui
  const panel = p.panel
  if (panel.kind === 'tools') return <RepositorySettings ui={p.ui} initial={panel.initial} />
  if (panel.kind === 'graph') return <DependencyView ui={p.ui} args={panel.args} />
  if (panel.kind === 'about') return <About ui={p.ui} />
  if (panel.kind === 'update') return <UpdatePanel ui={p.ui} />
  if (panel.kind === 'form') {
    if (panel.form.command === 'lore_repository_list') return <ServerDialog ui={p.ui} form={panel.form} />
    if (panel.form.command === 'lore_repository_clone') return <CloneForm ui={p.ui} form={panel.form} />
    if (panel.form.command === 'lore_branch_create_from') return <BranchCreateForm ui={p.ui} form={panel.form} />
    if (panel.form.command === 'lore_tag_create' || panel.form.command === 'lore_tag_update') {
      return <TagForm ui={p.ui} form={panel.form} />
    }
    if (panel.form.command === 'lore_file_unmergeable_set') {
      return <FileMergeabilityForm ui={p.ui} form={panel.form} />
    }
    if (panel.form.command === 'lore_lock_file_acquire' || panel.form.command === 'lore_lock_file_release') {
      return <LockFilesForm ui={p.ui} form={panel.form} />
    }
    return <FormPanel ui={p.ui} form={panel.form} />
  }
  if (panel.kind === 'references') return <ObjectActions ui={p.ui} target={panel.target} />
  if (panel.kind === 'settings') return <ClientSettings ui={p.ui} initial={panel.page} />
  if (panel.kind === 'log') return <FileLog ui={p.ui} path={panel.path} />
  if (panel.kind === 'tagDetails') {
    const tag = panel.tag
    const detailRow = (label: string, value: string, mono = false) => (
      <View class="gap-2 py-1.5 flex-row" style={{ borderBottomWidth: 1, borderColor: token('lineSoft') }}>
        <Text class="text-muted-foreground text-xs" style={{ width: 120 }}>
          {label}
        </Text>
        <Text
          class="text-foreground text-xs flex-1"
          style={{ fontFamily: mono ? 'monospace' : undefined, userSelect: 'text' }}
        >
          {value}
        </Text>
      </View>
    )
    return (
      <View class="gap-3 flex-1">
        <Scroll style={{ flex: 1 }}>
          {detailRow(p.ui.word('tag'), tag.name)}
          {detailRow(p.ui.field('id'), tag.id, true)}
          {detailRow(p.ui.t('branch'), tag.branch)}
          {detailRow(p.ui.t('revision'), tag.revision, true)}
          {detailRow(p.ui.t('description'), tag.message || p.ui.t('noTagDescription'))}
          {detailRow(
            p.ui.t('updated'),
            tag.updatedAt != null ? new Date(tag.updatedAt).toLocaleString(p.ui.language()) : '—'
          )}
        </Scroll>
        <View
          class="gap-2 pt-3 flex-row items-center justify-end"
          style={{ borderTopWidth: 1, borderColor: token('border') }}
        >
          <Action
            id="tag-details-copy"
            glyph="copy"
            label={p.ui.t('copyTagInformation')}
            onPress={() =>
              void Clipboard.writeText(
                p.ui.fmt('status.tagClipboardInfo', {
                  name: tag.name,
                  branch: tag.branch,
                  revision: tag.revision,
                  message: tag.message || p.ui.t('noTagDescription')
                })
              )
            }
          />
          <Action id="tag-details-close" primary label={p.ui.t('close')} onPress={() => desk.closePanel(panel)} />
        </View>
      </View>
    )
  }
  if (panel.kind === 'search' || panel.kind === 'commands') return <Search ui={p.ui} mode={panel.kind} />
  if (panel.kind === 'activity') {
    const hasCompleted = () => desk.history().some((item) => !['queued', 'running', 'streaming'].includes(item.phase))
    const phaseIcon = (
      phase: string
    ): { name: Glyph; tone: 'success' | 'destructive' | 'brand' | 'muted-foreground' } =>
      phase === 'succeeded'
        ? { name: 'circle-check', tone: 'success' }
        : phase === 'failed'
          ? { name: 'triangle-alert', tone: 'destructive' }
          : phase === 'running' || phase === 'streaming'
            ? { name: 'activity', tone: 'brand' }
            : { name: 'history', tone: 'muted-foreground' }
    return (
      <View class="flex-1" style={{ gap: 8 }}>
        <If
          when={desk.history().length > 0}
          else={
            <View class="gap-2 p-6 flex-1 items-center justify-center">
              <Icon name="activity" size={24} tone="faint" />
              <Text class="text-muted-foreground text-xs">{p.ui.t('noOperationsInThisSession')}</Text>
            </View>
          }
        >
          <Scroll style={{ flex: 1 }} contentStyle={{ gap: 4 }}>
            <Each of={desk.history()} key={(item) => item.id}>
              {(item) => {
                const icon = () => phaseIcon(item().phase)
                return (
                  <View class="border-border gap-1 py-2 border-b">
                    <View class="gap-2 flex-row items-center">
                      <Icon name={icon().name} size={14} tone={icon().tone} />
                      <Text class="text-foreground text-xs font-semibold flex-1">{command(item().command)}</Text>
                      <Text class="text-muted-foreground text-xs">{word(item().phase)}</Text>
                      <Text style={{ fontSize: 10, color: token('faint'), fontFamily: 'monospace' }}>
                        {new Date(item().start).toLocaleTimeString(p.ui.language())}
                      </Text>
                    </View>
                    <Text class="text-muted-foreground text-xs">{item().root}</Text>
                    <If when={item().phase === 'streaming' && desk.busy() === item().command && desk.progress()}>
                      <ActivityLiveProgress ui={p.ui} />
                    </If>
                    <If when={item().detail}>
                      <Text class="text-muted-foreground text-xs">
                        {item().detail === 'conflict'
                          ? word('conflictChanged')
                          : item().detail === 'refresh'
                            ? word('refreshFailure')
                            : item().detail}
                      </Text>
                    </If>
                  </View>
                )
              }}
            </Each>
          </Scroll>
        </If>
        <If when={desk.history().length > 0}>
          <View
            class="gap-2 pt-3 flex-row items-center justify-end"
            style={{ borderTopWidth: 1, borderColor: token('border') }}
          >
            <Action
              id="clear-activity"
              compact
              label={p.ui.t('clearCompletedRecords')}
              disabled={!hasCompleted()}
              onPress={() => desk.clearHistory()}
            />
          </View>
        </If>
      </View>
    )
  }
  if (panel.kind === 'result')
    return (
      <Scroll style={{ flex: 1 }}>
        <ResultRows ui={p.ui} command={panel.command} result={panel.result} server={panel.server} />
      </Scroll>
    )
  if (panel.kind === 'confirm') {
    return <ConfirmPanel ui={p.ui} panel={panel} />
  }
  return <Note text={word('about')} />
}

const DESTRUCTIVE_CONFIRM_COMMANDS = new Set<Command>([
  'lore_auth_clear',
  'lore_branch_reset',
  'lore_branch_archive',
  'lore_discard_workspace_files',
  'lore_file_reset',
  'lore_tag_delete',
  'lore_revision_restore',
  'lore_conflict_action',
  'lore_layer_remove',
  'lore_link_remove',
  'lore_repository_instance_prune',
  'lore_repository_verify',
  'lore_repository_verify_fragment'
])

const REMOVE_CONFIRM_COMMANDS = new Set<Command>([
  'lore_discard_workspace_files',
  'lore_tag_delete',
  'lore_layer_remove',
  'lore_link_remove',
  'lore_repository_instance_prune'
])

function confirmIconFor(command: Command, destructive: boolean): Glyph {
  if (REMOVE_CONFIRM_COMMANDS.has(command)) return 'trash-2'
  if (destructive) return 'triangle-alert'
  return 'info'
}

function isHashValue(key: string, value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (/^[0-9a-f]{24,}$/i.test(value)) return true
  return (
    /^(revision|sourceRevision|targetRevision|incomingRevision|baseRevision|head|tagId|commit)$/i.test(key) &&
    /^[0-9a-f]{16,}$/i.test(value)
  )
}

function isPathField(key: string, value: unknown): value is string {
  return typeof value === 'string' && /(path|root)$/i.test(key)
}

function formatConfirmScalar(value: unknown): string {
  if (value == null) return '—'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value.join(', ')
  return JSON.stringify(
    value,
    (key, v: unknown): unknown => (/token|authorization|password|secret|cookie/i.test(key) ? undefined : v),
    2
  ).slice(0, 4000)
}

function ConfirmPanel(p: { ui: UI; panel: Extract<Popup, { kind: 'confirm' }> }) {
  const { desk, word, field } = p.ui
  const { panel } = p
  const destructive = DESTRUCTIVE_CONFIRM_COMMANDS.has(panel.action.command)
  const fields = publicFields(panel.action.args)
  const pathsEntry = fields.find(([key, value]) => key === 'paths' && Array.isArray(value))
  const targetPaths = pathsEntry ? normalizePathList(pathsEntry[1]) : []
  const metaRows = fields.filter(([key]) => !(key === 'paths' && targetPaths.length > 0))
  const confirmGlyph: Glyph = REMOVE_CONFIRM_COMMANDS.has(panel.action.command)
    ? 'trash-2'
    : destructive
      ? 'triangle-alert'
      : 'check'

  const renderMetaRows = () => (
    <Each of={metaRows} key="index">
      {(entry, i) => {
        const key = () => entry()[0]
        const value = () => entry()[1]
        return (
          <View
            class="gap-3 flex-row items-center"
            style={{
              minHeight: 34,
              paddingHorizontal: 12,
              paddingVertical: 7,
              borderBottomWidth: i() < metaRows.length - 1 ? 1 : 0,
              borderColor: token('lineSoft')
            }}
          >
            <Text style={{ width: 96, flexShrink: 0, fontSize: 11, color: token('muted-foreground') }}>
              {field(key() as Field)}
            </Text>
            <If
              when={isHashValue(key(), value())}
              else={
                <If
                  when={isPathField(key(), value())}
                  else={
                    <Text
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 12,
                        color: token('foreground'),
                        userSelect: 'text'
                      }}
                    >
                      {formatConfirmScalar(value())}
                    </Text>
                  }
                >
                  <Text
                    tooltip={<Hint text={value() as string} />}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 12,
                      fontFamily: 'monospace',
                      color: token('foreground'),
                      numberOfLines: 1,
                      textOverflow: 'ellipsis-start',
                      userSelect: 'text'
                    }}
                  >
                    {value() as string}
                  </Text>
                </If>
              }
            >
              <View class="gap-1.5 flex-1 flex-row items-center" style={{ minWidth: 0 }}>
                <View
                  tooltip={<Hint text={value() as string} />}
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 4,
                    borderWidth: 1,
                    borderColor: token('border'),
                    backgroundColor: token('background')
                  }}
                >
                  <Text style={{ fontSize: 11, fontFamily: 'monospace', color: token('brand'), userSelect: 'text' }}>
                    {(value() as string).slice(0, 12)}
                  </Text>
                </View>
                <Tool
                  id={'confirm-copy-' + key()}
                  icon="copy"
                  size={12}
                  width={22}
                  height={22}
                  label={word('copy')}
                  onPress={() => void Clipboard.writeText(value() as string)}
                />
              </View>
            </If>
          </View>
        )
      }}
    </Each>
  )

  return (
    <View testID="confirm-dialog">
      <View style={{ padding: 18, gap: 14 }}>
        <View
          class="gap-2.5 flex-row items-start"
          style={{
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderWidth: 1,
            borderColor: token('border'),
            borderLeftWidth: 3,
            borderLeftColor: token(destructive ? 'destructive' : 'primary'),
            borderRadius: 6,
            backgroundColor: token(destructive ? 'red' : 'brandSurface')
          }}
        >
          <View style={{ marginTop: 2, flexShrink: 0 }}>
            <Icon
              name={destructive ? 'triangle-alert' : 'info'}
              size={14}
              tone={destructive ? 'destructive' : 'brand'}
            />
          </View>
          <Text style={{ flex: 1, fontSize: 12, lineHeight: 18, color: token('foreground') }}>
            {word(panel.impact)}
          </Text>
        </View>

        <If when={panel.pushBranch}>
          <Text class="text-muted-foreground text-xs">{word('askPush') + ' · ' + panel.pushBranch}</Text>
        </If>

        <If when={targetPaths.length > 0}>
          <TargetFilesCard id="confirm-paths" paths={targetPaths} header={field('paths')} />
        </If>

        <If when={metaRows.length > 0}>
          <View
            testID="confirm-metadata"
            style={{
              borderWidth: 1,
              borderColor: token('border'),
              borderRadius: 6,
              overflow: 'hidden',
              backgroundColor: token('subtle')
            }}
          >
            <If when={metaRows.length > 6} else={<View>{renderMetaRows()}</View>}>
              <Scroll style={{ maxHeight: 220 }}>{renderMetaRows()}</Scroll>
            </If>
          </View>
        </If>
      </View>

      <View
        class="gap-2 flex-row items-center justify-end"
        style={{
          paddingHorizontal: 18,
          paddingVertical: 12,
          borderTopWidth: 1,
          borderColor: token('border'),
          backgroundColor: token('subtle')
        }}
      >
        <Action id="cancel" label={word('cancel')} onPress={() => desk.closePanel(panel)} />
        <Action
          id="confirm"
          primary={!destructive}
          danger={destructive}
          glyph={confirmGlyph}
          label={word('confirm')}
          disabled={!!desk.busy()}
          onPress={() => {
            void desk.confirm(panel)
          }}
        />
      </View>
    </View>
  )
}

interface PanelChrome {
  title: string
  width: number
  height?: number | `${number}%`
  maxHeight: number | `${number}%`
  wide: boolean
  icon?: Glyph
  iconTone?: 'destructive'
  eyebrow?: string
  flushBody: boolean
  bareHeader?: boolean
}

/** 统一描述每种弹层的标题、尺寸、头部风格与内边距，避免在 JSX 中散落多层三元表达式。 */
function describePanel(ui: UI, panel: Popup): PanelChrome {
  const { desk, word, command, t, fmt, updater } = ui

  if (panel.kind === 'commands' || panel.kind === 'search') {
    return {
      title: word(panel.kind),
      width: 560,
      height: 494,
      maxHeight: 800,
      wide: false,
      flushBody: true,
      bareHeader: true
    }
  }

  if (panel.kind === 'form') {
    const op = panel.form.command
    if (op === 'lore_repository_list') {
      return {
        title: t('serverRepositories'),
        width: 610,
        height: 580,
        maxHeight: 680,
        wide: true,
        icon: 'cloud-cog',
        eyebrow: word('remoteMark'),
        flushBody: true
      }
    }
    if (op === 'lore_repository_clone') {
      const repoName =
        typeof panel.form.values.repositoryName === 'string' ? panel.form.values.repositoryName.trim() : ''
      return {
        title: repoName ? fmt('status.cloneRepositoryName', { name: repoName }) : command(op),
        width: 660,
        height: 640,
        maxHeight: '92%',
        wide: true,
        icon: 'download',
        eyebrow: 'LORE CLONE',
        flushBody: true
      }
    }
    if (op === 'lore_push') {
      return { title: command(op), width: 460, maxHeight: 800, wide: false, flushBody: false }
    }
    if (op === 'lore_branch_create_from') {
      return {
        title: t('newBranch'),
        width: 500,
        maxHeight: 800,
        wide: true,
        icon: 'git-branch',
        eyebrow: t('pointer').toUpperCase(),
        flushBody: true
      }
    }
    if (op === 'lore_tag_create' || op === 'lore_tag_update') {
      return {
        title: t(op === 'lore_tag_update' ? 'editTag' : 'newTag'),
        width: 520,
        maxHeight: 800,
        wide: true,
        icon: 'tags',
        eyebrow: t('repositorySharedMetadata').toUpperCase(),
        flushBody: true
      }
    }
    if (op === 'lore_file_unmergeable_set') {
      return {
        title: t('setFileUnmergeable'),
        width: 500,
        maxHeight: 800,
        wide: true,
        icon: 'git-merge',
        eyebrow: t('workspace').toUpperCase(),
        flushBody: true
      }
    }
    if (op === 'lore_lock_file_acquire' || op === 'lore_lock_file_release') {
      return {
        title: command(op),
        width: 500,
        maxHeight: 800,
        wide: true,
        icon: 'lock-keyhole',
        eyebrow: t('collaborativeLocks').toUpperCase(),
        flushBody: true
      }
    }
    return { title: command(op), width: 630, height: 534, maxHeight: 800, wide: false, flushBody: false }
  }

  switch (panel.kind) {
    case 'settings':
      return {
        title: word('settings'),
        width: 920,
        height: 670,
        maxHeight: '95%',
        wide: true,
        icon: 'settings-2',
        eyebrow: word('clientMark'),
        flushBody: true
      }
    case 'tools':
      return {
        title: t('repositorySettings'),
        width: Math.min(960, desk.width() - 64),
        height: '93.5%',
        maxHeight: 700,
        wide: true,
        icon: 'database',
        eyebrow: word('toolMark'),
        flushBody: true
      }
    case 'graph':
      return {
        title: t('dependencyGraphCanvas'),
        width: 948,
        height: 608,
        maxHeight: 800,
        wide: false,
        flushBody: false
      }
    case 'references':
      return { title: word('actions'), width: 370, height: 534, maxHeight: 800, wide: false, flushBody: false }
    case 'log':
      return { title: word('historyForFile'), width: 630, height: 534, maxHeight: 800, wide: false, flushBody: false }
    case 'tagDetails':
      return { title: t('viewTagDetails'), width: 480, height: 360, maxHeight: 800, wide: false, flushBody: false }
    case 'result':
      return { title: command(panel.command), width: 630, height: 534, maxHeight: 800, wide: false, flushBody: false }
    case 'confirm': {
      const destructive = DESTRUCTIVE_CONFIRM_COMMANDS.has(panel.action.command)
      return {
        title: command(panel.action.command),
        width: 500,
        maxHeight: '85%',
        wide: true,
        icon: confirmIconFor(panel.action.command, destructive),
        iconTone: destructive ? 'destructive' : undefined,
        eyebrow: word('expected').toUpperCase(),
        flushBody: true
      }
    }
    case 'activity':
      return {
        title: word('operations'),
        width: 630,
        height: 534,
        maxHeight: 800,
        wide: true,
        icon: 'activity',
        eyebrow: t('session').toUpperCase(),
        flushBody: false
      }
    case 'about':
      return {
        title: appInfo().name || word('about'),
        width: 490,
        maxHeight: 800,
        wide: true,
        icon: 'panels-top-left',
        eyebrow: word('about').toUpperCase(),
        flushBody: true
      }
    case 'update': {
      const hasUpdateNotes = Boolean(updater.state().update?.notes?.trim())
      return {
        title: updater.state().update ? t('applicationUpdateAvailable') : t('applicationUpdates'),
        width: 520,
        height: hasUpdateNotes ? 480 : undefined,
        maxHeight: 800,
        wide: true,
        icon: 'refresh-cw',
        eyebrow: t('updateSectionLabel').toUpperCase(),
        flushBody: true
      }
    }
  }
}

export function Panels(p: { ui: UI }) {
  const { desk, word } = p.ui
  const pointerPanel = (panel: Popup) => (panel.kind === 'references' && panel.point ? panel : null)
  // 原生对话框栈只允许最上方接收输入。保留下层的组件实例，取消确认才不会丢失草稿、选区和滚动位置。
  const panels = computed(() => {
    const top = desk.popup()
    if (!top) return []
    return top.kind === 'confirm' && top.parent ? [top.parent, top] : [top]
  })
  return (
    <View style={{ width: 0, height: 0 }}>
      <Each of={panels()}>
        {(panel) => {
          const chrome = computed(() => describePanel(p.ui, panel()))
          return (
            <If
              when={pointerPanel(panel())}
              else={
                <Dialog
                  open
                  animation={reduceMotion() ? 'none' : 'fade'}
                  closeOnEscape
                  closeOnBackdropPress
                  onCancel={() => desk.closePanel(panel())}
                  onOpenChange={(event) => {
                    if (!event.open) desk.closePanel(panel())
                  }}
                  backdropTestID="dialog-backdrop"
                  accessibilityLabel={chrome().title}
                  style={{ width: '100%', height: '100%', alignItems: 'center', justifyContent: 'center' }}
                  backdropStyle={{ backgroundColor: token('overlay'), backdropFilter: 'blur(4px)' }}
                >
                  <View style={{ width: '100%', height: '100%', alignItems: 'center', justifyContent: 'center' }}>
                    <View
                      testID="dialog-dismiss-surface"
                      style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }}
                      onPress={() => desk.closePanel(panel())}
                    />
                    <View
                      testID="dialog-body"
                      style={{
                        backgroundColor: token('sheet'),
                        borderWidth: 1,
                        borderColor: token('lineStrong'),
                        borderRadius: 7,
                        overflow: 'hidden',
                        width: chrome().width,
                        height: chrome().height,
                        maxHeight: chrome().maxHeight
                      }}
                    >
                      <If when={!chrome().bareHeader}>
                        <View
                          class="gap-3 flex-row items-center"
                          style={{
                            height: chrome().wide ? 64 : 48,
                            paddingHorizontal: 14,
                            borderBottomWidth: 1,
                            borderColor: token('border')
                          }}
                        >
                          <If when={chrome().wide ? chrome().icon : undefined}>
                            {(iconName) => (
                              <View
                                class="items-center justify-center"
                                style={{
                                  height: 36,
                                  width: 36,
                                  borderRadius: 5,
                                  backgroundColor: token(
                                    chrome().iconTone === 'destructive' ? 'red' : 'secondary'
                                  ),
                                  borderWidth: 1,
                                  borderColor: token(
                                    chrome().iconTone === 'destructive' ? 'destructive' : 'lineStrong'
                                  )
                                }}
                              >
                                <Icon name={iconName()} size={18} tone={chrome().iconTone} />
                              </View>
                            )}
                          </If>
                          <View class="flex-1">
                            <If when={chrome().wide ? chrome().eyebrow : undefined}>
                              {(eyebrowText) => (
                                <Text
                                  style={{ fontSize: 10, fontFamily: 'monospace', color: token('muted-foreground') }}
                                >
                                  {eyebrowText()}
                                </Text>
                              )}
                            </If>
                            <Text class="text-foreground font-semibold" style={{ fontSize: 15, numberOfLines: 1 }}>
                              {chrome().title}
                            </Text>
                          </View>
                          <Tool
                            id="close-panel"
                            icon="x"
                            label={p.ui.t('close')}
                            onPress={() => desk.closePanel(panel())}
                          />
                        </View>
                      </If>
                      <View
                        style={{
                          flex: chrome().height === undefined ? undefined : 1,
                          padding: chrome().flushBody ? 0 : 16
                        }}
                      >
                        <Body ui={p.ui} panel={panel()} />
                      </View>
                    </View>
                  </View>
                </Dialog>
              }
            >
              {(item) => <ObjectActions ui={p.ui} target={item().target} point={item().point} align={item().align} />}
            </If>
          )
        }}
      </Each>
      <If when={desk.authUrl()}>
        {(prompt) => (
          <Dialog
            open
            animation="none"
            style={{ width: '100%', height: '100%', justifyContent: 'center', alignItems: 'center' }}
          >
            <View
              class="bg-card rounded-lg p-4"
              style={{ width: 460, gap: 12, borderWidth: 1, borderColor: token('lineStrong') }}
            >
              <View class="gap-2 flex-row items-center">
                <Text class="text-foreground text-sm font-semibold flex-1">{word('authPrompt')}</Text>
                <Tool id="close-auth-url" label={p.ui.t('close')} icon="x" onPress={() => desk.authUrl.set(null)} />
              </View>
              <View class="gap-2 flex-row items-center">
                <Text
                  class="text-foreground text-lg font-semibold flex-1"
                  style={{ userSelect: 'text', fontFamily: 'monospace' }}
                >
                  {prompt().code}
                </Text>
                <Action
                  id="copy-auth-code"
                  compact
                  glyph="copy"
                  label={word('copy')}
                  onPress={() => void Clipboard.writeText(prompt().code)}
                />
              </View>
              <Text class="text-muted-foreground text-xs" style={{ userSelect: 'text' }}>
                {prompt().url}
              </Text>
            </View>
          </Dialog>
        )}
      </If>
    </View>
  )
}

function About(p: { ui: UI }) {
  const { word, t, gateway, desk, updater } = p.ui
  const nshVersion = () => updater.nshVersion()
  const info = useRead(
    () => true,
    async () =>
      (await gateway.call('lore_runtime_info', {})).value as {
        libraryVersion: string
        integrationMode?: string
        sourceRevision: string
      }
  )
  async function link(action: 'application_open_project_repository' | 'application_open_project_releases') {
    try {
      await gateway.device(action)
    } catch {
      desk.error.set('native_external_failed')
      desk.popup.set(null)
    }
  }
  return (
    <View testID="about-panel" style={{ paddingHorizontal: 22, paddingVertical: 20, gap: 18 }}>
      <View class="items-center justify-center" style={{ paddingVertical: 4 }}>
        <Image testID="about-logo" src={icon} style={{ width: 96, height: 96 }} />
      </View>
      <View class="gap-2" style={{ padding: 12, borderWidth: 1, borderColor: token('border'), borderRadius: 4 }}>
        <View class="gap-2 flex-row">
          <Text class="text-muted-foreground text-xs" style={{ width: 130 }}>
            {t('applicationVersion')}
          </Text>
          <Text class="text-foreground text-xs" style={{ flex: 1 }}>
            {appInfo().version}
          </Text>
        </View>
        <If when={nshVersion()}>
          {(version) => (
            <View class="gap-2 flex-row" testID="about-nsh-version">
              <Text class="text-muted-foreground text-xs" style={{ width: 130 }}>
                Native Shell
              </Text>
              <Text class="text-foreground text-xs" style={{ flex: 1 }}>
                {version()}
              </Text>
            </View>
          )}
        </If>
        <If when={info.value()}>
          {(runtime) => (
            <>
              <View class="gap-2 flex-row">
                <Text class="text-muted-foreground text-xs" style={{ width: 130 }}>
                  Lore Core
                </Text>
                <Text class="text-foreground text-xs" style={{ flex: 1 }}>
                  {runtime().libraryVersion}
                </Text>
              </View>
              <If when={runtime().integrationMode}>
                <View class="gap-2 flex-row">
                  <Text class="text-muted-foreground text-xs" style={{ width: 130 }}>
                    {p.ui.field('integrationMode')}
                  </Text>
                  <Text class="text-foreground text-xs" style={{ flex: 1 }}>
                    {runtime().integrationMode}
                  </Text>
                </View>
              </If>
              <View class="gap-2 flex-row">
                <Text class="text-muted-foreground text-xs" style={{ width: 130 }}>
                  {t('sourceRevision')}
                </Text>
                <Text class="text-foreground text-xs" style={{ flex: 1, fontFamily: 'monospace' }}>
                  {runtime().sourceRevision.slice(0, 12)}
                </Text>
              </View>
            </>
          )}
        </If>
      </View>
      <View testID="about-actions" class="gap-2 flex-row items-center justify-center" style={{ flexWrap: 'wrap' }}>
        <Action
          id="project"
          glyph="github"
          label={word('project')}
          onPress={() => void link('application_open_project_repository')}
        />
        <Action
          id="releases"
          glyph="external-link"
          label={word('releases')}
          onPress={() => void link('application_open_project_releases')}
        />
      </View>
    </View>
  )
}

function UpdatePanel(p: { ui: UI }) {
  const { t, fmt, word, desk, gateway, updater } = p.ui
  const currentVersion = () => appInfo().version || '—'
  const u = () => updater.state()
  const percent = () => computeUpdatePercent(u().progress)
  // 单独派生发布说明文本，避免下载进度频繁刷新时触发 Markdown 重解析与滚动跳动。
  const releaseNotes = computed(() => u().update?.notes?.trim() || '')
  const availableVersion = () => u().update?.version || (u().phase === 'up-to-date' ? currentVersion() : '—')
  const openReleases = () => void gateway.device('application_open_project_releases').catch(() => {})
  const statusText = () =>
    u().phase === 'checking'
      ? t('checkingForUpdates')
      : u().phase === 'unsupported'
        ? t('updatesOnlyDesktopRelease')
        : u().phase === 'up-to-date'
          ? t('latestVersionInstalled')
          : u().phase === 'downloading'
            ? percent() !== null
              ? fmt('status.downloadingUpdatePercent', { percent: percent() })
              : t('downloadingUpdate')
            : u().phase === 'installing'
              ? t('installingUpdate')
              : u().phase === 'staged-on-quit'
                ? t('updateScheduledOnQuit')
                : u().phase === 'available'
                  ? u().update?.canInstall
                    ? t('updateReadyDescription')
                    : t('updateManualDownloadHint')
                  : u().phase === 'error'
                    ? u().signatureInvalid
                      ? t('updateSignatureVerificationFailed')
                      : u().errorPhase === 'install'
                        ? t('updateInstallFailedDescription')
                        : t('updateCheckFailedDescription')
                    : t('automaticUpdateCheckDescription')

  return (
    <View testID="update-panel" style={{ flex: releaseNotes() ? 1 : undefined, minHeight: 0 }}>
      <View
        style={{
          flex: releaseNotes() ? 1 : undefined,
          minHeight: 0,
          padding: 16,
          gap: 14
        }}
      >
        {/* 对齐原版两列版本对照卡（当前版本 | 可用版本 + 发布页图标入口）。 */}
        <View
          testID="update-versions"
          class="flex-row"
          style={{
            borderWidth: 1,
            borderRadius: 5,
            borderColor: token('border'),
            backgroundColor: token('subtle'),
            overflow: 'hidden'
          }}
        >
          <View style={{ flex: 1, minWidth: 0, paddingHorizontal: 12, paddingVertical: 11, gap: 4 }}>
            <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{t('currentVersion')}</Text>
            <Text
              style={{
                fontSize: 13,
                fontFamily: 'monospace',
                color: token('foreground'),
                numberOfLines: 1
              }}
            >
              {currentVersion()}
            </Text>
          </View>
          <View
            class="flex-row items-center"
            style={{
              flex: 1,
              minWidth: 0,
              paddingHorizontal: 12,
              paddingVertical: 11,
              gap: 8,
              borderLeftWidth: 1,
              borderColor: token('border')
            }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{t('availableVersion')}</Text>
              <Text
                style={{
                  fontSize: 13,
                  fontFamily: 'monospace',
                  color: token('foreground'),
                  numberOfLines: 1
                }}
              >
                {availableVersion()}
              </Text>
            </View>
            <Tool id="update-releases-link" icon="github" label={word('releases')} onPress={openReleases} />
          </View>
        </View>

        <Text
          style={{
            fontSize: 12,
            lineHeight: 18,
            color: token(u().phase === 'error' ? 'destructive' : 'soft')
          }}
        >
          {statusText()}
        </Text>

        <If when={u().phase === 'downloading'}>
          <View class="gap-1.5">
            <View
              accessibilityLabel={t('updateDownloadProgress')}
              style={{
                height: 6,
                borderRadius: 3,
                overflow: 'hidden',
                backgroundColor: token('secondary'),
                borderWidth: 1,
                borderColor: token('border')
              }}
            >
              <View
                style={{
                  height: '100%',
                  width: `${percent() ?? 15}%`,
                  backgroundColor: token('primary')
                }}
              />
            </View>
            <If when={u().progress}>
              {(progress) => (
                <Text style={{ fontSize: 11, fontFamily: 'monospace', color: token('muted-foreground') }}>
                  {progress().total
                    ? `${formatBytes(progress().received)} / ${formatBytes(progress().total!)}`
                    : formatBytes(progress().received)}
                </Text>
              )}
            </If>
          </View>
        </If>

        <If when={u().phase === 'error' && u().errorDetail}>
          <View
            class="p-2"
            style={{
              borderWidth: 1,
              borderRadius: 4,
              borderColor: token('destructive'),
              backgroundColor: token('subtle')
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontFamily: 'monospace',
                color: token('destructive'),
                userSelect: 'text'
              }}
            >
              {u().errorDetail ?? ''}
            </Text>
          </View>
        </If>

        <If when={releaseNotes()}>
          {(notes) => (
            <View
              testID="update-release-notes-section"
              style={{
                flex: 1,
                minHeight: 0,
                borderWidth: 1,
                borderRadius: 5,
                borderColor: token('border'),
                backgroundColor: token('subtle'),
                overflow: 'hidden'
              }}
            >
              <View style={{ paddingHorizontal: 12, paddingTop: 10, paddingBottom: 6 }}>
                <Text class="text-foreground font-semibold" style={{ fontSize: 11 }}>
                  {t('releaseNotes')}
                </Text>
              </View>
              <Scroll
                testID="update-release-notes"
                style={{ flex: 1, minHeight: 0 }}
                contentStyle={{ paddingHorizontal: 12, paddingBottom: 12 }}
              >
                <TextView
                  testID="update-release-notes-content"
                  markdown={notes()}
                  selectable
                  links="open"
                  renderImage={(img) => (
                    <Text style={{ fontSize: 11, color: token('muted-foreground') }}>
                      {img.alt ? `[${img.alt}]` : ''}
                    </Text>
                  )}
                  styles={{
                    root: { fontSize: 12, lineHeight: 18, color: token('foreground') },
                    paragraph: { fontSize: 12, lineHeight: 18, color: token('soft') },
                    heading: { color: token('foreground'), fontWeight: '600' },
                    heading1: { fontSize: 15, lineHeight: 22 },
                    heading2: { fontSize: 14, lineHeight: 20 },
                    heading3: { fontSize: 13, lineHeight: 19 },
                    strong: { color: token('foreground'), fontWeight: '600' },
                    code: {
                      fontFamily: 'monospace',
                      fontSize: 11,
                      backgroundColor: token('background')
                    },
                    codeBlock: {
                      backgroundColor: token('background'),
                      borderColor: token('border')
                    },
                    codeBlockCode: { fontFamily: 'monospace', fontSize: 11 },
                    link: { color: token('brand') },
                    blockquote: { borderColor: token('lineStrong') }
                  }}
                />
              </Scroll>
            </View>
          )}
        </If>
      </View>

      <View
        testID="update-actions"
        class="gap-2 flex-row items-center justify-end"
        style={{
          paddingHorizontal: 16,
          paddingVertical: 11,
          borderTopWidth: 1,
          borderColor: token('border'),
          backgroundColor: token('subtle'),
          flexWrap: 'wrap'
        }}
      >
        <If when={u().phase === 'downloading'}>
          <Action id="update-cancel-download" label={t('cancel')} onPress={() => updater.cancelDownload()} />
        </If>
        <If when={u().phase === 'installing'}>
          <Action id="update-installing" primary disabled label={t('installingUpdate')} onPress={() => {}} />
        </If>
        <If when={u().phase === 'available'}>
          <Action id="update-remind-later" label={t('remindMeLater')} onPress={() => desk.closePanel()} />
          <If when={u().update?.canInstall}>
            <Action
              id="update-install-on-quit"
              label={t('installUpdateOnQuit')}
              onPress={() => void updater.downloadAndInstall('quit')}
            />
            <Action
              id="update-install-restart"
              primary
              glyph="download"
              label={t('downloadInstallAndRestart')}
              onPress={() => void updater.downloadAndInstall('restart')}
            />
          </If>
          <If when={!u().update?.canInstall}>
            <Action
              id="update-open-releases"
              primary
              glyph="external-link"
              label={word('releases')}
              onPress={openReleases}
            />
          </If>
        </If>
        <If when={u().phase === 'error'}>
          <Action id="update-close-error" label={t('close')} onPress={() => desk.closePanel()} />
          <If when={u().errorPhase === 'install' && u().update?.canInstall}>
            <Action
              id="update-retry-install"
              primary
              glyph="download"
              label={t('retryDownloadInstallAndRestart')}
              onPress={() => void updater.downloadAndInstall('restart')}
            />
          </If>
          <If when={!(u().errorPhase === 'install' && u().update?.canInstall)}>
            <Action
              id="update-retry-check"
              primary
              glyph="refresh-cw"
              label={t('retry')}
              onPress={() => void updater.check({ quiet: false })}
            />
          </If>
        </If>
        <If when={u().phase === 'idle' || u().phase === 'up-to-date' || u().phase === 'checking'}>
          <Action
            id="update-recheck"
            glyph="refresh-cw"
            disabled={u().phase === 'checking'}
            label={u().phase === 'checking' ? t('checkingForUpdates') : t('checkForUpdates')}
            onPress={() => void updater.check({ quiet: false })}
          />
          <Action id="update-close" label={t('close')} onPress={() => desk.closePanel()} />
        </If>
        <If when={u().phase === 'unsupported'}>
          <Action id="update-close-dev" label={t('close')} onPress={() => desk.closePanel()} />
        </If>
        <If when={u().phase === 'staged-on-quit'}>
          <Action id="update-close-staged" primary label={t('close')} onPress={() => desk.closePanel()} />
        </If>
      </View>
    </View>
  )
}
