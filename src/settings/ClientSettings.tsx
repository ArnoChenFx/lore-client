import { View, Scroll, Text, signal, computed, token, appInfo, setColorScheme } from 'nsh'
import { FileDialog } from 'nsh/desktop'

import {
  BUILTIN_DARK_COLOR_SCHEMES,
  BUILTIN_LIGHT_COLOR_SCHEMES,
  DEFAULT_DARK_COLOR_SCHEME,
  DEFAULT_LIGHT_COLOR_SCHEME
} from '../app/colorSchemes'
import type { SettingsPage } from '../app/desk'
import { computeUpdatePercent } from '../features/native-reader/updater'
import { formatCommitIdentity, parseCommitIdentity, formatBytes } from '../shared/portable'
import { Author } from '../ui/Author'
import { Check, FieldInput } from '../ui/controls'
import { Icon, RailButton, type Glyph } from '../ui/Surface'
import { Action, focusGroup, type UI } from '../ui/ui'
import { useRead } from '../views/Preview'
import { Accounts } from './Accounts'
import { Integrations } from './Integrations'
import { Caption, Choice, Legend } from './Shared'
import { Storage } from './Storage'

const pages = ['general', 'accounts', 'integrations', 'storage', 'maintenance'] as const
const labels = {
  general: 'clientSettingsGeneral',
  accounts: 'accounts',
  integrations: 'clientSettingsIntegrations',
  storage: 'clientSettingsStorage',
  maintenance: 'maintenance'
} as const
const captions = {
  general: 'clientSettingsGeneralDescription',
  accounts: 'optionsAccountsDescription',
  integrations: 'clientSettingsIntegrationsDescription',
  storage: 'clientSettingsStorageDescription',
  maintenance: 'clientSettingsMaintenanceDescription'
} as const
const icons = {
  general: 'sliders-horizontal',
  accounts: 'key-round',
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
            contentStyle={{ paddingVertical: 20, paddingHorizontal: 22, alignItems: 'center' }}
          >
            <View style={{ width: '100%', maxWidth: page() === 'accounts' ? 9999 : 590, gap: 20 }}>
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
              <If when={page() === 'integrations'}>
                <Integrations ui={p.ui} />
              </If>
              <If when={page() === 'storage'}>
                <Storage ui={p.ui} />
              </If>
              <If when={page() === 'maintenance'}>
                <Maintenance ui={p.ui} />
              </If>
            </View>
          </Scroll>
        )}
      </Each>
    </View>
  )
}

function General(p: { ui: UI }) {
  const { t, controller, state, word, desk, colorSchemes } = p.ui
  const limit = signal(String(desk.options().binaryLimit))
  const schemeMessage = signal('')
  const schemeBusy = signal(false)

  function commit() {
    const n = Number(limit())
    const next = Number.isFinite(n) && n >= 0.01 ? Math.round(n * 100) / 100 : desk.options().binaryLimit
    limit.set(String(next))
    if (next !== desk.options().binaryLimit) desk.save({ binaryLimit: next })
  }

  const darkOptions = computed(() => [
    ...BUILTIN_DARK_COLOR_SCHEMES.map((s) => ({
      value: s.id,
      title: s.labelKey ? t(s.labelKey) : s.label
    })),
    ...colorSchemes
      .schemes()
      .filter((s) => s.appearance === 'dark')
      .map((s) => ({ value: s.id, title: `${s.name} (${t('customColorSchemes')})` }))
  ])
  const lightOptions = computed(() => [
    ...BUILTIN_LIGHT_COLOR_SCHEMES.map((s) => ({
      value: s.id,
      title: s.labelKey ? t(s.labelKey) : s.label
    })),
    ...colorSchemes
      .schemes()
      .filter((s) => s.appearance === 'light')
      .map((s) => ({ value: s.id, title: `${s.name} (${t('customColorSchemes')})` }))
  ])

  const selectedDark = () =>
    colorSchemes.resolveSchemeId(desk.options().darkColorScheme ?? DEFAULT_DARK_COLOR_SCHEME, 'dark')
  const selectedLight = () =>
    colorSchemes.resolveSchemeId(desk.options().lightColorScheme ?? DEFAULT_LIGHT_COLOR_SCHEME, 'light')

  async function importScheme() {
    if (schemeBusy()) return
    schemeMessage.set('')
    try {
      const filePath = await FileDialog.openFile({
        title: t('importColorSchemeTitle'),
        filters: [{ name: t('colorSchemeJsonFilter'), extensions: ['json'] }]
      })
      if (!filePath) return
      schemeBusy.set(true)
      const imported = await colorSchemes.importFile(filePath)
      if (imported.appearance === 'dark') desk.save({ darkColorScheme: imported.id })
      else desk.save({ lightColorScheme: imported.id })
    } catch {
      schemeMessage.set(t('nativeReadFailed'))
    } finally {
      schemeBusy.set(false)
    }
  }

  async function deleteScheme(id: string) {
    if (schemeBusy()) return
    schemeBusy.set(true)
    schemeMessage.set('')
    try {
      await colorSchemes.removeScheme(id)
      if (desk.options().darkColorScheme === id) desk.save({ darkColorScheme: DEFAULT_DARK_COLOR_SCHEME })
      if (desk.options().lightColorScheme === id) desk.save({ lightColorScheme: DEFAULT_LIGHT_COLOR_SCHEME })
    } catch {
      schemeMessage.set(t('nativeReadFailed'))
    } finally {
      schemeBusy.set(false)
    }
  }

  function segment(id: string, icon: Glyph, label: string, active: boolean, run: () => void) {
    return (
      <View
        testID={id}
        role="button"
        focusable
        accessibilityLabel={label}
        accessibilityState={{ selected: active }}
        onPress={run}
        class="px-2.5 gap-1.5 flex-1 flex-row items-center justify-center"
        style={{
          height: 28,
          borderWidth: 1,
          borderColor: active ? token('lineStrong') : 'transparent',
          borderRadius: 3,
          backgroundColor: active ? token('accent') : 'transparent'
        }}
        hoverStyle={{ backgroundColor: token(active ? 'accent' : 'hover') }}
        focusVisibleStyle={{ borderColor: token('focus'), outlineWidth: 1, outlineColor: token('focus') }}
      >
        <Icon name={icon} size={13} tone={active ? 'foreground' : 'muted-foreground'} />
        <Text
          style={{
            fontSize: 12,
            fontWeight: active ? '600' : '400',
            color: token(active ? 'foreground' : 'soft'),
            numberOfLines: 1
          }}
        >
          {label}
        </Text>
      </View>
    )
  }

  return (
    <View style={{ gap: 20 }}>
      {/* 外观与语言统一为紧凑分段控件行，控制整体垂直密度并与输入框 30px 基线一致。 */}
      <View style={{ gap: 10 }}>
        <Legend label={t('appearance')} />
        <View class="gap-3 flex-row items-center">
          <View style={{ width: 132, flexShrink: 0 }}>
            <Caption text={t('appearance')} strong />
          </View>
          <View
            class="flex-1 flex-row items-center"
            style={{
              height: 34,
              padding: 2,
              gap: 2,
              borderWidth: 1,
              borderColor: token('border'),
              borderRadius: 4,
              backgroundColor: token('subtle')
            }}
          >
            <Each of={['system', 'dark', 'light'] as const}>
              {(theme) =>
                segment(
                  'appearance-' + theme(),
                  theme() === 'system' ? 'monitor' : theme() === 'dark' ? 'moon' : 'sun',
                  t(theme() === 'system' ? 'useSystemSetting' : theme() === 'dark' ? 'dark' : 'light'),
                  state().prefs.theme === theme(),
                  () => {
                    setColorScheme(theme())
                    controller.configure({ theme: theme() })
                  }
                )
              }
            </Each>
          </View>
        </View>
        <View class="gap-3 flex-row items-center">
          <View style={{ width: 132, flexShrink: 0 }}>
            <Caption text={t('interfaceLanguage')} strong />
          </View>
          <View
            class="flex-1 flex-row items-center"
            style={{
              height: 34,
              padding: 2,
              gap: 2,
              borderWidth: 1,
              borderColor: token('border'),
              borderRadius: 4,
              backgroundColor: token('subtle')
            }}
          >
            <Each of={['zh-CN', 'en-US'] as const}>
              {(lang) =>
                segment(
                  'language-' + lang(),
                  'languages',
                  t(lang() === 'zh-CN' ? 'simplifiedChinese' : 'englishLanguageName'),
                  p.ui.language() === lang(),
                  () => controller.configure({ language: lang() })
                )
              }
            </Each>
          </View>
        </View>
      </View>

      <View style={{ gap: 10 }}>
        <Legend label={t('codeColorSchemes')} />
        <Caption text={t('codeColorSchemesDescription')} muted />
        <View class="gap-3 flex-row">
          <View class="gap-1 flex-1" style={{ minWidth: 0 }}>
            <Caption text={t('darkColorScheme')} />
            <Choice
              id="setting-dark-color-scheme"
              label={t('darkColorScheme')}
              value={selectedDark()}
              options={darkOptions()}
              onChange={(value) => desk.save({ darkColorScheme: value })}
            />
          </View>
          <View class="gap-1 flex-1" style={{ minWidth: 0 }}>
            <Caption text={t('lightColorScheme')} />
            <Choice
              id="setting-light-color-scheme"
              label={t('lightColorScheme')}
              value={selectedLight()}
              options={lightOptions()}
              onChange={(value) => desk.save({ lightColorScheme: value })}
            />
          </View>
        </View>
        <View class="gap-1.5 flex-row items-center" style={{ flexWrap: 'wrap' }}>
          <Action
            id="color-scheme-import"
            compact
            glyph="upload"
            label={t('importColorScheme')}
            disabled={schemeBusy()}
            onPress={() => void importScheme()}
          />
          <Action
            id="color-scheme-reload"
            compact
            glyph="refresh-cw"
            label={t('reloadColorSchemes')}
            disabled={schemeBusy() || colorSchemes.loading()}
            onPress={() => void colorSchemes.reload()}
          />
          <Action
            id="color-scheme-open-dir"
            compact
            glyph="folder-open"
            label={t('openColorSchemesFolder')}
            onPress={() => void colorSchemes.openDirectory()}
          />
        </View>
        <If when={schemeMessage()}>
          <Text style={{ fontSize: 12, color: token('destructive') }}>{schemeMessage()}</Text>
        </If>
        <If when={colorSchemes.warnings().length > 0}>
          <View
            class="gap-1 p-2.5"
            style={{
              borderWidth: 1,
              borderColor: token('alert'),
              borderRadius: 4,
              backgroundColor: token('orange')
            }}
          >
            <Text style={{ fontSize: 11, fontWeight: '600', color: token('alert') }}>
              {t('colorSchemeWarningsHeading')}
            </Text>
            <Each of={colorSchemes.warnings()} key="index">
              {(warn) => (
                <Text style={{ fontSize: 11, color: token('alert') }}>{`${warn().fileName}: ${warn().reason}`}</Text>
              )}
            </Each>
          </View>
        </If>
        <If when={colorSchemes.schemes().length > 0}>
          <View class="gap-1.5">
            <Each of={colorSchemes.schemes()} key={(item) => item.id}>
              {(item) => (
                <View
                  class="gap-2 px-2.5 py-1.5 flex-row items-center"
                  style={{
                    borderWidth: 1,
                    borderColor: token('border'),
                    borderRadius: 4,
                    backgroundColor: token('card')
                  }}
                >
                  <View class="flex-1" style={{ minWidth: 0 }}>
                    <Text class="text-foreground text-xs font-medium" style={{ numberOfLines: 1 }}>
                      {item().name}
                    </Text>
                    <Text
                      class="text-muted-foreground text-[10px]"
                      style={{ fontFamily: 'monospace', numberOfLines: 1 }}
                    >
                      {item().fileName}
                    </Text>
                  </View>
                  <Text class="text-muted-foreground text-[10px]">
                    {t(item().appearance === 'dark' ? 'dark' : 'light')}
                  </Text>
                  <Action
                    id={'delete-scheme-' + item().id}
                    compact
                    glyph="trash-2"
                    label={t('removeColorScheme')}
                    disabled={schemeBusy()}
                    onPress={() => void deleteScheme(item().id)}
                  />
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>

      <View style={{ gap: 10 }}>
        <Legend label={t('optionsCommitIdentity')} />
        <Identity ui={p.ui} />
      </View>

      <View style={{ gap: 10 }}>
        <Legend label={t('binaryPreview')} />
        <View class="gap-3 flex-row items-center">
          <View class="flex-1" style={{ gap: 2 }}>
            <Caption text={t('binaryPreviewLimit')} strong />
            <Caption text={t('binaryPreviewLimitDescription')} muted />
          </View>
          <View class="gap-1.5 flex-row items-center">
            <View style={{ width: 88 }}>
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
      </View>
    </View>
  )
}

/** 保留原始草稿中的空格。每次变更只序列化姓名和邮箱，头像与整个历史列表都不读取默认身份。 */
function Identity(p: { ui: UI }) {
  const { desk, t } = p.ui
  const initial = parseCommitIdentity(desk.options().identity)
  const author = signal(initial.name)
  const email = signal(initial.email)
  function update(name: string, mail: string) {
    author.set(name)
    email.set(mail)
    desk.save({ identity: formatCommitIdentity(name, mail) })
  }
  return (
    <View style={{ gap: 10 }}>
      <View class="gap-3 flex-row items-center">
        <Author identity={email() || author()} initials={author() || email()} detail />
        <View class="flex-1" style={{ gap: 2, minWidth: 0 }}>
          <Caption text={t('authorAndEmail')} strong />
          <Caption text={t('encodedLoreIdentityUsedRepository_df34')} muted />
        </View>
        <If when={author() || email()}>
          <Action id="clear-identity" compact label={t('clear')} onPress={() => update('', '')} />
        </If>
      </View>
      <View class="gap-3 flex-row">
        <View style={{ flex: 2, gap: 4, minWidth: 0 }}>
          <Caption text={t('authorName')} />
          <FieldInput
            id="setting-identity"
            label={t('defaultCommitAuthor')}
            placeholder={t('exampleAuthorName')}
            value={author()}
            set={(v) => update(v, email())}
            maxLength={240}
          />
        </View>
        <View style={{ flex: 3, gap: 4, minWidth: 0 }}>
          <Caption text={t('email')} />
          <FieldInput
            id="setting-email"
            label={t('defaultCommitEmail')}
            placeholder={t('exampleAuthorEmail')}
            value={email()}
            set={(v) => update(author(), v)}
            maxLength={254}
          />
        </View>
      </View>
    </View>
  )
}

function Maintenance(p: { ui: UI }) {
  const { desk, t, fmt, word, gateway, updater } = p.ui
  const logs = useRead(
    () => true,
    () =>
      gateway.device<{
        directoryPath?: string
        directory?: string
        maxFileSizeBytes?: number
        retainedFileCount?: number
        size?: number
      }>('application_log_info')
  )
  const failed = signal(false)
  async function openLogs() {
    try {
      failed.set(false)
      await gateway.device('application_log_open_directory')
    } catch {
      failed.set(true)
    }
  }
  const u = () => updater.state()
  const updatePercent = () => computeUpdatePercent(u().progress)
  const updateSummary = () => {
    const state = u()
    if (state.phase === 'checking') return t('checkingForUpdates')
    if (state.phase === 'unsupported') return t('updatesOnlyDesktopRelease')
    if (state.phase === 'up-to-date') return t('latestVersionInstalled')
    if (state.phase === 'available' && state.update) {
      return fmt('status.updateVersionAvailable', {
        current: appInfo().version || '0.0.0',
        available: state.update.version
      })
    }
    if (state.phase === 'downloading') {
      const pct = updatePercent()
      return pct !== null ? fmt('status.downloadingUpdatePercent', { percent: pct }) : t('downloadingUpdate')
    }
    if (state.phase === 'installing') return t('installingUpdate')
    if (state.phase === 'staged-on-quit') return t('updateScheduledOnQuit')
    if (state.phase === 'error') {
      return state.signatureInvalid
        ? t('updateSignatureVerificationFailed')
        : state.errorPhase === 'install'
          ? t('updateInstallFailedDescription')
          : t('updateCheckFailedDescription')
    }
    return ''
  }
  const triggerUpdateAction = () => {
    const phase = u().phase
    if (phase === 'available' || phase === 'downloading' || phase === 'installing' || phase === 'staged-on-quit') {
      desk.popup.set({ kind: 'update' })
      return
    }
    void updater.check({ quiet: false, openDialogOnAvailable: true })
  }
  return (
    <View style={{ gap: 16 }}>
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
              {logs.loading()
                ? t('loadingLogDirectory')
                : (logs.value()?.directoryPath ?? logs.value()?.directory ?? t('unableToOpenLogDirectory'))}
            </Text>
          </View>
          <If when={logs.value()}>
            {(info) => (
              <Caption
                text={
                  info().maxFileSizeBytes && info().retainedFileCount
                    ? `${formatBytes(info().maxFileSizeBytes!)} × ${info().retainedFileCount}`
                    : formatBytes(info().size ?? 0)
                }
                muted
              />
            )}
          </If>
          <Action
            id="open-logs"
            glyph="folder-open"
            label={t('openLogDirectory')}
            disabled={!logs.value()}
            onPress={() => void openLogs()}
          />
        </View>
      </View>
      <Legend label={t('applicationUpdates')} />
      <View class="gap-1.5">
        <Check
          id="setting-auto-check-updates"
          label={t('automaticallyCheckForUpdates')}
          active={desk.options().autoCheckUpdates !== false}
          set={(checked) => desk.save({ autoCheckUpdates: checked })}
        />
        <Caption text={t('automaticUpdateCheckDescription')} muted />
      </View>
      <View class="pt-1 flex-row items-center" style={{ gap: 8, flexWrap: 'wrap' }}>
        <View class="flex-1" style={{ minWidth: 180 }}>
          <Caption text={t('currentVersion')} strong />
          <Caption text={appInfo().name + ' ' + appInfo().version} muted />
        </View>
        <Action
          id="check-updates-preferences"
          glyph="refresh-cw"
          primary={u().phase === 'available'}
          disabled={u().phase === 'checking' || u().phase === 'installing'}
          label={
            u().phase === 'checking'
              ? t('checkingForUpdates')
              : u().phase === 'available'
                ? t('applicationUpdateAvailable')
                : t('checkForUpdates')
          }
          onPress={triggerUpdateAction}
        />
      </View>
      <If when={updateSummary()}>
        <Text
          testID="update-status-summary"
          style={{
            fontSize: 12,
            color: token(
              u().phase === 'error' ? 'destructive' : u().phase === 'available' ? 'primary' : 'muted-foreground'
            )
          }}
        >
          {updateSummary()}
        </Text>
      </If>
      <If when={failed()}>
        <Caption text={word('openError')} />
      </If>
    </View>
  )
}
