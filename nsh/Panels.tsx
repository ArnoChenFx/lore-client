import {
  appInfo,
  Image,
  setColorScheme,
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
import { Dialog, Input } from 'nsh/base'
import { FileDialog } from 'nsh/desktop'
import { promptForUpdate } from 'nsh/updater'

import { candidates, discoveredTools } from '../src/features/native-reader/externalTools'
import type { Command } from '../src/services/lore/nativeGateway'
import { readString } from '../src/services/lore/utils'
import type { AvailableExternalTool } from '../src/types'
import icon from './assets/lore.png'
import { Check, FieldInput } from './controls'
import { DependencyView } from './DependencyView'
import type { Field, Word, Popup } from './desk'
import { Details, FormPanel, ResultRows } from './Forms'
import { FileLog, ObjectActions } from './Objects'
import { useRead } from './Preview'
import { Tool, RailButton, Icon, Filter, type Glyph } from './Surface'
import { Action, Note, type UI, focusGroup } from './ui'
import { resetLayout } from './Workspace'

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
    ui.desk.popup.set({ kind: 'accounts' })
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
  server: 'server',
  accounts: 'key-round'
} satisfies Record<(typeof groups)[number][0], Glyph>

export function ToolsView(p: { ui: UI }) {
  const { word, command, desk, t } = p.ui
  const index = signal(0),
    query = signal('')
  const selected = signal<Command>('lore_repository_config_update')
  const tabs = focusGroup(() => groups.length)
  const filtered = computed<readonly Command[]>(() => {
    const term = query().toLowerCase().trim()
    return term
      ? groups.flatMap(([, items]) => [...items]).filter((op) => command(op).toLowerCase().includes(term))
      : groups[index()][1]
  })
  function go(i: number) {
    index.set(i)
    query.set('')
    selected.set(groups[i][1][0])
  }
  const title = (i: number) => (i === 0 ? t('configuration') : i === 6 ? t('branchCollaboration') : word(groups[i][0]))
  return (
    <View class="flex-1 flex-row">
      <View
        role="tablist"
        style={{
          width: 190,
          paddingHorizontal: 8,
          paddingVertical: 10,
          gap: 2,
          backgroundColor: token('subtle'),
          borderRightWidth: 1,
          borderColor: token('border')
        }}
        captureKeys={['ArrowDown', 'ArrowUp', 'Home', 'End']}
        onKeyDown={(e) => {
          const next = tabs.move(e.key)
          if (next !== undefined) go(next)
        }}
      >
        <Each of={groups}>
          {(group, i) => (
            <RailButton
              id={'tools-' + group()[0]}
              label={title(i())}
              icon={toolIcons[group()[0]]}
              active={index() === i()}
              bind={(r) => tabs.bind(i(), r)}
              focus={() => tabs.focus(i())}
              press={() => go(i())}
            />
          )}
        </Each>
      </View>
      <View class="flex-1" style={{ padding: 14, gap: 10 }}>
        <View
          class="gap-3 p-3 flex-row items-center"
          style={{
            height: 56,
            backgroundColor: token('background'),
            borderWidth: 1,
            borderColor: token('border'),
            borderRadius: 4
          }}
        >
          <Icon name={toolIcons[groups[index()][0]]} size={17} />
          <View style={{ flex: 1.4 }}>
            <Text class="text-foreground font-semibold text-sm">
              {index() === 4 ? t('fileDependencyGraph') : title(index())}
            </Text>
            <Text
              style={{
                fontSize: 10,
                numberOfLines: 1,
                color: token('muted-foreground'),
                textOverflow: 'ellipsis-start'
              }}
            >
              {desk.root()}
            </Text>
          </View>
          <Filter
            ui={p.ui}
            id="tools-search"
            label={word('toolsSearch')}
            value={query()}
            change={(s) => {
              query.set(s)
              if (filtered().length) selected.set(filtered()[0])
            }}
          />
        </View>
        <View class="gap-3 flex-1 flex-row">
          <Scroll style={{ width: 216 }} contentStyle={{ gap: 5 }}>
            <Each of={filtered()}>
              {(op) => (
                <View
                  role="button"
                  focusable
                  testID={'tool-' + op()}
                  accessibilityLabel={command(op())}
                  onPress={() => selected.set(op())}
                  class="gap-1 px-2 flex-row items-center"
                  style={{
                    height: 36,
                    borderRadius: 3,
                    borderWidth: 1,
                    borderColor: token('border'),
                    backgroundColor: token(selected() === op() ? 'accent' : 'background')
                  }}
                  hoverStyle={{ backgroundColor: token('hover') }}
                  focusVisibleStyle={{ borderColor: token('focus') }}
                >
                  <Text style={{ fontSize: 12, numberOfLines: 1, flex: 1, color: token('foreground') }}>
                    {command(op())}
                  </Text>
                  <Icon name="chevron-right" tone="muted-foreground" size={12} />
                </View>
              )}
            </Each>
            <If when={!filtered().length}>
              <Note text={word('noResults')} />
            </If>
          </Scroll>
          <View
            class="gap-2 p-3 flex-1"
            style={{
              backgroundColor: token('background'),
              borderRadius: 4,
              borderColor: token('border'),
              borderWidth: 1
            }}
          >
            <Each of={filtered().includes(selected()) ? [selected()] : []} key={(item) => item}>
              {(item) => (
                <View class="gap-3 flex-1">
                  <Text class="text-foreground text-sm font-semibold">{command(item())}</Text>
                  <If
                    when={item() === 'lore_auth_list'}
                    else={<FormPanel ui={p.ui} form={desk.makeForm(item(), commandDefaults(p.ui, item()))} />}
                  >
                    <Accounts ui={p.ui} />
                  </If>
                </View>
              )}
            </Each>
          </View>
        </View>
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
  const { t, controller, state } = p.ui
  const pages = ['general', 'accounts', 'identity', 'integrations', 'storage', 'maintenance'] as const
  type Section = (typeof pages)[number]
  const selected = signal<Section>('general')
  const labels = {
    general: 'clientSettingsGeneral',
    accounts: 'accounts',
    identity: 'defaultCommitIdentity',
    integrations: 'clientSettingsIntegrations',
    storage: 'clientSettingsStorage',
    maintenance: 'maintenance'
  } as const
  const captions = {
    general: 'clientSettingsGeneralDescription',
    accounts: 'optionsAccountsDescription',
    identity: 'clientSettingsIdentityDescription',
    integrations: 'clientSettingsIntegrationsDescription',
    storage: 'clientSettingsStorageDescription',
    maintenance: 'clientSettingsMaintenanceDescription'
  } as const
  const icons = {
    general: 'sliders-horizontal',
    accounts: 'key-round',
    identity: 'user-round',
    integrations: 'git-compare-arrows',
    storage: 'database',
    maintenance: 'settings'
  } satisfies Record<Section, Glyph>
  const group = focusGroup(() => pages.length)
  function textFields(fields: readonly ('identity' | 'server' | 'diffTool' | 'mergeTool')[]) {
    return (
      <View class="gap-3">
        <Each of={fields}>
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
      </View>
    )
  }
  // 主题与语言直接作用于整个窗口。保存时只覆盖当前编辑的字段，避免还原已移动的分隔线和账户绑定。
  function choose(id: string, icon: Glyph, caption: string, active: boolean, run: () => void) {
    return (
      <View
        testID={id}
        role="button"
        focusable
        accessibilityLabel={caption}
        accessibilityState={{ selected: active }}
        onPress={run}
        class="px-3 gap-2 flex-1 flex-row items-center"
        style={{
          height: 52,
          borderWidth: 1,
          borderRadius: 4,
          borderColor: token(active ? 'lineStrong' : 'border'),
          backgroundColor: token(active ? 'accent' : 'background')
        }}
        hoverStyle={{ backgroundColor: token('hover') }}
        focusVisibleStyle={{ borderColor: token('focus') }}
      >
        <Icon name={icon} size={16} />
        <Text class="text-foreground text-xs">{caption}</Text>
      </View>
    )
  }
  function heading(label: string) {
    return (
      <View class="gap-2 flex-row items-center" style={{ marginTop: 8 }}>
        <Text class="text-xs font-semibold" style={{ color: token('soft') }}>
          {label}
        </Text>
        <View class="flex-1" style={{ height: 1, backgroundColor: token('border') }} />
      </View>
    )
  }
  return (
    <View class="flex-1 flex-row">
      <View
        role="tablist"
        style={{
          width: 190,
          padding: 9,
          gap: 2,
          backgroundColor: token('subtle'),
          borderRightWidth: 1,
          borderColor: token('border')
        }}
        captureKeys={['ArrowDown', 'ArrowUp', 'Home', 'End']}
        onKeyDown={(e) => {
          const next = group.move(e.key)
          if (next !== undefined) selected.set(pages[next])
        }}
      >
        <Each of={pages}>
          {(page, i) => (
            <RailButton
              id={'settings-' + page()}
              icon={icons[page()]}
              label={t(labels[page()])}
              active={selected() === page()}
              bind={(node) => group.bind(i(), node)}
              focus={() => group.focus(i())}
              press={() => selected.set(page())}
            />
          )}
        </Each>
      </View>
      <View class="flex-1" style={{ paddingHorizontal: 66, paddingTop: 20, paddingBottom: 14, gap: 12 }}>
        <View
          class="gap-3 flex-row items-center"
          style={{ borderBottomWidth: 1, borderColor: token('border'), paddingBottom: 14 }}
        >
          <View
            class="items-center justify-center"
            style={{
              width: 36,
              height: 36,
              borderWidth: 1,
              borderColor: token('border'),
              borderRadius: 5,
              backgroundColor: token('background')
            }}
          >
            <Icon name={icons[selected()]} size={17} />
          </View>
          <View class="gap-1 flex-1">
            <Text class="text-foreground font-semibold" style={{ fontSize: 14 }}>
              {t(labels[selected()])}
            </Text>
            <Text style={{ fontSize: 11, color: token('muted-foreground') }}>{t(captions[selected()])}</Text>
          </View>
        </View>
        <If
          when={selected() === 'accounts'}
          else={
            <Scroll style={{ flex: 1 }} contentStyle={{ gap: 11 }}>
              <If when={selected() === 'general'}>
                {heading(t('appearance'))}
                <View class="gap-2 flex-row">
                  <Each of={['system', 'dark', 'light'] as const}>
                    {(theme) =>
                      choose(
                        'appearance-' + theme(),
                        theme() === 'system' ? 'monitor' : theme() === 'dark' ? 'moon' : 'sun',
                        word(theme() === 'system' ? 'auto' : theme() === 'dark' ? 'themeDark' : 'themeLight'),
                        state().prefs.theme === theme(),
                        () => {
                          setColorScheme(theme())
                          controller.configure({ theme: theme() })
                        }
                      )
                    }
                  </Each>
                </View>
                <Check
                  id="setting-sidebar"
                  label={t('showBranchSidebar')}
                  active={sidebar()}
                  set={(show) => sidebar.set(show)}
                />
                {heading(t('interfaceLanguage'))}
                <View class="gap-2 flex-row">
                  <Each of={['zh-CN', 'en-US'] as const}>
                    {(lang) =>
                      choose(
                        'language-' + lang(),
                        'globe',
                        t(lang() === 'zh-CN' ? 'simplifiedChinese' : 'englishLanguageName'),
                        p.ui.language() === lang(),
                        () => controller.configure({ language: lang() })
                      )
                    }
                  </Each>
                </View>
                {heading(t('binaryPreview'))}
                <View class="gap-2 flex-row items-center">
                  <View class="gap-1 flex-1">
                    <Text class="text-foreground text-xs font-semibold">{t('binaryPreviewLimit')}</Text>
                    <Text style={{ fontSize: 11, lineHeight: 16, color: token('muted-foreground') }}>
                      {word('limitHelp')}
                    </Text>
                  </View>
                  <View style={{ width: 76 }}>
                    <FieldInput
                      id="setting-limit"
                      label={field('binaryLimit')}
                      value={limit()}
                      set={(v) => limit.set(v)}
                    />
                  </View>
                  <Text class="text-muted-foreground text-xs">MiB</Text>
                </View>
                <Each of={['binaryDiff', 'ignoreWhitespace', 'watch', 'flatHistory'] as const}>
                  {(key) => (
                    <Check
                      id={'setting-' + key()}
                      label={
                        key() === 'flatHistory'
                          ? t('revisionLaneFlat')
                          : field(key() === 'ignoreWhitespace' ? 'ignoreWhitespaceInline' : (key() as Field))
                      }
                      active={value()[key()]}
                      set={(flag) => value.update((v) => ({ ...v, [key()]: flag }))}
                    />
                  )}
                </Each>
                <View class="gap-2 flex-row items-center">
                  <Text class="text-foreground text-xs flex-1">{field('contextLines')}</Text>
                  <View style={{ width: 96 }}>
                    <FieldInput
                      id="setting-context"
                      label={field('contextLines')}
                      value={lines()}
                      set={(s) => lines.set(s)}
                    />
                  </View>
                </View>
              </If>
              <If when={selected() === 'identity'}>{textFields(['identity', 'server'])}</If>
              <If when={selected() === 'integrations'}>
                {textFields(['diffTool', 'mergeTool'])}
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
              </If>
              <If when={selected() === 'storage'}>
                <Each
                  of={
                    [
                      'lore_shared_store_info',
                      'lore_shared_store_list',
                      'lore_shared_store_create',
                      'lore_shared_store_set_use_automatically'
                    ] as const
                  }
                >
                  {(op) => <Action id={'storage-' + op()} label={p.ui.command(op())} onPress={() => desk.form(op())} />}
                </Each>
              </If>
              <If when={selected() === 'maintenance'}>
                <Action
                  id="about-preferences"
                  label={t('aboutLoreClient')}
                  onPress={() => desk.popup.set({ kind: 'about' })}
                />
                <Action id="reset-layout" label={t('restoreDefaultPaneWidths')} onPress={() => resetLayout(p.ui)} />
              </If>
            </Scroll>
          }
        >
          <Accounts ui={p.ui} />
        </If>
        <View
          class="gap-2 flex-row items-center"
          style={{ borderTopWidth: 1, borderColor: token('border'), paddingTop: 10 }}
        >
          <If when={invalid()}>
            <Text style={{ fontSize: 11, color: token('destructive') }}>{word('invalidRequest')}</Text>
          </If>
          <View class="flex-1" />
          <Action
            id="save-settings"
            primary
            label={word('save')}
            disabled={invalid()}
            onPress={() => {
              const { identity, server, diffTool, mergeTool, watch, flatHistory, ignoreWhitespace, binaryDiff } =
                value()
              controller.configure({ sidebar: sidebar() })
              desk.save({
                identity,
                server,
                diffTool,
                mergeTool,
                watch,
                flatHistory,
                ignoreWhitespace,
                binaryDiff,
                binaryLimit: Number(limit()),
                contextLines: Number(lines())
              })
              void desk.watch()
              desk.popup.set(null)
              if (desk.root()) void desk.refresh()
            }}
          />
        </View>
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
    const items: { icon: Glyph; label: string; description: string; run: () => void }[] = []
    function add(icon: Glyph, label: string, description: string, run: () => void) {
      if (items.length >= 150 || (term && !(label + ' ' + description).toLowerCase().includes(term))) return
      items.push({ icon, label, description, run })
    }
    const ws = state().workspace
    // 高频导航排在动作前。打开命令面板或搜索时不执行查询以外的副作用。
    if (palette) {
      if (ws) {
        add('history', word('history'), ws.branch, () => desk.activate('history'))
        add('folder-tree', word('browse'), ws.root, () => desk.activate('browse'))
        add('file-stack', word('changes'), ws.root, () => desk.activate('changes'))
        add('git-branch', t('branchOverview'), ws.branch, () => desk.showOverview('allBranches'))
        add('tags', t('tagList'), ws.root, () => desk.showOverview('allTags'))
        add('panel-left', t(state().prefs.sidebar ? 'hideBranchSidebar' : 'showBranchSidebar'), t('view'), () =>
          controller.configure({ sidebar: !state().prefs.sidebar })
        )
        add('settings', t('repositoryTools'), ws.root, () => desk.popup.set({ kind: 'tools' }))
        add('refresh-cw', t('refresh'), ws.root, () => void desk.refresh())
      }
      add('folder-open', t('openAnotherRepository'), word('repositories'), () => desk.showingPicker.set(true))
      add('sliders-horizontal', t('clientSettings'), t('client'), () => desk.popup.set({ kind: 'settings' }))
      add('bell', t('operationHistory'), t('client'), () => desk.popup.set({ kind: 'activity' }))
      if (ws)
        for (const [group, ops] of groups)
          for (const op of ops) add(toolIcons[group], command(op), word(group), () => launch(p.ui, op))
    }
    if (ws && !palette) {
      const go = (id: string) => {
        const entry = ws.entries.find((row) => row.revision === id)
        desk.activate('history')
        if (entry) void controller.selectRevision(entry)
        else void controller.browse(id)
      }
      for (const row of ws.entries) {
        if (items.length >= 150) break
        add(
          'git-commit-horizontal',
          row.message.split('\n')[0] || t('nativeNoMessage'),
          row.revision + ' · ' + row.authorIdentity,
          () => go(row.revision)
        )
      }
      for (const ref of ws.branches)
        if (ref.latest) add('git-branch', ref.name, t('branch') + ' · ' + ref.latest, () => go(ref.latest!))
      for (const tag of ws.tags) add('tag', tag.name, t('tags') + ' · ' + tag.revision, () => go(tag.revision))
      for (const file of desk.status()?.changes ?? [])
        add('file-diff', file.name, file.path, () => {
          desk.fileFocus.set(file.id)
          desk.activate('changes')
        })
      for (const file of state().changes ?? [])
        add('file', file.path, t('revisionInspector'), () => {
          desk.activate('history')
          const key = JSON.stringify([desk.root(), state().revision?.revision, 'changes'])
          desk.revisionSelection.set({ key, paths: [file.path], primary: file.path, anchor: file.path })
          void controller.inspector('changes').then(() => controller.selectFile(file))
        })
    }
    for (const path of desk.options().recentRoots) add('boxes', path, word('repositories'), () => void desk.open(path))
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
        <Note text={word('noResults')} />
      </If>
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
            style={{ height: 43, borderRadius: 3, backgroundColor: active() === i() ? token('accent') : 'transparent' }}
            focusVisibleStyle={{ backgroundColor: token('chosen') }}
          >
            <View
              style={{
                width: 27,
                height: 27,
                borderWidth: 1,
                borderColor: token(i() === active() ? 'brandBorder' : 'border'),
                borderRadius: 3,
                backgroundColor: token('secondary'),
                justifyContent: 'center',
                alignItems: 'center'
              }}
            >
              <Icon name={item().icon} tone={active() === i() ? 'brand' : 'muted-foreground'} />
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
            <If when={i() === active()}>
              <Icon name="corner-down-left" tone="muted-foreground" size={13} />
            </If>
          </View>
        )}
      </List>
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
  if (panel.kind === 'tools') return <ToolsView ui={p.ui} />
  if (panel.kind === 'graph') return <DependencyView ui={p.ui} args={panel.args} />
  if (panel.kind === 'about') return <About ui={p.ui} />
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
        <If when={panel.pushBranch}>
          <Text class="text-muted-foreground text-xs">{word('askPush') + ' · ' + panel.pushBranch}</Text>
        </If>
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
              void desk.confirm(panel)
            }}
          />
        </View>
      </View>
    )
  return <Note text={word('about')} />
}

export function Panels(p: { ui: UI }) {
  const { desk, word, command } = p.ui
  const searchPanel = (panel: Popup) => panel.kind === 'commands' || panel.kind === 'search'
  const pointerPanel = (panel: Popup) => (panel.kind === 'references' && panel.point ? panel : null)
  const wide = (kind: Popup['kind']) => kind === 'settings' || kind === 'tools'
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
          <If
            when={pointerPanel(panel())}
            else={
              <Dialog
                open
                animation={reduceMotion() ? 'none' : 'fade'}
                closeOnEscape
                closeOnBackdropPress
                onCancel={() => desk.popup.set(null)}
                accessibilityLabel={title(panel())}
                style={{ width: '100%', height: '100%', alignItems: 'center', justifyContent: 'center' }}
                backdropStyle={{ backgroundColor: token('overlay'), backdropFilter: 'blur(4px)' }}
              >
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
                      : panel().kind === 'settings'
                        ? 920
                        : panel().kind === 'tools'
                          ? Math.min(960, desk.width() - 64)
                          : wide(panel().kind)
                            ? Math.min(980, desk.width() - 80)
                            : panel().kind === 'graph'
                              ? 948
                              : panel().kind === 'references'
                                ? 370
                                : 630,
                    height: searchPanel(panel())
                      ? 494
                      : wide(panel().kind)
                        ? '90%'
                        : panel().kind === 'graph'
                          ? 608
                          : 534,
                    maxHeight: panel().kind === 'settings' ? 670 : panel().kind === 'tools' ? 700 : 800
                  }}
                >
                  <If when={!searchPanel(panel())}>
                    <View
                      class="gap-3 flex-row items-center"
                      style={{
                        height: wide(panel().kind) ? 64 : 48,
                        paddingHorizontal: 14,
                        borderBottomWidth: 1,
                        borderColor: token('border')
                      }}
                    >
                      <If when={wide(panel().kind)}>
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
                          <Icon name={panel().kind === 'settings' ? 'sliders-horizontal' : 'boxes'} size={18} />
                        </View>
                      </If>
                      <View class="flex-1">
                        <If when={wide(panel().kind)}>
                          <Text style={{ fontSize: 10, fontFamily: 'monospace', color: token('muted-foreground') }}>
                            {panel().kind === 'settings' ? p.ui.t('client').toUpperCase() : desk.root()}
                          </Text>
                        </If>
                        <Text class="text-foreground font-semibold" style={{ fontSize: 15, numberOfLines: 1 }}>
                          {title(panel())}
                        </Text>
                      </View>
                      <Tool id="close-panel" icon="x" label={p.ui.t('close')} onPress={() => desk.popup.set(null)} />
                    </View>
                  </If>
                  <View
                    style={{
                      flex: 1,
                      padding: panel().kind === 'settings' || panel().kind === 'tools' || searchPanel(panel()) ? 0 : 16
                    }}
                  >
                    <Body ui={p.ui} panel={panel()} />
                  </View>
                </View>
              </Dialog>
            }
          >
            {(item) => <ObjectActions ui={p.ui} target={item().target} point={item().point} />}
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
      <Image src={icon} style={{ width: 56, height: 56 }} />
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
