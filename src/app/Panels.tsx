import {
  appInfo,
  Clipboard,
  Image,
  reduceMotion,
  keymap,
  cleanup,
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
import type { Command } from '../services/lore/nativeGateway'
import { ClientSettings } from '../settings/ClientSettings'
import { RepositorySettings } from '../settings/RepositorySettings'
import { formatBytes } from '../shared/portable'
import { Tool, Icon, type Glyph } from '../ui/Surface'
import { Action, Note, type UI } from '../ui/ui'
import { DependencyView } from '../views/DependencyView'
import { useRead } from '../views/Preview'
import type { Word, Popup } from './desk'
import { Details, FormPanel, ResultRows } from './Forms'
import { FileLog, ObjectActions } from './Objects'
import { ServerDialog } from './ServerDialog'

/** 只列有实际入口的工具。依赖所选对象和工作区快照的操作必须从相应上下文启动。 */
const groups = [
  ['config', ['lore_repository_config_update', 'lore_repository_rename', 'lore_repository_publish', 'lore_scope']],
  ['viewRules', ['lore_repository_view_get', 'lore_repository_view_preview', 'lore_repository_view_apply']],
  ['layers', ['lore_layer_list', 'lore_layer_list_staged', 'lore_layer_add', 'lore_layer_remove']],
  [
    'links',
    [
      'lore_link_list',
      'lore_link_list_staged',
      'lore_link_info',
      'lore_link_add',
      'lore_link_update',
      'lore_link_remove'
    ]
  ],
  [
    'dependencies',
    [
      'lore_file_dependency_list',
      'lore_file_dependency_add',
      'lore_file_dependency_remove',
      'lore_file_unmergeable_show',
      'lore_file_unmergeable_set'
    ]
  ],
  ['locks', ['lore_lock_file_query', 'lore_lock_file_status', 'lore_lock_file_acquire', 'lore_lock_file_release']],
  [
    'branchTools',
    ['lore_branch_info', 'lore_branch_diff', 'lore_branch_latest_list', 'lore_branch_protection_info', 'lore_tag_list']
  ],
  [
    'revisionTools',
    ['lore_revision_find', 'lore_revision_history', 'lore_revision_info', 'lore_revision_diff', 'lore_file_history']
  ],
  ['metadataTools', ['lore_metadata_list']],
  [
    'instances',
    [
      'lore_repository_instance_list',
      'lore_repository_instance_clone',
      'lore_repository_instance_update_path',
      'lore_repository_instance_prune',
      'lore_shared_store_info',
      'lore_shared_store_list',
      'lore_shared_store_create',
      'lore_shared_store_set_use_automatically'
    ]
  ],
  [
    'maintenance',
    [
      'lore_repository_verify',
      'lore_repository_verify_fragment',
      'lore_repository_dump',
      'lore_repository_gc',
      'lore_runtime_info'
    ]
  ],
  [
    'server',
    [
      'lore_repository_list',
      'lore_repository_info_remote',
      'lore_repository_clone',
      'lore_repository_initialize',
      'lore_sync',
      'lore_push'
    ]
  ]
] as const satisfies readonly (readonly [Word, readonly Command[]])[]

function commandDefaults(ui: UI, op: Command) {
  const { desk, state } = ui
  const current = state().revision
  const defaults: Record<string, unknown> = {}
  if (op === 'lore_scope') defaults.mode = 'info'
  if (op === 'lore_metadata_list') defaults.scope = 'repository'
  if (op === 'lore_revision_info' || op === 'lore_revision_diff' || op === 'lore_file_history')
    defaults.revision = current?.revision
  if (op === 'lore_revision_diff') {
    defaults.targetRevision = current?.revision
    defaults.sourceRevision = current?.parentIds[0]
  }
  if (op === 'lore_file_unmergeable_set') defaults.decision = 'auto'
  if (op === 'lore_repository_instance_clone') defaults.dryRun = true
  if (op === 'lore_repository_publish') defaults.repositoryName = desk.root().split(/[\\/]/).at(-1)
  return defaults
}
function launch(ui: UI, op: Command) {
  if (op === 'lore_auth_list') {
    ui.desk.popup.set({ kind: 'settings', page: 'accounts' })
    return
  }
  ui.desk.form(op, commandDefaults(ui, op))
}
const toolIcons = {
  config: 'settings-2',
  viewRules: 'sliders-horizontal',
  layers: 'layers',
  links: 'link',
  dependencies: 'network',
  locks: 'lock-keyhole',
  branchTools: 'cloud-cog',
  revisionTools: 'history',
  metadataTools: 'database',
  instances: 'activity',
  maintenance: 'shield-check',
  server: 'server'
} satisfies Record<(typeof groups)[number][0], Glyph>

function Search(p: { ui: UI; mode: 'commands' | 'search' }) {
  const { desk, word, t, command, state, controller } = p.ui
  const query = signal('')
  const active = signal(0)
  const list = signal<ListRef | null>(null)
  const palette = p.mode === 'commands'
  // 搜索输入框可能先消费 Esc 来结束编辑。只在该弹层存活时安装快捷键，
  // 避免依赖事件能跨原生对话框边界冒泡，关闭后其他输入框恢复默认处理。
  cleanup(keymap.bind('escape', () => desk.popup.set(null), { when: 'always', overFocused: true }))
  const placeholder = () => t(palette ? 'typeACommandOrSearchActions' : 'searchRevisionsBranchesOrFilePaths')
  const rows = computed(() => {
    const term = query().trim().toLowerCase()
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
          [2, 'layers', 'layers'],
          [3, 'link', 'links'],
          [4, 'network', 'dependencies'],
          [5, 'lock-keyhole', 'collaborativeLocks'],
          [6, 'cloud-cog', 'branchCollaboration'],
          [7, 'history', 'revisionRecovery'],
          [8, 'database', 'metadata'],
          [9, 'stethoscope', 'advancedDiagnostics'],
          [10, 'shield-check', 'maintenance']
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
      if (ws)
        for (const [group, ops] of groups)
          for (const op of ops) add(toolIcons[group], command(op), word(group), () => launch(p.ui, op))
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
  function choose(index: number) {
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
          onChange={(e) => {
            query.set(e.value)
            active.set(0)
            if (rows().length) list()?.scrollToIndex({ index: 0, viewPosition: 0, animated: false })
          }}
          onSubmit={() => choose(active())}
        />
        <Tool id="close-panel" label={t('close')} icon="x" onPress={() => desk.popup.set(null)} />
      </View>
      <If when={!rows().length}>
        <View class="gap-2 p-6 flex-1 items-center justify-center">
          <Icon name={palette ? 'command' : 'search'} size={24} tone="faint" />
          <Text class="text-foreground text-xs font-semibold">
            {!palette && !query().trim() ? t('enterAKeywordToStartSearching') : t('noMatchingResults')}
          </Text>
          <Text class="text-muted-foreground text-xs">
            {!palette && !query().trim()
              ? t('searchLimitedCurrentlyLoadedRepository_c907')
              : t('tryTitleAuthorIdBranch_90ac')}
          </Text>
        </View>
      </If>
      <If when={rows().length > 0}>
        <List
          each={rows()}
          keyExtractor={(_, i) => String(i)}
          ref={(r) => {
            list.set(r)
          }}
          estimatedItemSize={43}
          style={{ flex: 1, padding: 6 }}
        >
          {(item, i) => (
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
                backgroundColor: active() === i() ? token('accent') : 'transparent'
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
                <Icon name={item().icon} tone={active() === i() ? 'foreground' : 'muted-foreground'} />
              </View>
              <View class="gap-1 flex-1">
                <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                  {item().label}
                </Text>
                <Text
                  style={{ fontSize: 10, numberOfLines: 1, textOverflow: 'ellipsis', color: token('muted-foreground') }}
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
              <If when={i() === active()}>
                <Icon name="corner-down-left" tone="muted-foreground" size={13} />
              </If>
            </View>
          )}
        </List>
      </If>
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

function Body(p: { ui: UI; panel: Popup }) {
  const { desk, command, word } = p.ui
  const panel = p.panel
  if (panel.kind === 'tools') return <RepositorySettings ui={p.ui} initial={panel.initial} />
  if (panel.kind === 'graph') return <DependencyView ui={p.ui} args={panel.args} />
  if (panel.kind === 'about') return <About ui={p.ui} />
  if (panel.kind === 'update') return <UpdatePanel ui={p.ui} />
  if (panel.kind === 'form') {
    if (panel.form.command === 'lore_repository_list') return <ServerDialog ui={p.ui} form={panel.form} />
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
            <Each of={desk.history()} key="index">
              {(item) => {
                const icon = phaseIcon(item().phase)
                return (
                  <View class="border-border gap-1 py-2 border-b">
                    <View class="gap-2 flex-row items-center">
                      <Icon name={icon.name} size={14} tone={icon.tone} />
                      <Text class="text-foreground text-xs font-semibold flex-1">{command(item().command)}</Text>
                      <Text class="text-muted-foreground text-xs">{word(item().phase)}</Text>
                      <Text style={{ fontSize: 10, color: token('faint'), fontFamily: 'monospace' }}>
                        {new Date(item().start).toLocaleTimeString(p.ui.language())}
                      </Text>
                    </View>
                    <Text class="text-muted-foreground text-xs">{item().root}</Text>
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
    const destructive = new Set<Command>([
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
    ]).has(panel.action.command)
    return (
      <View class="gap-3 flex-1">
        <Text class="text-foreground text-sm">{word(panel.impact)}</Text>
        <If when={panel.pushBranch}>
          <Text class="text-muted-foreground text-xs">{word('askPush') + ' · ' + panel.pushBranch}</Text>
        </If>
        <Scroll style={{ flex: 1 }}>
          <Details ui={p.ui} values={panel.action.args} />
        </Scroll>
        <View class="gap-2 pt-3 flex-row items-center" style={{ borderTopWidth: 1, borderColor: token('border') }}>
          <View class="flex-1" />
          <Action id="cancel" label={word('cancel')} onPress={() => desk.closePanel(panel)} />
          <Action
            id="confirm"
            primary={!destructive}
            danger={destructive}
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
  return <Note text={word('about')} />
}

export function Panels(p: { ui: UI }) {
  const { desk, word, command } = p.ui
  const searchPanel = (panel: Popup) => panel.kind === 'commands' || panel.kind === 'search'
  const serverPanel = (panel: Popup) => panel.kind === 'form' && panel.form.command === 'lore_repository_list'
  const pointerPanel = (panel: Popup) => (panel.kind === 'references' && panel.point ? panel : null)
  const wide = (panel: Popup) =>
    panel.kind === 'settings' ||
    panel.kind === 'tools' ||
    panel.kind === 'about' ||
    panel.kind === 'update' ||
    panel.kind === 'activity' ||
    serverPanel(panel)
  // 原生对话框栈只允许最上方接收输入。保留下层的组件实例，取消确认才不会丢失草稿、选区和滚动位置。
  const panels = computed(() => {
    const top = desk.popup()
    if (!top) return []
    return top.kind === 'confirm' && top.parent ? [top.parent, top] : [top]
  })
  function title(panel: Popup) {
    switch (panel.kind) {
      case 'tools':
        return p.ui.t('repositorySettings')
      case 'graph':
        return p.ui.t('dependencyGraphCanvas')
      case 'form':
        return serverPanel(panel) ? p.ui.t('serverRepositories') : command(panel.form.command)
      case 'references':
        return word('actions')
      case 'log':
        return word('historyForFile')
      case 'tagDetails':
        return p.ui.t('viewTagDetails')
      case 'result':
        return command(panel.command)
      case 'confirm':
        return command(panel.action.command)
      case 'activity':
        return word('operations')
      case 'about':
        return appInfo().name || word('about')
      case 'update':
        return p.ui.updater.state().update ? p.ui.t('applicationUpdateAvailable') : p.ui.t('applicationUpdates')
      default:
        return word(panel.kind)
    }
  }
  return (
    <View style={{ width: 0, height: 0 }}>
      <Each of={panels()}>
        {(panel) => (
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
                accessibilityLabel={title(panel())}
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
                      width: searchPanel(panel())
                        ? 560
                        : serverPanel(panel())
                          ? 610
                          : panel().kind === 'settings'
                            ? 920
                            : panel().kind === 'tools'
                              ? Math.min(960, desk.width() - 64)
                              : panel().kind === 'graph'
                                ? 948
                                : panel().kind === 'references'
                                  ? 370
                                  : panel().kind === 'about'
                                    ? 490
                                    : panel().kind === 'update'
                                      ? 560
                                      : panel().kind === 'tagDetails'
                                        ? 480
                                        : 630,
                      height: searchPanel(panel())
                        ? 494
                        : serverPanel(panel())
                          ? 580
                          : panel().kind === 'settings'
                            ? 670
                            : panel().kind === 'tools'
                              ? '93.5%'
                              : panel().kind === 'graph'
                                ? 608
                                : panel().kind === 'tagDetails'
                                  ? 360
                                  : panel().kind === 'about'
                                    ? 480
                                    : panel().kind === 'update'
                                      ? 480
                                      : 534,
                      maxHeight:
                        panel().kind === 'settings'
                          ? '95%'
                          : panel().kind === 'tools'
                            ? 700
                            : serverPanel(panel())
                              ? 680
                              : 800
                    }}
                  >
                    <If when={!searchPanel(panel())}>
                      <View
                        class="gap-3 flex-row items-center"
                        style={{
                          height: wide(panel()) ? 64 : 48,
                          paddingHorizontal: 14,
                          borderBottomWidth: 1,
                          borderColor: token('border')
                        }}
                      >
                        <If when={wide(panel())}>
                          <View
                            class="items-center justify-center"
                            style={{
                              height: 36,
                              width: 36,
                              borderRadius: 5,
                              backgroundColor: token('secondary'),
                              borderWidth: 1,
                              borderColor: token('lineStrong')
                            }}
                          >
                            <Icon
                              name={
                                serverPanel(panel())
                                  ? 'cloud-cog'
                                  : panel().kind === 'settings'
                                    ? 'settings-2'
                                    : panel().kind === 'tools'
                                      ? 'database'
                                      : panel().kind === 'activity'
                                        ? 'activity'
                                        : panel().kind === 'update'
                                          ? 'refresh-cw'
                                          : 'panels-top-left'
                              }
                              size={18}
                            />
                          </View>
                        </If>
                        <View class="flex-1">
                          <If when={wide(panel())}>
                            <Text style={{ fontSize: 10, fontFamily: 'monospace', color: token('muted-foreground') }}>
                              {serverPanel(panel())
                                ? p.ui.word('remoteMark')
                                : panel().kind === 'settings'
                                  ? p.ui.word('clientMark')
                                  : panel().kind === 'tools'
                                    ? p.ui.word('toolMark')
                                    : panel().kind === 'activity'
                                      ? p.ui.t('session').toUpperCase()
                                      : panel().kind === 'update'
                                        ? p.ui.t('updateSectionLabel').toUpperCase()
                                        : p.ui.word('about').toUpperCase()}
                            </Text>
                          </If>
                          <Text class="text-foreground font-semibold" style={{ fontSize: 15, numberOfLines: 1 }}>
                            {title(panel())}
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
                        flex: 1,
                        padding:
                          panel().kind === 'settings' ||
                          panel().kind === 'tools' ||
                          searchPanel(panel()) ||
                          serverPanel(panel())
                            ? 0
                            : 16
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
        )}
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
  const { word, t, gateway, desk } = p.ui
  const info = useRead(
    () => true,
    async () => ({
      runtime: (await gateway.call('lore_runtime_info', {})).value as {
        libraryVersion: string
        integrationMode?: string
        sourceRevision: string
      },
      logs: await gateway.device<{ directoryPath?: string; directory?: string }>('application_log_info')
    })
  )
  async function link(
    action:
      'application_log_open_directory' | 'application_open_project_repository' | 'application_open_project_releases'
  ) {
    try {
      await gateway.device(action)
    } catch {
      desk.error.set('native_external_failed')
      desk.popup.set(null)
    }
  }
  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ padding: 24, gap: 16 }}>
      <View
        class="gap-3 flex-row items-center"
        style={{ paddingBottom: 14, borderBottomWidth: 1, borderColor: token('border') }}
      >
        <Image src={icon} style={{ width: 64, height: 64 }} />
        <View class="gap-1 flex-1">
          <Text class="text-foreground font-semibold" style={{ fontSize: 18 }}>
            {appInfo().name}
          </Text>
          <Text class="text-muted-foreground text-xs">{appInfo().version}</Text>
          <Text class="text-muted-foreground text-xs">{t('nativeDesktopClientLoreNsh')}</Text>
        </View>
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
        <If when={info.value()}>
          {(data) => (
            <>
              <View class="gap-2 flex-row">
                <Text class="text-muted-foreground text-xs" style={{ width: 130 }}>
                  Lore Core
                </Text>
                <Text class="text-foreground text-xs" style={{ flex: 1 }}>
                  {data().runtime.libraryVersion}
                </Text>
              </View>
              <If when={data().runtime.integrationMode}>
                <View class="gap-2 flex-row">
                  <Text class="text-muted-foreground text-xs" style={{ width: 130 }}>
                    {p.ui.field('integrationMode')}
                  </Text>
                  <Text class="text-foreground text-xs" style={{ flex: 1 }}>
                    {data().runtime.integrationMode}
                  </Text>
                </View>
              </If>
              <View class="gap-2 flex-row">
                <Text class="text-muted-foreground text-xs" style={{ width: 130 }}>
                  {t('sourceRevision')}
                </Text>
                <Text class="text-foreground text-xs" style={{ flex: 1, fontFamily: 'monospace' }}>
                  {data().runtime.sourceRevision.slice(0, 12)}
                </Text>
              </View>
              <View class="gap-2 flex-row">
                <Text class="text-muted-foreground text-xs" style={{ width: 130 }}>
                  {word('logs')}
                </Text>
                <Text class="text-foreground text-xs" style={{ flex: 1, userSelect: 'text' }}>
                  {data().logs.directoryPath ?? data().logs.directory ?? ''}
                </Text>
              </View>
            </>
          )}
        </If>
      </View>
      <View class="gap-2 flex-row" style={{ flexWrap: 'wrap' }}>
        <Action
          id="project"
          glyph="code"
          label={word('project')}
          onPress={() => void link('application_open_project_repository')}
        />
        <Action
          id="releases"
          glyph="external-link"
          label={word('releases')}
          onPress={() => void link('application_open_project_releases')}
        />
        <Action
          id="logs"
          glyph="folder-open"
          label={word('logs')}
          onPress={() => void link('application_log_open_directory')}
        />
        <Action
          id="updates"
          glyph="refresh-cw"
          label={word('update')}
          onPress={() => {
            p.ui.desk.popup.set({ kind: 'update' })
            void p.ui.updater.check({ quiet: false })
          }}
        />
      </View>
    </Scroll>
  )
}

function UpdatePanel(p: { ui: UI }) {
  const { t, fmt, word, desk, gateway, updater } = p.ui
  const currentVersion = () => appInfo().version || '0.0.0'
  const u = () => updater.state()
  const percent = () => computeUpdatePercent(u().progress)
  // 单独派生发布说明文本，避免下载进度频繁刷新时触发 Markdown 重解析与滚动跳动。
  const releaseNotes = computed(() => u().update?.notes?.trim() || '')
  const openReleases = () => void gateway.device('application_open_project_releases').catch(() => {})
  return (
    <View testID="update-panel" class="flex-1 gap-3">
      <View
        class="p-3 gap-1"
        style={{
          borderWidth: 1,
          borderRadius: 4,
          borderColor: token('border'),
          backgroundColor: token('subtle')
        }}
      >
        <Text class="text-foreground font-semibold text-xs">
          {u().update
            ? fmt('status.updateVersionAvailable', {
                current: currentVersion(),
                available: u().update!.version
              })
            : `${appInfo().name || 'Lore Client'} ${currentVersion()}`}
        </Text>
        <Text class="text-muted-foreground text-xs">
          {u().phase === 'checking'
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
                          : t('automaticUpdateCheckDescription')}
        </Text>
      </View>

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

      {/* 有发布说明时由说明滚动区独占全部剩余高度；仅无说明时用占位视图把底部按钮顶到底边。 */}
      <If when={releaseNotes()} else={<View class="flex-1" />}>
        {(notes) => (
          <View testID="update-release-notes-section" class="flex-1 gap-1.5" style={{ minHeight: 0 }}>
            <Text class="text-muted-foreground font-semibold" style={{ fontSize: 11 }}>
              {t('releaseNotes')}
            </Text>
            <Scroll
              testID="update-release-notes"
              style={{
                flex: 1,
                minHeight: 0,
                borderWidth: 1,
                borderRadius: 4,
                borderColor: token('border'),
                backgroundColor: token('background')
              }}
              contentStyle={{ padding: 12 }}
            >
              <TextView
                testID="update-release-notes-content"
                markdown={notes()}
                selectable
                links="report"
                renderImage={(img) => (
                  <Text style={{ fontSize: 11, color: token('muted-foreground') }}>
                    {img.alt ? `[${img.alt}]` : ''}
                  </Text>
                )}
                styles={{
                  root: { fontSize: 12, lineHeight: 18, color: token('foreground') },
                  paragraph: { fontSize: 12, lineHeight: 18, color: token('soft') },
                  heading: { color: token('foreground'), fontWeight: '600' },
                  code: {
                    fontFamily: 'monospace',
                    fontSize: 11,
                    backgroundColor: token('subtle')
                  },
                  codeBlock: {
                    backgroundColor: token('subtle'),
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

      <View testID="update-actions" class="gap-2 flex-row items-center justify-end" style={{ flexWrap: 'wrap' }}>
        <If when={u().phase === 'downloading'}>
          <Action id="update-cancel-download" label={t('cancel')} onPress={() => updater.cancelDownload()} />
        </If>
        <If when={u().phase === 'available'}>
          <Action id="update-remind-later" label={t('remindMeLater')} onPress={desk.closePanel} />
          <If when={u().update?.canInstall}>
            <Action
              id="update-install-on-quit"
              label={t('installUpdateOnQuit')}
              onPress={() => void updater.downloadAndInstall('quit')}
            />
            <Action
              id="update-install-restart"
              primary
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
          <Action
            id="update-open-releases-error"
            glyph="external-link"
            label={word('releases')}
            onPress={openReleases}
          />
          <If when={u().errorPhase === 'install' && u().update?.canInstall}>
            <Action
              id="update-retry-install"
              primary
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
        <If when={u().phase === 'idle' || u().phase === 'up-to-date'}>
          <Action
            id="update-recheck"
            glyph="refresh-cw"
            label={t('checkForUpdates')}
            onPress={() => void updater.check({ quiet: false })}
          />
          <Action id="update-close" label={t('close')} onPress={desk.closePanel} />
        </If>
        <If when={u().phase === 'unsupported'}>
          <Action id="update-open-releases-dev" glyph="external-link" label={word('releases')} onPress={openReleases} />
          <Action id="update-close-dev" label={t('close')} onPress={desk.closePanel} />
        </If>
        <If when={u().phase === 'staged-on-quit'}>
          <Action id="update-close-staged" primary label={t('close')} onPress={desk.closePanel} />
        </If>
      </View>
    </View>
  )
}
