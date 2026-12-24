import i18next from 'i18next'
import { Image, Scroll, Text, View, cleanup, computed, locale, setColorScheme, signal, token, colorScheme } from 'nsh'
import { Input, ResizablePanel, ResizablePanelGroup } from 'nsh/base'
import { FileDialog } from 'nsh/desktop'

import { createReader, initialReaderState } from '../src/features/native-reader'
import { reorderProjects } from '../src/features/native-reader/navigation'
import en from '../src/i18n/locales/en-US'
import zh from '../src/i18n/locales/zh-CN'
import type { Gateway, Command } from '../src/services/lore/nativeGateway'
import type { ReaderApi } from '../src/services/lore/nativeReader'
import type icon from './assets/lore.png'
import { BrowserView } from './BrowserView'
import { ChangesView } from './ChangesView'
import { createDesk, type Field, type Word } from './desk'
import { History } from './History'
import { Inspector } from './Inspector'
import { ToolsView, Panels } from './Panels'
import { References } from './References'
import { Action, reason, type UI, type Label } from './ui'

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

export function ReaderApp(props: { api: ReaderApi; icon: typeof icon; gateway: Gateway }) {
  const state = signal(initialReaderState)
  const controller = createReader(props.api, (next) => state.set(next))
  const tr = translations()
  const language = computed(
    () => state().prefs.language ?? (locale()?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US')
  )
  const t = (key: Label) => tr.t(key, { lng: language() })
  const gateway = props.gateway
  const desk = createDesk(state, controller, gateway)
  const word = (key: Word) => tr.t('nativeUi.' + key, { lng: language() })
  const field = (key: Field) => tr.t('nativeFields.' + key, { lng: language() })
  const command = (key: Command) => tr.t('nativeCommands.' + key, { lng: language() })
  const ui: UI = {
    state,
    controller,
    t,
    language,
    desk,
    gateway,
    word,
    field,
    command,
    count: (name, count) => tr.t('status.' + name, { lng: language(), count })
  }
  const path = signal('')
  const switching = desk.showingPicker
  const { root, options, tab, busy } = desk
  const showWelcome = () => !root() || switching()
  const labels = (key: string) => key.split(/[\\/]/).filter(Boolean).at(-1) ?? key
  const open = async (directory: string) => {
    await desk.open(directory)
    if (!switching()) path.set('')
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
  cleanup(() => {
    mounted = false
    desk.dispose()
    controller.dispose()
  })
  void controller.start().then(() => {
    if (!mounted) return
    setColorScheme(state().prefs.theme)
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
      if (desk.popup()) desk.popup.set(null)
      else if (switching()) switching.set(false)
      else dismiss()
      return
    }
    if (!modifier) return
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
        if (!busy()) void desk.refresh()
        return
      case 'w':
        if (!busy()) void desk.closeTab(root())
        return
      case '1':
        desk.activate('browse')
        return
      case '2':
        desk.activate('history')
        return
      case '3':
        desk.activate('changes')
        return
    }
  }
  // 只有本窗口中仍然打开的路径才是拖放目标。快捷键沿用同一顺序更新逻辑。
  const moveProject = (source: unknown, target: string, after: boolean) => {
    if (disable()) return
    const roots = options().openRoots
    const next = reorderProjects(roots, source, target, after)
    if (next !== roots) desk.save({ openRoots: next })
  }
  const tabs = ['browse', 'history', 'changes', 'tools'] as const
  const errorVisible = () => !!error() || !!desk.notice()
  return (
    <View
      class="bg-background flex-1"
      onKeyDown={(e) => {
        if (!e.isComposing) navigate(e.key, e.modifiers.control || e.modifiers.platform)
      }}
    >
      <View class="bg-card border-border px-3 gap-2 flex-row items-center border-b" style={{ height: 48 }}>
        <Image src={props.icon} style={{ width: 24, height: 24 }} />
        <Text class="text-foreground font-semibold" style={{ fontSize: 14 }}>
          Lore Native
        </Text>
        <If when={!showWelcome()}>
          <Action
            id="switch-repository"
            label={labels(root())}
            hint={root()}
            onPress={() => desk.popup.set({ kind: 'projects' })}
            disabled={disable()}
          />
          <If when={!state().prefs.sidebar || tab() !== 'history'}>
            <Action
              id="current-branch"
              label={state().workspace?.branch || t('noAttachedBranch')}
              hint={t('nativeNavigate')}
              onPress={() => {
                controller.configure({ sidebar: true })
                desk.activate('history')
              }}
            />
          </If>
          <Action id="refresh" label={t('refresh')} disabled={disable()} onPress={() => void desk.refresh()} />
          <Action
            id="sync"
            label={command('lore_sync') + (state().workspace?.behind ? ' ↓' + state().workspace?.behind : '')}
            disabled={disable() || !!desk.status()?.conflict}
            onPress={() => desk.form('lore_sync')}
          />
          <Action
            id="push"
            label={command('lore_push') + (state().workspace?.ahead ? ' ↑' + state().workspace?.ahead : '')}
            disabled={disable()}
            onPress={() => desk.form('lore_push')}
          />
        </If>
        <View class="flex-1" />
        <Action id="search" label={word('search')} onPress={() => desk.popup.set({ kind: 'search' })} />
        <Action id="activity" label={word('operations')} onPress={() => desk.popup.set({ kind: 'activity' })} />
        <Action id="settings" label={word('openConfig')} onPress={() => desk.popup.set({ kind: 'settings' })} />
        <Action
          id="language"
          label={t(language() === 'zh-CN' ? 'englishLanguageName' : 'simplifiedChinese')}
          hint={t('nativeLanguage')}
          disabled={!state().ready}
          onPress={() => controller.configure({ language: language() === 'zh-CN' ? 'en-US' : 'zh-CN' })}
        />
        <Action
          id="theme"
          label={t(colorScheme() === 'dark' ? 'light' : 'dark')}
          hint={t('nativeNextTheme')}
          disabled={!state().ready}
          onPress={() => {
            const theme = colorScheme() === 'dark' ? 'light' : 'dark'
            setColorScheme(theme)
            controller.configure({ theme })
          }}
        />
      </View>
      <If when={options().openRoots.length > 0}>
        <View class="border-border gap-2 px-3 flex-row items-center border-b" style={{ height: 39 }}>
          <Scroll horizontal style={{ flex: 1 }} contentStyle={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
            <Each of={options().openRoots}>
              {(item) => (
                <View
                  class="gap-1 data-drag-over:bg-accent flex-row"
                  testID={'tab-' + item()}
                  dragValue={item()}
                  canDrop={(value) =>
                    typeof value === 'string' && value !== item() && options().openRoots.includes(value)
                  }
                  onDrop={(e) => moveProject(e.value, item(), e.x >= e.width / 2)}
                  onKeyDown={(e) => {
                    if (!e.modifiers.alt || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return
                    const roots = options().openRoots
                    const next = e.key === 'ArrowRight'
                    const target = roots[roots.indexOf(item()) + (next ? 1 : -1)]
                    if (target) moveProject(item(), target, next)
                  }}
                >
                  <Action
                    id={'repo-' + item()}
                    label={labels(item())}
                    hint={item()}
                    active={item() === root()}
                    disabled={disable()}
                    onPress={() => {
                      if (item() === root()) switching.set(false)
                      else void open(item())
                    }}
                  />
                  <Action
                    id={'close-' + item()}
                    label="×"
                    hint={word('closeTab')}
                    disabled={disable()}
                    onPress={() => void desk.closeTab(item())}
                  />
                </View>
              )}
            </Each>
          </Scroll>
          <Action
            id="add-repository"
            label="＋"
            hint={word('newTab')}
            disabled={disable()}
            onPress={() => {
              dismiss()
              switching.set(true)
            }}
          />
        </View>
      </If>
      <If when={!showWelcome()}>
        <View class="border-border px-3 gap-2 flex-row items-center border-b" style={{ height: 43 }}>
          <Each of={tabs}>
            {(item) => (
              <Action
                id={'view-' + item()}
                active={tab() === item()}
                label={
                  word(item()) +
                  (item() === 'changes' && desk.status()?.changes.length ? ' · ' + desk.status()!.changes.length : '')
                }
                onPress={() => desk.activate(item())}
              />
            )}
          </Each>
          <View class="flex-1" />
          <If when={tab() === 'history'}>
            <Action
              id="all-branches"
              label={word('allBranches')}
              onPress={() => desk.popup.set({ kind: 'allBranches' })}
            />
            <Action id="all-tags" label={word('allTags')} onPress={() => desk.popup.set({ kind: 'allTags' })} />
            <Action
              id="sidebar"
              label={state().prefs.sidebar ? t('hideBranchSidebar') : t('showBranchSidebar')}
              onPress={() => controller.configure({ sidebar: !state().prefs.sidebar })}
            />
          </If>
          <Action id="commands" label={word('commands')} onPress={() => desk.popup.set({ kind: 'commands' })} />
          <Action
            id="repo-settings"
            label={word('config')}
            onPress={() => desk.form('lore_repository_config_update')}
          />
        </View>
      </If>
      <If when={errorVisible()}>
        <View class="border-border gap-2 px-4 py-2 flex-row items-center border-b">
          <Text style={{ flex: 1, fontSize: 13, color: token(error() ? 'destructive' : 'foreground') }}>
            {error() ? errorText() : word(desk.notice() ?? 'done')}
          </Text>
          <Action id="dismiss" label={t('close')} onPress={dismiss} />
        </View>
      </If>
      {/* 仓库标识变化时重建目录、草稿与选区。同一仓库刷新只更新事实，不丢掉正在输入的内容。 */}
      <If
        when={showWelcome()}
        else={
          <Each of={[root()]} key={(path) => path}>
            {() => (
              <View class="flex-1">
                <If when={tab() === 'history'}>
                  <ResizablePanelGroup
                    style={{ flex: 1 }}
                    handleThumbStyle={{ display: 'none' }}
                    handleAccessibilityLabel={t('resizeTheInspector')}
                  >
                    <ResizablePanel
                      visible={state().prefs.sidebar}
                      fixed
                      size={state().prefs.sidebarWidth}
                      minSize={170}
                      maxSize={400}
                      onResize={(e) => controller.resize({ sidebarWidth: e.size })}
                    >
                      <If when={state().prefs.sidebar}>
                        <References ui={ui} />
                      </If>
                    </ResizablePanel>
                    <ResizablePanel minSize={345}>
                      <History ui={ui} />
                    </ResizablePanel>
                    <ResizablePanel
                      fixed
                      minSize={488}
                      size={state().prefs.inspectorWidth}
                      onResize={(e) => controller.resize({ inspectorWidth: e.size })}
                    >
                      <Inspector ui={ui} />
                    </ResizablePanel>
                  </ResizablePanelGroup>
                </If>
                <If when={tab() === 'changes'}>
                  <ChangesView ui={ui} />
                </If>
                <If when={tab() === 'browse'}>
                  <BrowserView ui={ui} />
                </If>
                <If when={tab() === 'tools'}>
                  <ToolsView ui={ui} />
                </If>
              </View>
            )}
          </Each>
        }
      >
        <View class="flex-1 items-center justify-center">
          <View style={{ width: 620, gap: 15 }}>
            <Image src={props.icon} style={{ width: 52, height: 52 }} />
            <Text class="text-foreground font-semibold" style={{ fontSize: 23 }}>
              {t('nativeBrowseTitle')}
            </Text>
            <Text class="text-muted-foreground text-sm">{word('caption')}</Text>
            <Input
              testID="repo-path"
              value={path()}
              placeholder={t('nativeFolderPrompt')}
              accessibilityLabel={t('nativeFolderPrompt')}
              style={{
                height: 38,
                fontSize: 14,
                borderWidth: 1,
                paddingHorizontal: 10,
                borderRadius: 5,
                borderColor: token('border'),
                color: token('foreground'),
                backgroundColor: token('card')
              }}
              onChange={(e) => path.set(e.value)}
              onSubmit={(e) => void open(e.text)}
              focusStyle={{ borderColor: token('focus') }}
            />
            <View class="gap-2 flex-row items-center">
              <Action id="choose-folder" label={t('nativeFolder')} onPress={() => void choose()} disabled={disable()} />
              <Action
                id="open"
                primary
                label={word('open')}
                onPress={() => void open(path())}
                disabled={!state().ready || !path() || disable()}
              />
              <Action
                id="initialize"
                label={word('initialize')}
                onPress={() => desk.form('lore_repository_initialize', { directoryPath: path() })}
              />
              <Action id="clone" label={word('clone')} onPress={() => desk.form('lore_repository_clone')} />
              <Action id="server" label={word('server')} onPress={() => desk.form('lore_repository_list')} />
              <Action id="accounts" label={word('accounts')} onPress={() => desk.popup.set({ kind: 'accounts' })} />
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
            <If when={options().recentRoots.length > 0}>
              <Text class="text-muted-foreground text-xs">{word('recent')}</Text>
              <Each of={options().recentRoots.slice(0, 4)}>
                {(r) => (
                  <View class="flex-row">
                    <Action id={'recent-' + r()} label={r()} onPress={() => void open(r())} />
                  </View>
                )}
              </Each>
            </If>
          </View>
        </View>
      </If>
      <View class="bg-card border-border px-3 gap-3 flex-row items-center border-t" style={{ height: 28 }}>
        <Text class="text-muted-foreground text-xs" style={{ flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
          {root()}
        </Text>
        <If when={state().busy}>{(phase) => <Text class="text-foreground text-xs">{t(busyKeys[phase()])}</Text>}</If>
        <If when={busy()}>
          {(current) => (
            <Text class="text-foreground text-xs">
              {command(current()) + ' ' + word('running') + ' ' + desk.progress()}
            </Text>
          )}
        </If>
        <If when={state().workspace}>
          {(workspace) => (
            <Text class="text-muted-foreground text-xs">
              {t(
                ({ unauthorized: 'nativeNeedsAuth', local: 'local', online: 'online', offline: 'offline' } as const)[
                  workspace().remoteState
                ]
              )}
            </Text>
          )}
        </If>
      </View>
      <Panels ui={ui} />
    </View>
  )
}
