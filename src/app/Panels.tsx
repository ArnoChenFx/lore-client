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
import { BranchCreateForm, Details, FileMergeabilityForm, FormPanel, LockFilesForm, ResultRows, TagForm } from './Forms'
import { FileLog, ObjectActions } from './Objects'
import { ServerDialog } from './ServerDialog'

function Search(p: { ui: UI; mode: 'commands' | 'search' }) {
  const { desk, word, t, state, controller } = p.ui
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
  const pushPanel = (panel: Popup) => panel.kind === 'form' && panel.form.command === 'lore_push'
  const branchCreatePanel = (panel: Popup) => panel.kind === 'form' && panel.form.command === 'lore_branch_create_from'
  const tagPanel = (panel: Popup) =>
    panel.kind === 'form' && (panel.form.command === 'lore_tag_create' || panel.form.command === 'lore_tag_update')
  const mergeabilityPanel = (panel: Popup) =>
    panel.kind === 'form' && panel.form.command === 'lore_file_unmergeable_set'
  const lockFilesPanel = (panel: Popup) =>
    panel.kind === 'form' &&
    (panel.form.command === 'lore_lock_file_acquire' || panel.form.command === 'lore_lock_file_release')
  const pointerPanel = (panel: Popup) => (panel.kind === 'references' && panel.point ? panel : null)
  const hasUpdateNotes = () => Boolean(p.ui.updater.state().update?.notes?.trim())
  const autoHeightPanel = (panel: Popup) =>
    panel.kind === 'about' ||
    pushPanel(panel) ||
    branchCreatePanel(panel) ||
    tagPanel(panel) ||
    mergeabilityPanel(panel) ||
    lockFilesPanel(panel) ||
    (panel.kind === 'update' && !hasUpdateNotes())
  const wide = (panel: Popup) =>
    panel.kind === 'settings' ||
    panel.kind === 'tools' ||
    panel.kind === 'about' ||
    panel.kind === 'update' ||
    panel.kind === 'activity' ||
    serverPanel(panel) ||
    branchCreatePanel(panel) ||
    tagPanel(panel) ||
    mergeabilityPanel(panel) ||
    lockFilesPanel(panel)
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
        return serverPanel(panel)
          ? p.ui.t('serverRepositories')
          : branchCreatePanel(panel)
            ? p.ui.t('newBranch')
            : tagPanel(panel)
              ? p.ui.t(panel.form.command === 'lore_tag_update' ? 'editTag' : 'newTag')
              : mergeabilityPanel(panel)
                ? p.ui.t('setFileUnmergeable')
                : command(panel.form.command)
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
                                  : pushPanel(panel())
                                    ? 460
                                    : branchCreatePanel(panel()) ||
                                        mergeabilityPanel(panel()) ||
                                        lockFilesPanel(panel())
                                      ? 500
                                      : tagPanel(panel())
                                        ? 520
                                        : panel().kind === 'about'
                                          ? 490
                                          : panel().kind === 'update'
                                            ? 520
                                            : panel().kind === 'tagDetails'
                                              ? 480
                                              : 630,
                      height: autoHeightPanel(panel())
                        ? undefined
                        : searchPanel(panel())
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
                                  : branchCreatePanel(panel())
                                    ? 'git-branch'
                                    : tagPanel(panel())
                                      ? 'tags'
                                      : mergeabilityPanel(panel())
                                        ? 'git-merge'
                                        : lockFilesPanel(panel())
                                          ? 'lock-keyhole'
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
                                : branchCreatePanel(panel())
                                  ? p.ui.t('pointer').toUpperCase()
                                  : tagPanel(panel())
                                    ? p.ui.t('repositorySharedMetadata').toUpperCase()
                                    : mergeabilityPanel(panel())
                                      ? p.ui.t('workspace').toUpperCase()
                                      : lockFilesPanel(panel())
                                        ? p.ui.t('collaborativeLocks').toUpperCase()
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
                        flex: autoHeightPanel(panel()) ? undefined : 1,
                        padding:
                          panel().kind === 'settings' ||
                          panel().kind === 'tools' ||
                          panel().kind === 'about' ||
                          panel().kind === 'update' ||
                          branchCreatePanel(panel()) ||
                          tagPanel(panel()) ||
                          mergeabilityPanel(panel()) ||
                          lockFilesPanel(panel()) ||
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
