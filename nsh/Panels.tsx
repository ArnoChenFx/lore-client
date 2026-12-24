import { appInfo } from 'nsh'
import { Scroll, Text, View, signal, computed, token } from 'nsh'
import { Dialog } from 'nsh/base'
import { FileDialog } from 'nsh/desktop'
import { promptForUpdate } from 'nsh/updater'

import { candidates, discoveredTools } from '../src/features/native-reader/externalTools'
import type { Command } from '../src/services/lore/nativeGateway'
import { readString } from '../src/services/lore/utils'
import type { AvailableExternalTool } from '../src/types'
import { Check, FieldInput } from './controls'
import { DependencyView } from './DependencyView'
import type { Field, Word, Popup } from './desk'
import { Details, FormPanel, ResultRows } from './Forms'
import { FileLog, ObjectActions } from './Objects'
import { useRead } from './Preview'
import { Action, Note, type UI, focusGroup } from './ui'

/** 只列有实际入口的工具。依赖所选对象和工作区快照的操作必须从相应上下文启动。 */
const groups = [
  [
    'config',
    [
      'lore_repository_config_update',
      'lore_repository_rename',
      'lore_repository_publish',
      'lore_repository_view_get',
      'lore_repository_view_preview',
      'lore_repository_view_apply',
      'lore_scope'
    ]
  ],
  [
    'branchTools',
    ['lore_branch_info', 'lore_branch_diff', 'lore_branch_latest_list', 'lore_branch_protection_info', 'lore_tag_list']
  ],
  [
    'revisionTools',
    [
      'lore_revision_history',
      'lore_revision_find',
      'lore_revision_info',
      'lore_revision_diff',
      'lore_file_history',
      'lore_metadata_list'
    ]
  ],
  ['locks', ['lore_lock_file_query', 'lore_lock_file_status', 'lore_lock_file_acquire', 'lore_lock_file_release']],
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
  [
    'layers',
    [
      'lore_layer_list',
      'lore_layer_list_staged',
      'lore_layer_add',
      'lore_layer_remove',
      'lore_link_list',
      'lore_link_list_staged',
      'lore_link_info',
      'lore_link_add',
      'lore_link_update',
      'lore_link_remove'
    ]
  ],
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
  ],
  [
    'accounts',
    [
      'lore_auth_list',
      'lore_auth_login_interactive',
      'lore_auth_login_with_token',
      'lore_auth_user_info',
      'lore_auth_local_user_info',
      'lore_auth_repository_local_user_info',
      'lore_auth_repository_binding_set',
      'lore_auth_logout',
      'lore_auth_clear'
    ]
  ]
] as const satisfies readonly (readonly [Word, readonly Command[]])[]

function launch(ui: UI, op: Command) {
  const { desk, state } = ui
  const current = state().revision
  if (op === 'lore_auth_list') {
    desk.popup.set({ kind: 'accounts' })
    return
  }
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
  desk.form(op, defaults)
}

export function ToolsView(p: { ui: UI }) {
  const { word, command } = p.ui
  const index = signal(0),
    query = signal('')
  const filtered = computed(() => {
    const term = query().trim().toLowerCase()
    const all: readonly Command[] = term ? groups.flatMap(([, items]) => [...items]) : groups[index()][1]
    return all.filter((op) => !term || command(op).toLowerCase().includes(term))
  })
  const tabs = focusGroup(() => groups.length)
  function navigate(key: string) {
    const next = tabs.move(key)
    if (next !== undefined) {
      index.set(next)
      query.set('')
    }
  }
  return (
    <View class="flex-1 flex-row">
      <View
        class="bg-card border-border gap-1 p-3 border-r"
        style={{ width: 215 }}
        focusable
        onKeyDown={(e) => navigate(e.key)}
        captureKeys={['ArrowUp', 'ArrowDown', 'Home', 'End']}
      >
        <Each of={groups}>
          {(group, i) => (
            <Action
              id={'tools-' + group()[0]}
              bind={(r) => tabs.bind(i(), r)}
              focus={() => tabs.focus(i())}
              label={word(group()[0])}
              active={index() === i()}
              onPress={() => {
                index.set(i())
                query.set('')
              }}
            />
          )}
        </Each>
      </View>
      <View class="gap-3 p-4 flex-1">
        <Text class="text-foreground font-semibold" style={{ fontSize: 18 }}>
          {word(groups[index()][0])}
        </Text>
        <FieldInput id="tools-search" label={word('toolsSearch')} value={query()} set={(v) => query.set(v)} />
        <Scroll style={{ flex: 1 }} contentStyle={{ gap: 5 }}>
          <Each of={filtered()}>
            {(action) => (
              <View class="px-2 py-2 border-border flex-row items-center border-b">
                <Text style={{ flex: 1, fontSize: 13, color: token('foreground') }}>{command(action())}</Text>
                <Action
                  id={'tool-' + action()}
                  label={word('run')}
                  hint={command(action())}
                  onPress={() => launch(p.ui, action())}
                />
              </View>
            )}
          </Each>
          <If when={!filtered().length}>
            <Note text={word('noResults')} />
          </If>
        </Scroll>
      </View>
    </View>
  )
}

function Settings(p: { ui: UI }) {
  const { desk, word, field } = p.ui
  const value = signal({ ...desk.options() })
  // 只有用户主动请求时才扫描 PATH。两个工具共享探测结果，但分别采用比较和合并参数模板。
  const requested = signal(0)
  const detected = useRead(
    () => requested() || null,
    async () => {
      const response = await p.ui.gateway.call('lore_detect_external_tools', { tools: candidates })
      return discoveredTools(response.value as AvailableExternalTool[])
    }
  )
  const sidebar = signal(p.ui.state().prefs.sidebar)
  const limit = signal(String(value().binaryLimit)),
    lines = signal(String(value().contextLines))
  const invalid = () =>
    !Number.isFinite(Number(limit())) ||
    Number(limit()) < 0.01 ||
    Number(limit()) > 2048 ||
    !Number.isInteger(Number(lines())) ||
    Number(lines()) < 0 ||
    Number(lines()) > 100 ||
    !/^lore:\/\/[^@/?#\s]+$/.test(value().server)
  function set(key: 'identity' | 'diffTool' | 'mergeTool' | 'server', text: string) {
    value.update((v) => ({ ...v, [key]: text }))
  }
  function label(key: 'identity' | 'diffTool' | 'mergeTool' | 'server'): Field {
    return key === 'server' ? 'serverUrl' : key === 'identity' ? 'defaultIdentity' : key
  }
  async function pick(key: 'diffTool' | 'mergeTool') {
    const path = await FileDialog.openFile()
    if (path) set(key, path)
  }
  return (
    <View class="gap-3 flex-1">
      <Scroll style={{ flex: 1 }} contentStyle={{ gap: 12 }}>
        <Each of={['identity', 'server', 'diffTool', 'mergeTool'] as const}>
          {(key) => (
            <View class="gap-1">
              <Text class="text-foreground text-xs">{field(label(key()))}</Text>
              <View class="gap-2 flex-row items-center">
                <View class="flex-1">
                  <FieldInput
                    id={'setting-' + key()}
                    label={field(label(key()))}
                    value={value()[key()]}
                    set={(v) => set(key(), v)}
                  />
                </View>
                <If when={key() === 'diffTool' || key() === 'mergeTool'}>
                  <Action
                    id={'pick-' + key()}
                    label={word('selectFile')}
                    onPress={() => void pick(key() as 'diffTool' | 'mergeTool')}
                  />
                </If>
              </View>
            </View>
          )}
        </Each>
        <View class="gap-1">
          <Action
            id="detect-tools"
            label={p.ui.command('lore_detect_external_tools')}
            disabled={detected.loading()}
            onPress={() => requested.update((n) => n + 1)}
          />
          <If when={detected.loading()}>
            <Note text={word('loading')} />
          </If>
          <If when={detected.error()}>
            <Note text={word('unavailable')} />
          </If>
          <If when={detected.value()?.length === 0}>
            <Note text={p.ui.t('externalToolUnavailable')} />
          </If>
          <Each of={detected.value() ?? []} key={(tool) => tool.path}>
            {(tool) => (
              <View class="gap-2 flex-row items-center">
                <Text class="text-foreground text-xs flex-1">{tool().name}</Text>
                <Each of={['diffTool', 'mergeTool'] as const}>
                  {(mode) => (
                    <Action
                      id={mode() + '-' + tool().name}
                      label={field(mode())}
                      hint={tool().path}
                      active={value()[mode()] === tool().path}
                      onPress={() => set(mode(), tool().path)}
                    />
                  )}
                </Each>
              </View>
            )}
          </Each>
        </View>
        <Check
          id="setting-sidebar"
          label={p.ui.t('showBranchSidebar')}
          active={sidebar()}
          set={(show) => sidebar.set(show)}
        />
        <Each of={['binaryDiff', 'ignoreWhitespace', 'watch', 'flatHistory'] as const}>
          {(key) => (
            <Check
              id={'setting-' + key()}
              label={
                key() === 'flatHistory'
                  ? p.ui.t('revisionLaneFlat')
                  : field(key() === 'ignoreWhitespace' ? 'ignoreWhitespaceInline' : (key() as Field))
              }
              active={value()[key()]}
              set={(flag) => value.update((v) => ({ ...v, [key()]: flag }))}
            />
          )}
        </Each>
        <Text class="text-foreground text-xs">{field('binaryLimit')}</Text>
        <FieldInput id="setting-limit" label={field('binaryLimit')} value={limit()} set={(v) => limit.set(v)} />
        <Text class="text-foreground text-xs">{field('contextLines')}</Text>
        <FieldInput id="setting-context" label={field('contextLines')} value={lines()} set={(v) => lines.set(v)} />
        <If when={invalid()}>
          <Note text={word('invalidRequest')} />
        </If>
      </Scroll>
      <View class="gap-2 flex-row">
        <Action id="about" label={word('about')} onPress={() => desk.popup.set({ kind: 'about' })} />
        <Action id="accounts" label={word('accounts')} onPress={() => desk.popup.set({ kind: 'accounts' })} />
        <Action
          id="reset-layout"
          label={p.ui.t('restoreDefaultPaneWidths')}
          onPress={() => {
            p.ui.controller.configure({ sidebarWidth: 220, inspectorWidth: 680, filesWidth: 210 })
            value.update((v) => ({ ...v, browserWidth: 345, stageSplit: 0.56, changesWidth: 385 }))
          }}
        />
        <View class="flex-1" />
        <Action
          id="save-settings"
          primary
          label={word('save')}
          disabled={invalid()}
          onPress={() => {
            p.ui.controller.configure({ sidebar: sidebar() })
            desk.save({ ...value(), binaryLimit: Number(limit()), contextLines: Number(lines()) })
            void desk.watch()
            desk.popup.set(null)
            if (desk.root()) void desk.refresh()
          }}
        />
      </View>
    </View>
  )
}

function Accounts(p: { ui: UI }) {
  const { desk, word, command, gateway } = p.ui
  const accounts = useRead(
    () => desk.epoch(),
    async () => {
      const { events } = await gateway.call('lore_auth_list', {})
      return events
        .filter((e) => e.tagName === 'authIdentity')
        .map((e) => ({ userId: readString(e.data.userId), authUrl: readString(e.data.authUrl) }))
        .filter((v) => v.userId && v.authUrl)
    }
  )
  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ gap: 10 }}>
      <View class="gap-2 flex-row">
        <Each of={['lore_auth_login_interactive', 'lore_auth_login_with_token'] as const}>
          {(op) => <Action id={op()} label={command(op())} onPress={() => desk.form(op())} />}
        </Each>
        <Action
          id="clear-auth"
          label={command('lore_auth_clear')}
          onPress={() => void desk.execute('lore_auth_clear', {})}
        />
      </View>
      <If when={desk.options().bindings.some((binding) => binding.repositoryPath === desk.root())}>
        <Action
          id="clear-binding"
          label={word('clearBinding')}
          onPress={() => {
            desk.popup.set(null)
            void desk.execute('lore_auth_repository_binding_set', {
              repositoryPath: desk.root(),
              authUrl: null,
              userId: null
            })
          }}
        />
      </If>
      <If when={accounts.loading()}>
        <Note text={word('loading')} />
      </If>
      <If when={accounts.error()}>
        <Note text={word('unavailable')} />
      </If>
      <If when={accounts.value()?.length === 0}>
        <Note text={word('noAccount')} />
      </If>
      <Each of={accounts.value() ?? []}>
        {(account) => (
          <View class="gap-2 border-border py-3 border-b">
            <Text class="text-foreground text-sm">{account().userId}</Text>
            <Text class="text-muted-foreground text-xs">{account().authUrl}</Text>
            <View class="gap-2 flex-row">
              <If when={desk.root()}>
                <Action
                  id="bind"
                  label={command('lore_auth_repository_binding_set')}
                  onPress={() => {
                    desk.popup.set(null)
                    void desk.execute('lore_auth_repository_binding_set', { repositoryPath: desk.root(), ...account() })
                  }}
                />
              </If>
              <Action
                id="logout"
                label={command('lore_auth_logout')}
                onPress={() => void desk.execute('lore_auth_logout', account())}
              />
            </View>
          </View>
        )}
      </Each>
    </Scroll>
  )
}

function Search(p: { ui: UI; mode: 'commands' | 'search' | 'projects' }) {
  const { desk, word, command, state, controller } = p.ui
  const query = signal('')
  const active = signal(0)
  const matches = (value: string) => value.toLowerCase().includes(query().trim().toLowerCase())
  const rows = computed(() => {
    const list: { label: string; description: string; run: () => void }[] = []
    if (p.mode === 'projects')
      list.push({ label: word('newTab'), description: '', run: () => desk.showingPicker.set(true) })
    for (const root of desk.options().recentRoots)
      if (matches(root)) list.push({ label: root, description: word('repositories'), run: () => void desk.open(root) })
    const ws = state().workspace
    if (ws && p.mode !== 'projects') {
      const go = (label: string, desc: string, id: string) => {
        if (matches(label + ' ' + id))
          list.push({
            label,
            description: desc,
            run: () => {
              desk.activate('history')
              void controller.browse(id)
            }
          })
      }
      for (const ref of ws.branches) if (ref.latest) go(ref.name, word('branch'), ref.latest)
      for (const tag of ws.tags) go(tag.name, word('tag'), tag.revision)
      for (const row of ws.entries) go(row.message, row.revision.slice(0, 10), row.revision)
      if (p.mode === 'commands')
        for (const [, ops] of groups)
          for (const op of ops)
            if (matches(command(op)))
              list.unshift({ label: command(op), description: word('tools'), run: () => launch(p.ui, op) })
    }
    return list.slice(0, 150)
  })
  function choose(index: number) {
    const item = rows()[index]
    if (item) {
      desk.popup.set(null)
      item.run()
    }
  }
  const focus = focusGroup(() => rows().length)
  return (
    <View
      class="gap-2 flex-1"
      captureKeys={['ArrowUp', 'ArrowDown']}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
        const next = focus.move(e.key)
        if (next !== undefined) active.set(next)
      }}
    >
      <FieldInput
        id="query"
        label={word('findHint')}
        value={query()}
        set={(v) => {
          active.set(0)
          focus.focus(-1)
          query.set(v)
        }}
        submit={() => choose(active())}
      />
      <Scroll style={{ flex: 1 }} contentStyle={{ gap: 4 }}>
        <Each of={rows()} key="index">
          {(item, i) => (
            <View class="gap-2 flex-row items-center">
              <View class="flex-1">
                <Action
                  id={'find-' + i()}
                  bind={(r) => focus.bind(i(), r)}
                  focus={() => {
                    active.set(i())
                    focus.focus(i())
                  }}
                  active={active() === i()}
                  label={item().label}
                  onPress={() => choose(i())}
                />
              </View>
              <Text class="text-muted-foreground text-xs">{item().description}</Text>
            </View>
          )}
        </Each>
        <If when={!rows().length}>
          <Note text={word('noResults')} />
        </If>
      </Scroll>
    </View>
  )
}

function Body(p: { ui: UI; panel: Popup }) {
  const { desk, command, word } = p.ui
  const panel = p.panel
  if (panel.kind === 'graph') return <DependencyView ui={p.ui} args={panel.args} />
  if (panel.kind === 'about') return <About ui={p.ui} />
  if (panel.kind === 'allBranches' || panel.kind === 'allTags')
    return <ReferencesPanel ui={p.ui} tags={panel.kind === 'allTags'} />
  if (panel.kind === 'form') return <FormPanel ui={p.ui} form={panel.form} />
  if (panel.kind === 'references') return <ObjectActions ui={p.ui} target={panel.target} />
  if (panel.kind === 'settings') return <Settings ui={p.ui} />
  if (panel.kind === 'accounts') return <Accounts ui={p.ui} />
  if (panel.kind === 'log') return <FileLog ui={p.ui} path={panel.path} />
  if (panel.kind === 'search' || panel.kind === 'commands' || panel.kind === 'projects')
    return <Search ui={p.ui} mode={panel.kind} />
  if (panel.kind === 'activity')
    return (
      <Scroll style={{ flex: 1 }} contentStyle={{ gap: 4 }}>
        <Each of={desk.history()} key="index">
          {(item) => (
            <View class="border-border gap-1 py-2 border-b">
              <View class="gap-3 flex-row">
                <Text class="text-foreground text-sm flex-1">{command(item().command)}</Text>
                <Text class="text-muted-foreground text-xs">{word(item().phase)}</Text>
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
          )}
        </Each>
        <If when={!desk.history().length}>
          <Note text={word('empty')} />
        </If>
      </Scroll>
    )
  if (panel.kind === 'result')
    return (
      <Scroll style={{ flex: 1 }}>
        <ResultRows ui={p.ui} command={panel.command} result={panel.result} server={panel.server} />
      </Scroll>
    )
  if (panel.kind === 'confirm')
    return (
      <View class="gap-3 flex-1">
        <Text class="text-foreground text-sm">{word(panel.impact)}</Text>
        <Scroll style={{ flex: 1 }}>
          <Details ui={p.ui} values={panel.action.args as Record<string, unknown>} />
        </Scroll>
        <View class="gap-2 flex-row items-center">
          <View class="flex-1" />
          <Action id="cancel" label={word('cancel')} onPress={() => desk.popup.set(null)} />
          <Action
            id="confirm"
            primary
            label={word('confirm')}
            disabled={!!desk.busy()}
            onPress={() => {
              desk.popup.set(null)
              void desk.run(panel.action, true, panel.root)
            }}
          />
        </View>
      </View>
    )
  return <Note text={word('about')} />
}

export function Panels(p: { ui: UI }) {
  const { desk, word, command } = p.ui
  function title(panel: Popup) {
    switch (panel.kind) {
      case 'graph':
        return p.ui.t('dependencyGraphCanvas')
      case 'form':
        return command(panel.form.command)
      case 'references':
        return word('actions')
      case 'log':
        return word('historyForFile')
      case 'result':
        return command(panel.command)
      case 'confirm':
        return command(panel.action.command)
      case 'projects':
        return word('repositories')
      case 'activity':
        return word('operations')
      default:
        return word(panel.kind)
    }
  }
  return (
    <View style={{ width: 0, height: 0 }}>
      <Each of={desk.popup() ? [desk.popup()!] : []}>
        {(panel) => (
          <Dialog
            open
            animation="none"
            closeOnEscape
            closeOnBackdropPress
            onCancel={() => desk.popup.set(null)}
            accessibilityLabel={title(panel())}
            style={{ width: '100%', height: '100%', alignItems: 'center', justifyContent: 'center' }}
            backdropStyle={{ backgroundColor: 'rgba(0,0,0,0.38)' }}
          >
            <View
              class="bg-background rounded-lg border-border border"
              style={{
                width: panel().kind === 'graph' ? 948 : 630,
                height: panel().kind === 'graph' ? 608 : 534,
                padding: 18,
                gap: 12
              }}
            >
              <View class="gap-3 border-border pb-2 flex-row items-center border-b">
                <Text class="text-foreground font-semibold flex-1" style={{ fontSize: 16 }}>
                  {title(panel())}
                </Text>
                <Action id="close-panel" label="×" hint={p.ui.t('close')} onPress={() => desk.popup.set(null)} />
              </View>
              <Body ui={p.ui} panel={panel()} />
            </View>
          </Dialog>
        )}
      </Each>
      <If when={desk.authUrl()}>
        {(prompt) => (
          <Dialog
            open
            animation="none"
            style={{ width: '100%', height: '100%', justifyContent: 'center', alignItems: 'center' }}
          >
            <View class="bg-card rounded-lg p-4" style={{ width: 460, gap: 14 }}>
              <Text class="text-foreground text-sm">{word('authPrompt')}</Text>
              <Text class="text-foreground text-lg" style={{ userSelect: 'text' }}>
                {prompt().code}
              </Text>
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
  const { word, gateway, desk } = p.ui
  const info = useRead(
    () => true,
    async () => ({
      runtime: (await gateway.call('lore_runtime_info', {})).value as {
        libraryVersion: string
        sourceRevision: string
      },
      logs: await gateway.device<{ directory: string }>('application_log_info')
    })
  )
  const failed = signal(false)
  async function link(
    action:
      | 'application_log_open_directory'
      | 'application_open_project_repository'
      | 'application_open_project_releases'
  ) {
    try {
      await gateway.device(action)
    } catch {
      desk.error.set('native_external_failed')
      desk.popup.set(null)
    }
  }
  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ gap: 14 }}>
      <Text class="text-foreground text-xl font-semibold">{appInfo().name + '  ' + appInfo().version}</Text>
      <If when={info.value()}>
        {(data) => (
          <View class="gap-2">
            <Text class="text-foreground text-sm">
              {'Lore ' + data().runtime.libraryVersion + ' · ' + data().runtime.sourceRevision.slice(0, 12)}
            </Text>
            <Text class="text-muted-foreground text-xs" style={{ userSelect: 'text' }}>
              {data().logs.directory}
            </Text>
          </View>
        )}
      </If>
      <View class="gap-2 flex-row">
        <Action id="project" label={word('project')} onPress={() => void link('application_open_project_repository')} />
        <Action id="releases" label={word('releases')} onPress={() => void link('application_open_project_releases')} />
        <Action id="logs" label={word('logs')} onPress={() => void link('application_log_open_directory')} />
        <Action
          id="updates"
          label={word('update')}
          onPress={() => void promptForUpdate().catch(() => failed.set(true))}
        />
      </View>
      <If when={failed()}>
        <Note text={word('noFeed')} />
      </If>
    </Scroll>
  )
}

function ReferencesPanel(p: { ui: UI; tags: boolean }) {
  const { word, desk, controller, state, t } = p.ui
  const term = signal('')
  const matches = (name: string) => name.toLowerCase().includes(term().trim().toLowerCase())
  const selected = signal('')
  const rows = computed(() => {
    const workspace = state().workspace
    if (!workspace) return []
    const tags = workspace.tags.map((tag) => ({
      name: tag.name,
      id: tag.id,
      revision: tag.revision,
      detail: tag.message,
      date: new Date(tag.updatedAt).toLocaleDateString(),
      target: { tag }
    }))
    const branches = workspace.branches.map((branch) => ({
      name: branch.name,
      id: branch.id,
      revision: branch.latest,
      detail: branch.archived ? t('archivedBranches') : branch.remote ? t('remoteBranches') : t('localBranches'),
      date: branch.current ? word('current') : '',
      target: { branch }
    }))
    return (p.tags ? tags : branches).filter((row) => matches(row.name)).sort((a, b) => a.name.localeCompare(b.name))
  })
  return (
    <View class="gap-2 flex-1">
      <FieldInput
        id="refs-search"
        label={t(p.tags ? 'filterTags' : 'filterBranches')}
        value={term()}
        set={(v) => term.set(v)}
      />
      <View class="px-2 flex-row items-center">
        <Text class="text-muted-foreground text-xs" style={{ width: 186 }}>
          {word('name')}
        </Text>
        <Text class="text-muted-foreground text-xs" style={{ width: 110 }}>
          {word('targetRevision')}
        </Text>
        <Text class="text-muted-foreground text-xs flex-1">{p.tags ? p.ui.field('message') : word('location')}</Text>
        <Text class="text-muted-foreground text-xs" style={{ width: 95 }}>
          {p.tags ? word('updated') : word('status')}
        </Text>
      </View>
      <Scroll style={{ flex: 1 }}>
        <Each of={rows()} key={(r) => r.id}>
          {(row) => (
            <View
              class="px-2 border-border flex-row items-center border-b"
              style={{ height: 36, backgroundColor: token(selected() === row().id ? 'accent' : 'background') }}
              hoverStyle={{ backgroundColor: token('hover') }}
              onContextMenu={() => desk.context(row().target)}
              onPress={(e) => {
                selected.set(row().id)
                if (e.clickCount === 2 && row().revision) {
                  desk.popup.set(null)
                  void controller.browse(row().revision!)
                }
              }}
            >
              <Text style={{ width: 186, fontSize: 13, numberOfLines: 1, color: token('foreground') }}>
                {row().name}
              </Text>
              <Text
                style={{
                  width: 110,
                  fontSize: 12,
                  color: token('foreground'),
                  paddingLeft: 5,
                  borderLeftWidth: 1,
                  borderColor: token('border')
                }}
              >
                {row().revision?.slice(0, 10) || '—'}
              </Text>
              <Text
                style={{
                  flex: 1,
                  fontSize: 12,
                  color: token('foreground'),
                  paddingLeft: 5,
                  numberOfLines: 1,
                  borderLeftWidth: 1,
                  borderColor: token('border')
                }}
              >
                {row().detail}
              </Text>
              <Text
                style={{
                  width: 95,
                  fontSize: 12,
                  color: token('muted-foreground'),
                  paddingLeft: 5,
                  borderLeftWidth: 1,
                  borderColor: token('border')
                }}
              >
                {row().date}
              </Text>
            </View>
          )}
        </Each>
        <If when={!rows().length}>
          <Note text={word('empty')} />
        </If>
      </Scroll>
      <View class="gap-2 flex-row">
        <Action
          id="refs-actions"
          label={word('actions')}
          disabled={!rows().some((r) => r.id === selected())}
          onPress={() => {
            const row = rows().find((r) => r.id === selected())
            if (row) desk.context(row.target)
          }}
        />
        <Action
          id="refs-create"
          label={p.ui.command(p.tags ? 'lore_tag_create' : 'lore_branch_create_from')}
          disabled={!state().workspace?.head}
          onPress={() => {
            const ws = state().workspace!
            if (p.tags) desk.form('lore_tag_create', { branch: ws.branch, revision: ws.head }, ['branch', 'revision'])
            else
              desk.form('lore_branch_create_from', { branch: '', sourceBranch: ws.branch, sourceRevision: ws.head }, [
                'sourceBranch',
                'sourceRevision'
              ])
          }}
        />
      </View>
    </View>
  )
}
