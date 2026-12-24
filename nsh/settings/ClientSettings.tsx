import { View, Scroll, Text, signal, token, appInfo, setColorScheme } from 'nsh'

import { formatCommitIdentity, parseCommitIdentity, formatBytes } from '../../src/shared/portable'
import { Author } from '../Author'
import { Check, FieldInput } from '../controls'
import type { SettingsPage } from '../desk'
import { useRead } from '../Preview'
import { Icon, RailButton, type Glyph } from '../Surface'
import { Action, focusGroup, type UI } from '../ui'
import { resetLayout } from '../Workspace'
import { Accounts } from './Accounts'
import { Integrations } from './Integrations'
import { Caption, Legend } from './Shared'
import { Storage } from './Storage'

const pages = ['general', 'accounts', 'identity', 'integrations', 'storage', 'maintenance'] as const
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
  maintenance: 'wrench'
} satisfies Record<SettingsPage, Glyph>

/** 所有入口只创建一套客户端设置。切换分类时销毁原有表单与读请求，重新打开的分类从顶部开始滚动。 */
export function ClientSettings(p: { ui: UI; initial?: SettingsPage }) {
  const { t, desk } = p.ui
  const selected = signal<SettingsPage>(p.initial ?? 'general')
  const group = focusGroup(() => pages.length)
  return (
    <View class="flex-1 flex-row">
      <View
        role="tablist"
        accessibilityLabel={t('clientSettingsCategories')}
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
      <Each of={[selected()]} key={(page) => page}>
        {(page) => (
          <Scroll
            testID={'settings-panel-' + page()}
            style={{ flex: 1 }}
            contentStyle={{ paddingVertical: 20, paddingHorizontal: page() === 'accounts' ? 22 : 69, gap: 20 }}
          >
            <View
              class="gap-3 flex-row items-center"
              style={{ borderBottomWidth: 1, borderColor: token('border'), paddingBottom: 14 }}
            >
              <View
                class="items-center justify-center"
                style={{
                  height: 36,
                  width: 36,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: token('border'),
                  backgroundColor: token('background')
                }}
              >
                <Icon name={icons[page()]} size={17} />
              </View>
              <View class="flex-1">
                <Text class="text-foreground font-semibold" style={{ fontSize: 14 }}>
                  {t(labels[page()])}
                </Text>
                <Caption text={t(captions[page()])} muted />
              </View>
            </View>
            <If when={p.ui.state().prefsError}>
              <Text style={{ fontSize: 12, color: token('destructive') }}>{t('nativePreferencesError')}</Text>
            </If>
            <If when={desk.panelError()}>
              <Text style={{ fontSize: 12, color: token('destructive') }}>{p.ui.errorText()}</Text>
            </If>
            <If when={page() === 'general'}>
              <General ui={p.ui} />
            </If>
            <If when={page() === 'accounts'}>
              <Accounts ui={p.ui} />
            </If>
            <If when={page() === 'identity'}>
              <Identity ui={p.ui} />
            </If>
            <If when={page() === 'integrations'}>
              <Integrations ui={p.ui} />
            </If>
            <If when={page() === 'storage'}>
              <Storage ui={p.ui} />
            </If>
            <If when={page() === 'maintenance'}>
              <Maintenance ui={p.ui} />
            </If>
          </Scroll>
        )}
      </Each>
    </View>
  )
}

function General(p: { ui: UI }) {
  const { t, controller, state, word, desk } = p.ui
  const limit = signal(String(desk.options().binaryLimit))
  function commit() {
    const n = Number(limit())
    const next = Number.isFinite(n)
      ? Math.min(2048, Math.max(0.01, Math.round(n * 100) / 100))
      : desk.options().binaryLimit
    limit.set(String(next))
    if (next !== desk.options().binaryLimit) desk.save({ binaryLimit: next })
  }
  function option(id: string, icon: Glyph, label: string, active: boolean, run: () => void) {
    return (
      <View
        testID={id}
        role="button"
        focusable
        accessibilityLabel={label}
        accessibilityState={{ selected: active }}
        onPress={run}
        class="px-3 gap-2 flex-1 flex-row items-center"
        style={{
          height: 52,
          borderWidth: 1,
          borderColor: token(active ? 'lineStrong' : 'border'),
          borderRadius: 4,
          backgroundColor: token(active ? 'accent' : 'background')
        }}
        hoverStyle={{ backgroundColor: token('hover') }}
        focusVisibleStyle={{ borderColor: token('focus') }}
      >
        <Icon name={icon} size={16} />
        <Text class="text-foreground text-xs">{label}</Text>
      </View>
    )
  }
  return (
    <View style={{ gap: 15 }}>
      <View class="gap-2">
        <Legend label={t('appearance')} />
        <View class="gap-2 flex-row">
          <Each of={['system', 'dark', 'light'] as const}>
            {(theme) =>
              option(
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
          active={state().prefs.sidebar}
          set={(sidebar) => controller.configure({ sidebar })}
        />
      </View>
      <Legend label={t('interfaceLanguage')} />
      <View class="gap-2 flex-row" style={{ marginTop: 10 }}>
        <Each of={['zh-CN', 'en-US'] as const}>
          {(lang) =>
            option(
              'language-' + lang(),
              'languages',
              t(lang() === 'zh-CN' ? 'simplifiedChinese' : 'englishLanguageName'),
              p.ui.language() === lang(),
              () => controller.configure({ language: lang() })
            )
          }
        </Each>
      </View>
      <Legend label={t('binaryPreview')} />
      <View class="gap-2 flex-row items-center" style={{ marginTop: 10 }}>
        <View class="gap-1 flex-1">
          <Caption text={t('binaryPreviewLimit')} strong />
          <Caption text={word('limitHelp')} muted />
        </View>
        <View style={{ width: 76 }}>
          <FieldInput
            id="setting-limit"
            label={t('binaryPreviewLimit')}
            value={limit()}
            set={(v) => limit.set(v)}
            mono
            blur={commit}
            submit={commit}
          />
        </View>
        <Caption text="MiB" muted />
      </View>
    </View>
  )
}

/** 保留原始草稿中的空格。每次变更只序列化姓名和邮箱，头像与整个历史列表都不读取默认身份。 */
function Identity(p: { ui: UI }) {
  const { desk, t } = p.ui
  const initial = parseCommitIdentity(desk.options().identity)
  const author = signal(initial.name),
    email = signal(initial.email)
  function update(name: string, mail: string) {
    author.set(name)
    email.set(mail)
    desk.save({ identity: formatCommitIdentity(name, mail) })
  }
  return (
    <View class="gap-3 flex-row">
      <View class="pt-1">
        <Author identity={email() || author()} online={p.ui.state().workspace?.remoteState === 'online'} detail />
      </View>
      <View class="gap-2 flex-1">
        <View class="gap-2 flex-row">
          <View class="flex-1">
            <Caption text={t('authorAndEmail')} strong />
            <Caption text={t('encodedLoreIdentityUsedRepository_df34')} muted />
          </View>
          <If when={author() || email()}>
            <Action id="clear-identity" label={t('clear')} onPress={() => update('', '')} />
          </If>
        </View>
        <View class="gap-2 flex-row">
          <View style={{ flex: 2, gap: 4 }}>
            <Caption text={t('authorName')} />
            <FieldInput
              id="setting-identity"
              label={t('defaultCommitAuthor')}
              placeholder={t('exampleAuthorName')}
              value={author()}
              set={(v) => update(v, email())}
              maxLength={240}
              height={36}
            />
          </View>
          <View style={{ flex: 3, gap: 4 }}>
            <Caption text={t('email')} />
            <FieldInput
              id="setting-email"
              label={t('defaultCommitEmail')}
              placeholder={t('exampleAuthorEmail')}
              value={email()}
              set={(v) => update(author(), v)}
              maxLength={254}
              height={36}
            />
          </View>
        </View>
      </View>
    </View>
  )
}

function Maintenance(p: { ui: UI }) {
  const { desk, t, word, gateway, field } = p.ui
  const logs = useRead(
    () => true,
    () => gateway.device<{ directory: string; size: number }>('application_log_info')
  )
  const failed = signal(false)
  const server = signal(desk.options().server),
    context = signal(String(desk.options().contextLines))
  const valid = () => /^lore:\/\/[^@/?#\s]+$/.test(server().trim())
  async function open(action: 'application_log_open_directory' | 'application_open_project_releases') {
    try {
      failed.set(false)
      await gateway.device(action)
    } catch {
      failed.set(true)
    }
  }
  return (
    <View style={{ gap: 16 }}>
      <View class="flex-row items-center">
        <View class="flex-1">
          <Caption text={t('workspacePanes')} strong />
          <Caption text={t('restoreDefaultSidebarInspectorWidths_875e')} muted />
        </View>
        <Action id="reset-layout" glyph="history" label={t('restoreDefaults')} onPress={() => resetLayout(p.ui)} />
      </View>
      <Legend label={t('applicationLogs')} />
      <View class="gap-2">
        <Caption text={t('logDirectory')} strong />
        <Caption text={t('applicationLogsDescription')} muted />
        <View class="gap-2 flex-row items-center">
          <View
            class="p-2 flex-1"
            style={{ borderWidth: 1, borderRadius: 3, borderColor: token('border'), backgroundColor: token('input') }}
          >
            <Text
              style={{
                fontSize: 11,
                userSelect: 'text',
                fontFamily: 'monospace',
                numberOfLines: 1,
                textOverflow: 'ellipsis-start',
                color: token('soft')
              }}
            >
              {logs.loading() ? t('loadingLogDirectory') : (logs.value()?.directory ?? t('unableToOpenLogDirectory'))}
            </Text>
          </View>
          <If when={logs.value()}>{(info) => <Caption text={formatBytes(info().size)} muted />}</If>
          <Action
            id="open-logs"
            glyph="folder-open"
            label={t('openLogDirectory')}
            disabled={!logs.value()}
            onPress={() => void open('application_log_open_directory')}
          />
        </View>
      </View>
      <Legend label={t('applicationUpdates')} />
      <View class="flex-row items-center">
        <View class="flex-1">
          <Caption text={t('automaticallyCheckForUpdates')} strong />
          <Caption text={word('noFeed')} muted />
        </View>
        <Check
          id="automatic-updates"
          label={t('automaticallyCheckForUpdates')}
          hiddenLabel
          disabled
          active={false}
          set={() => {}}
        />
      </View>
      <View class="pt-3 flex-row items-center" style={{ borderTopWidth: 1, borderColor: token('border') }}>
        <View class="flex-1">
          <Caption text={t('currentVersion')} strong />
          <Caption text={appInfo().name + ' ' + appInfo().version} muted />
        </View>
        <Action id="about-preferences" label={t('aboutLoreClient')} onPress={() => desk.popup.set({ kind: 'about' })} />
        <View style={{ width: 8 }} />
        <Action
          id="open-releases"
          glyph="external-link"
          label={word('releases')}
          onPress={() => void open('application_open_project_releases')}
        />
      </View>
      <If when={failed()}>
        <Caption text={word('openError')} />
      </If>
      <Legend label={word('workspace')} />
      <View class="gap-2 flex-row items-center">
        <View class="flex-1">
          <Caption text={field('serverUrl')} strong />
        </View>
        <View style={{ width: 290 }}>
          <FieldInput
            id="setting-server"
            label={field('serverUrl')}
            value={server()}
            mono
            set={(v) => {
              server.set(v)
              if (valid()) desk.save({ server: v.trim() })
            }}
          />
        </View>
      </View>
      <If when={!valid()}>
        <Caption text={word('invalidRequest')} />
      </If>
      <Check
        id="setting-watch"
        active={desk.options().watch}
        label={field('watch')}
        set={(watch) => {
          desk.save({ watch })
          void desk.watch()
        }}
      />
      <Check
        id="setting-flatHistory"
        active={desk.options().flatHistory}
        label={t('revisionLaneFlat')}
        set={(flatHistory) => desk.save({ flatHistory })}
      />
      <Check
        id="setting-binaryDiff"
        active={desk.options().binaryDiff}
        label={field('binaryDiff')}
        set={(binaryDiff) => {
          desk.save({ binaryDiff })
          if (desk.root()) void desk.refresh()
        }}
      />
      <Check
        id="setting-ignoreWhitespace"
        active={desk.options().ignoreWhitespace}
        label={field('ignoreWhitespaceInline')}
        set={(ignoreWhitespace) => desk.save({ ignoreWhitespace })}
      />
      <View class="gap-2 flex-row items-center">
        <View class="flex-1">
          <Caption text={field('contextLines')} strong />
        </View>
        <View style={{ width: 92 }}>
          <FieldInput
            id="setting-context"
            label={field('contextLines')}
            value={context()}
            set={(v) => {
              context.set(v)
              if (/^\d+$/.test(v) && Number(v) <= 100) desk.save({ contextLines: Number(v) })
            }}
            blur={() => context.set(String(desk.options().contextLines))}
          />
        </View>
      </View>
    </View>
  )
}
