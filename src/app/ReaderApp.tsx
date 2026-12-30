import i18next from 'i18next'
import { Image, Text, View, cleanup, computed, locale, setColorScheme, signal, token } from 'nsh'
import { Input, ResizablePanel, ResizablePanelGroup } from 'nsh/base'
import { currentWindow, FileDialog, windowState } from 'nsh/desktop'

import type icon from '../../assets/lore.png'
import { createReader, initialReaderState } from '../features/native-reader'
import { createUpdaterController, initialUpdaterState, type UpdaterAdapter } from '../features/native-reader/updater'
import en from '../i18n/locales/en-US'
import zh from '../i18n/locales/zh-CN'
import type { Gateway, Command } from '../services/lore/nativeGateway'
import type { ReaderApi } from '../services/lore/nativeReader'
import { Icon, Tool } from '../ui/Surface'
import { Action, Hint, reason, type UI, type Label } from '../ui/ui'
import { BrowserView } from '../views/BrowserView'
import { ChangesView } from '../views/ChangesView'
import { History } from '../views/History'
import { Inspector } from '../views/Inspector'
import { ReferenceOverview } from '../views/ReferenceOverview'
import { References } from '../views/References'
import { Chrome, StatusBar } from './Chrome'
import { createColorSchemeStore } from './colorSchemes'
import { createDesk, type Field, type Word } from './desk'
import { Panels } from './Panels'
import { createNativeUpdaterAdapter } from './updaterAdapter'
import { Split } from './Workspace'

/** 每个宿主拥有自己的 i18next 实例，只引入资源和纯逻辑，不导入 React Provider。 */
function translations() {
  const tr = i18next.createInstance()
  void tr.init({
    resources: { 'zh-CN': { translation: zh }, 'en-US': { translation: en } },
    lng: 'en-US',
    fallbackLng: 'en-US',
    initAsync: false,
    interpolation: { escapeValue: false }
  })
  return tr
}

const busyKeys = {
  opening: 'nativePendingOpen',
  history: 'nativePendingHistory',
  changes: 'nativePendingChanges',
  files: 'loadingTheCommittedFileTree',
  diff: 'nativePendingDiff'
} as const

export function ReaderApp(props: { api: ReaderApi; icon: typeof icon; gateway: Gateway; updater?: UpdaterAdapter }) {
  const state = signal(initialReaderState)
  const controller = createReader(props.api, (next) => state.set(next))
  const tr = translations()
  const language = computed(
    () => state().prefs.language ?? (locale()?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US')
  )
  const t = (key: Label) => tr.t(key, { lng: language() })
  const gateway = props.gateway
  const desk = createDesk(state, controller, gateway)
  const colorSchemes = createColorSchemeStore(gateway, desk.options, () => state().prefs.theme)
  const updaterAdapter = props.updater ?? createNativeUpdaterAdapter()
  const updaterState = signal(initialUpdaterState(false))
  const updaterController = createUpdaterController(updaterAdapter, (next) => updaterState.set(next))
  updaterState.set(updaterController.getState())
  const updater: UI['updater'] = {
    state: () => updaterState(),
    check: async (checkOptions) => {
      const found = await updaterController.check({
        quiet: checkOptions?.quiet,
        locale: language()
      })
      // 启动静默检查不打断已打开的弹层；用户在维护页主动点击“检查更新”时允许切入更新弹窗。
      const canOpenDialog = !desk.popup() || (!checkOptions?.quiet && desk.popup()?.kind === 'settings')
      if (mounted && found && checkOptions?.openDialogOnAvailable && canOpenDialog) {
        desk.popup.set({ kind: 'update' })
      }
      return found
    },
    downloadAndInstall: (mode) => updaterController.downloadAndInstall(mode),
    cancelDownload: () => updaterController.cancelDownload()
  }
  const word = (key: Word) => tr.t('nativeUi.' + key, { lng: language() })
  const field = (key: Field) => tr.t('nativeFields.' + key, { lng: language() })
  const command = (key: Command) => tr.t('nativeCommands.' + key, { lng: language() })
  const ui: UI = {
    state,
    controller,
    t,
    fmt: (key, params) => String(tr.t(key, params ? { lng: language(), ...params } : { lng: language() })),
    language,
    desk,
    gateway,
    colorSchemes,
    updater,
    word,
    field,
    command,
    errorText: () => errorText(),
    publishHint: (branch) => tr.t('status.publishSameIdHint', { lng: language(), branch }),
    storageText: (key, count, size) => tr.t('status.' + key, { lng: language(), count, size }),
    justNow: () => tr.t('status.justNow', { lng: language() }),
    count: (name, count) => tr.t('status.' + name, { lng: language(), count })
  }
  const path = signal('')
  const switching = desk.showingPicker
  const { root, options, tab, busy } = desk
  const showWelcome = () => !root() || switching()
  const open = async (directory: string) => {
    await desk.open(directory)
    if (!state().error && !switching()) path.set('')
    else if (state().error === 'reader_unmanaged') {
      // 只对探测结果明确为普通目录的路径给出初始化表单，不自动执行写入。
      path.set(directory)
      controller.dismiss()
      desk.form('lore_repository_initialize', { directoryPath: directory })
    }
  }
  async function choose() {
    try {
      const selected = await FileDialog.openFolder({ title: t('nativeFolder') })
      if (selected) await open(selected)
    } catch {
      desk.error.set('native_choose_failed')
    }
  }
  let mounted = true
  let lastFocusScanAt = 0
  let stopFocusWatch: (() => void) | undefined
  try {
    stopFocusWatch = currentWindow().on('focusChange', (event) => {
      if (!mounted || !event.focused) return
      const now = Date.now()
      if (now - lastFocusScanAt < 400) return
      lastFocusScanAt = now
      void desk.scanQuiet({ forceReloadPreview: true })
    })
  } catch {
    // 无头测试或非桌面宿主没有原生窗口句柄，跳过窗口焦点监听。
  }
  // 可见窗口按工作区规模与上次扫描耗时自适应轮询：聚焦与并排可见终端时均可感知外部 CLI 提交与磁盘变更，
  // 最小化或隐藏时停止轮询，同时避免上万变更仓库的高频后台全扫与用户暂存争抢同一仓库锁。
  let workspacePollTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleWorkspacePoll = () => {
    if (!mounted) return
    const currentWin = windowState()
    const interval = desk.pollIntervalMs(Boolean(currentWin?.focused))
    workspacePollTimer = setTimeout(() => {
      void (async () => {
        try {
          const win = windowState()
          if (mounted && win && (win.focused || (win.visible && !win.minimized)) && options().watch !== false) {
            await desk.scanQuiet()
          }
        } finally {
          scheduleWorkspacePoll()
        }
      })()
    }, interval)
  }
  scheduleWorkspacePoll()
  cleanup(() => {
    mounted = false
    if (workspacePollTimer) clearTimeout(workspacePollTimer)
    stopFocusWatch?.()
    updaterController.dispose()
    desk.dispose()
    controller.dispose()
  })
  void controller.start().then(() => {
    if (!mounted) return
    setColorScheme(state().prefs.theme)
    desk.detectTools()
    void colorSchemes.reload()
    if (options().autoCheckUpdates !== false) {
      void updater.check({ quiet: true, openDialogOnAvailable: true })
    }
    const last = state().prefs.lastRoot
    if (last && options().openRoots.includes(last)) void open(last)
  })
  const error = () => desk.error() || state().error || state().prefsError || ''
  const errorText = () => {
    const code = error()
    const special = new Map<string, Word>(
      Object.entries({
        commit_identity_missing: 'identityRequired',
        native_conflict_active: 'conflicting',
        native_protected: 'protected',
        native_drift: 'stale',
        nothing_staged: 'requiresStage',
        native_invalid_request: 'invalidRequest',
        native_confirmation_required: 'expected',
        native_publish_create: 'publishCreateFailed',
        native_publish_config: 'publishConfigFailed',
        native_publish_push: 'publishPushFailed',
        no_remote: 'noRemote',
        native_no_feed: 'noFeed',
        conflict_markers_present: 'conflictMarker',
        native_external_failed: 'openError'
      } as const)
    )
    const key = special.get(code)
    const description = key ? word(key) : code === 'native_choose_failed' ? t('nativeChooseFailed') : t(reason(code))
    return tr.t('status.nativeFailure', { lng: language(), reason: description, code })
  }
  const dismiss = () => {
    desk.error.set('')
    controller.dismiss()
    desk.notify(null)
  }
  const disable = () => !!busy() || state().busy === 'opening'
  const navigate = (key: string, modifier: boolean) => {
    if (key === 'Escape') {
      if (desk.popup()) desk.closePanel()
      else if (switching()) switching.set(false)
      else dismiss()
      return
    }
    // 弹层打开期间屏蔽全局工作区快捷键，防止覆盖表单草稿或误关闭底层仓库标签。
    if (!modifier || desk.popup()) return
    const inWorkspace = !showWelcome() && Boolean(root())
    switch (key.toLowerCase()) {
      case 'o':
        switching.set(true)
        return
      case 'p':
        desk.popup.set({ kind: 'commands' })
        return
      case 'f':
        desk.popup.set({ kind: 'search' })
        return
      case 'r':
        if (inWorkspace && !busy()) void desk.refresh()
        return
      case 'w':
        if (inWorkspace && !busy()) void desk.closeTab(root())
        return
      case '1':
        if (inWorkspace) desk.activate('browse')
        return
      case '2':
        if (inWorkspace) desk.activate('history')
        return
      case '3':
        if (inWorkspace) desk.activate('changes')
        return
    }
  }
  const errorVisible = () => !!error() || !!desk.notice()
  return (
    <View
      class="bg-background flex-1"
      onLayout={(e) => desk.width.set(e.bounds.size.width)}
      style={{ borderWidth: 1, borderColor: token('border') }}
      onKeyDown={(e) => {
        if (!e.isComposing) navigate(e.key, e.modifiers.control || e.modifiers.platform)
      }}
    >
      <Chrome ui={ui} welcome={showWelcome()} choose={() => void choose()} />
      {/* 仓库标识变化时重建目录、草稿与选区。同一仓库刷新只更新事实，不丢掉正在输入的内容。 */}
      <If
        when={showWelcome()}
        else={
          <Each of={[root()]} key={(path) => path}>
            {() => (
              <ResizablePanelGroup
                style={{ flex: 1 }}
                handleThumbStyle={{ display: 'none' }}
                handleAccessibilityLabel={t('resizeTheSidebar')}
              >
                <ResizablePanel
                  visible={state().prefs.sidebar}
                  fixed
                  size={state().prefs.sidebarWidth}
                  minSize={190}
                  maxSize={390}
                  onResize={(e) => controller.resize({ sidebarWidth: e.size })}
                >
                  <If when={state().prefs.sidebar}>
                    <References ui={ui} />
                  </If>
                </ResizablePanel>
                <ResizablePanel minSize={670}>
                  <If when={tab() === 'history'}>
                    <Split
                      ui={ui}
                      left={() => (
                        <View class="flex-1">
                          <If when={desk.overview()} else={<History ui={ui} />}>
                            {(kind) => (
                              <Each of={[kind()]} key={(item) => item}>
                                {(item) => <ReferenceOverview ui={ui} tags={item() === 'allTags'} />}
                              </Each>
                            )}
                          </If>
                        </View>
                      )}
                      right={() => <Inspector ui={ui} />}
                    />
                  </If>
                  <If when={tab() === 'changes'}>
                    <ChangesView ui={ui} />
                  </If>
                  <If when={tab() === 'browse'}>
                    <BrowserView ui={ui} />
                  </If>
                </ResizablePanel>
              </ResizablePanelGroup>
            )}
          </Each>
        }
      >
        <View class="flex-1 items-center justify-center" testID="welcome">
          <View class="items-center" style={{ width: 600, gap: 10 }}>
            <Image src={props.icon} style={{ width: 96, height: 96, marginBottom: 9 }} />
            <Text style={{ fontSize: 11, color: token('muted-foreground'), fontFamily: 'monospace' }}>
              {t('loreWorkspace')}
            </Text>
            <Text class="text-foreground font-semibold" style={{ fontSize: 22 }}>
              {t('openOrInitializeALoreProject')}
            </Text>
            <View class="gap-2 flex-row items-center" style={{ marginTop: 20 }}>
              <View
                testID="choose-folder"
                role="button"
                focusable
                disabled={disable()}
                accessibilityLabel={t('chooseAProjectDirectory')}
                class="gap-2 px-4 flex-row items-center justify-center"
                style={{
                  minWidth: 170,
                  height: 38,
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor: token('primary'),
                  backgroundColor: token('primary'),
                  opacity: disable() ? 0.55 : 1
                }}
                hoverStyle={{ backgroundColor: token('primaryHover'), borderColor: token('primaryHover') }}
                focusVisibleStyle={{ borderColor: token('focus'), outlineWidth: 1, outlineColor: token('focus') }}
                onPress={() => void choose()}
              >
                <Icon name="folder-open" size={16} tone="primary-foreground" />
                <Text style={{ fontSize: 12, fontWeight: '600', color: token('primary-foreground') }}>
                  {t('chooseAProjectDirectory')}
                </Text>
              </View>
              <View
                testID="server"
                role="button"
                focusable
                disabled={disable()}
                accessibilityLabel={t('browseRemoteRepositories')}
                class="gap-2 px-4 flex-row items-center justify-center"
                style={{
                  minWidth: 170,
                  height: 38,
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor: token('lineStrong'),
                  backgroundColor: token('secondary'),
                  opacity: disable() ? 0.55 : 1
                }}
                hoverStyle={{ backgroundColor: token('hover'), borderColor: token('focus') }}
                focusVisibleStyle={{ borderColor: token('focus'), outlineWidth: 1, outlineColor: token('focus') }}
                onPress={() => desk.form('lore_repository_list')}
              >
                <Icon name="cloud-cog" size={16} />
                <Text class="text-foreground text-xs">{t('browseRemoteRepositories')}</Text>
              </View>
            </View>
            <View class="gap-1 flex-row items-center">
              <Icon name="shield-check" size={13} tone="muted-foreground" />
              <Text style={{ fontSize: 11, color: token('muted-foreground') }}>
                {t('ordinaryDirectoriesAskConfirmationFirst_9abc')}
              </Text>
            </View>
            <View class="gap-2 flex-row items-center" style={{ width: 480, marginTop: 10 }}>
              <Input
                testID="repo-path"
                value={path()}
                placeholder={t('nativeFolderPrompt')}
                accessibilityLabel={t('nativeFolderPrompt')}
                style={{
                  flex: 1,
                  height: 31,
                  fontSize: 12,
                  borderWidth: 1,
                  paddingHorizontal: 9,
                  borderRadius: 3,
                  borderColor: token('border'),
                  color: token('foreground'),
                  backgroundColor: token('input')
                }}
                onChange={(e) => path.set(e.value)}
                onSubmit={(e) => void open(e.text)}
                focusStyle={{ borderColor: token('focus') }}
                hoverStyle={{ borderColor: token('focus') }}
              />
              <Action
                id="open"
                label={word('open')}
                disabled={!state().ready || !path() || disable()}
                onPress={() => void open(path())}
              />
            </View>
            <View class="gap-2 flex-row items-center">
              <Action
                id="initialize"
                label={word('initialize')}
                onPress={() => desk.form('lore_repository_initialize', { directoryPath: path() })}
              />
              <Action id="clone" label={word('clone')} onPress={() => desk.form('lore_repository_clone')} />
              <Action
                id="accounts"
                label={word('accounts')}
                onPress={() => desk.popup.set({ kind: 'settings', page: 'accounts' })}
              />
              <If when={root()}>
                <Action
                  id="cancel-switch"
                  label={t('cancel')}
                  onPress={() => {
                    dismiss()
                    switching.set(false)
                  }}
                />
              </If>
            </View>
            <If when={options().recentRoots.length}>
              <View style={{ marginTop: 6, width: 480, gap: 4 }}>
                <Text style={{ fontSize: 11, color: token('muted-foreground') }}>{word('recent')}</Text>
                <Each of={options().recentRoots.slice(0, 3)}>
                  {(item) => (
                    <View
                      role="button"
                      focusable
                      accessibilityLabel={item()}
                      testID={'recent-' + item()}
                      class="gap-2 px-2 flex-row items-center"
                      style={{ height: 28, borderRadius: 3 }}
                      hoverStyle={{ backgroundColor: token('hover') }}
                      focusVisibleStyle={{ backgroundColor: token('chosen') }}
                      onPress={() => void open(item())}
                    >
                      <Icon name="boxes" size={13} />
                      <Text
                        class="text-foreground text-xs"
                        style={{ flex: 1, numberOfLines: 1, textOverflow: 'ellipsis-start' }}
                      >
                        {item()}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </View>
      </If>
      {/* Toast 不能占用主布局高度，避免完成写入时列表和分隔线跳动。 */}
      <If when={errorVisible()}>
        <View
          testID="notice"
          class="gap-2 p-3 flex-row items-start"
          role="alert"
          tooltip={<Hint text={error() ? errorText() : word(desk.notice() ?? 'done')} />}
          style={{
            position: 'absolute',
            bottom: 38,
            right: 16,
            width: 396,
            borderRadius: 5,
            borderWidth: 1,
            borderColor: token(error() ? 'destructive' : desk.notice() === 'conflictChanged' ? 'alert' : 'lineStrong'),
            backgroundColor: token('sheet'),
            zIndex: 5
          }}
        >
          <Icon
            name={error() || desk.notice() === 'conflictChanged' ? 'triangle-alert' : 'circle-check'}
            tone={error() ? 'destructive' : desk.notice() === 'conflictChanged' ? 'alert' : 'success'}
          />
          <View class="flex-1" style={{ gap: 2 }}>
            <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
              {error() ? word('failed') : desk.notice() === 'conflictChanged' ? word('conflicting') : word('done')}
            </Text>
            <Text style={{ fontSize: 11, lineHeight: 16, color: token('soft'), numberOfLines: 3 }}>
              {error() ? errorText() : word(desk.notice() ?? 'done')}
            </Text>
          </View>
          <Tool id="dismiss" label={t('close')} icon="x" onPress={dismiss} />
        </View>
      </If>
      <StatusBar ui={ui} pending={state().busy ? t(busyKeys[state().busy!]) : ''} />
      <Panels ui={ui} />
    </View>
  )
}
