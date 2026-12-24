import i18next from 'i18next'
import { Image, Text, View, cleanup, computed, locale, setColorScheme, signal, token, colorScheme } from 'nsh'
import { Input, ResizablePanel, ResizablePanelGroup } from 'nsh/base'
import { FileDialog } from 'nsh/desktop'

import { createReader, initialReaderState } from '../src/features/native-reader'
import en from '../src/i18n/locales/en-US'
import zh from '../src/i18n/locales/zh-CN'
import type { ReaderApi } from '../src/services/lore/nativeReader'
import type icon from './assets/lore.png'
import { History } from './History'
import { Inspector } from './Inspector'
import { References } from './References'
import { Action, Note, reason, type UI, type Label } from './ui'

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

export function ReaderApp(props: { api: ReaderApi; icon: typeof icon }) {
  const state = signal(initialReaderState)
  const controller = createReader(props.api, (next) => state.set(next))
  const tr = translations()
  const language = computed(
    () => state().prefs.language ?? (locale()?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US')
  )
  const t = (key: Label) => tr.t(key, { lng: language() })
  const ui: UI = {
    state,
    controller,
    t,
    language,
    count: (name, count) => tr.t('status.' + name, { lng: language(), count })
  }
  const path = signal('')
  const pickerFailed = signal(false)
  const switching = signal(false)
  const root = computed(() => state().workspace?.root ?? '')
  const name = computed(() => root().split(/[\\/]/).filter(Boolean).at(-1) ?? root())
  const showWelcome = () => !state().workspace || switching()
  const open = async (directory: string) => {
    if (!directory || state().busy === 'opening') return
    pickerFailed.set(false)
    const previous = state().workspace
    await controller.open(directory)
    // 仓库切换完成后，即使第一份补丁不可读，也要展示已打开的新仓库及其错误。
    // 真正的打开失败保留原有快照，允许继续输入目录或取消切换。
    if (state().workspace && state().workspace !== previous) {
      switching.set(false)
      path.set('')
    }
  }
  async function choose() {
    let selected: string | null
    try {
      selected = await FileDialog.openFolder({ title: t('nativeFolder') })
    } catch {
      pickerFailed.set(true)
      return
    }
    if (selected) await open(selected)
  }
  // setColorScheme 自身会写入 NSH 的响应式外观状态，只在读取偏好后和用户
  // 主动切换时调用，避免每次选区或进度更新都重新触发主题计算。
  let mounted = true
  cleanup(() => {
    mounted = false
    controller.dispose()
  })
  void controller.start().then(() => {
    if (mounted) setColorScheme(state().prefs.theme)
  })
  const error = () => state().error ?? state().prefsError
  const errorText = () =>
    pickerFailed()
      ? t('nativeChooseFailed')
      : tr.t('status.nativeFailure', { lng: language(), reason: t(reason(error() ?? '')), code: error() ?? '' })
  const busy = () => state().busy
  return (
    <View class="bg-background flex-1">
      <View class="bg-card border-border px-3 gap-2 flex-row items-center border-b" style={{ height: 51 }}>
        <Image src={props.icon} style={{ width: 24, height: 24 }} />
        <Text class="text-foreground font-semibold" style={{ fontSize: 14 }}>
          Lore Native
        </Text>
        <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
          {t('nativeReadOnly')}
        </Text>
        <If when={!showWelcome()}>
          <Action
            id="switch-repository"
            label={name()}
            hint={root()}
            onPress={() => {
              controller.dismiss()
              switching.set(true)
            }}
          />
          <If when={!state().prefs.sidebar}>
            <Action
              id="current-branch"
              label={state().workspace?.branch || t('noAttachedBranch')}
              hint={t('nativeNavigate')}
              onPress={() => controller.configure({ sidebar: true })}
            />
          </If>
          <Action
            id="sidebar"
            label={state().prefs.sidebar ? t('hideBranchSidebar') : t('showBranchSidebar')}
            onPress={() => controller.configure({ sidebar: !state().prefs.sidebar })}
          />
          <Action id="refresh" label={t('refresh')} disabled={!!busy()} onPress={() => void controller.open(root())} />
        </If>
        <View class="flex-1" />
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
      <If when={error() || pickerFailed()}>
        <View class="px-4 py-2 border-border gap-2 flex-row items-center border-b">
          <Text style={{ flex: 1, fontSize: 13, color: token('destructive') }}>{errorText()}</Text>
          <Action
            id="dismiss"
            label={t('close')}
            onPress={() => {
              controller.dismiss()
              pickerFailed.set(false)
            }}
          />
        </View>
      </If>
      <If
        when={showWelcome()}
        else={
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
        }
      >
        <View class="flex-1 items-center justify-center">
          <View style={{ width: 536, gap: 14 }}>
            <Image src={props.icon} style={{ width: 52, height: 52 }} />
            <Text class="font-semibold text-foreground" style={{ fontSize: 23 }}>
              {t('nativeBrowseTitle')}
            </Text>
            <Text class="text-muted-foreground" style={{ fontSize: 14, lineHeight: 21 }}>
              {t('nativeBrowseDescription')}
            </Text>
            <Input
              testID="repo-path"
              accessibilityLabel={t('nativeFolderPrompt')}
              value={path()}
              placeholder={t('nativeFolderPrompt')}
              style={{
                height: 38,
                fontSize: 14,
                borderWidth: 1,
                borderColor: token('border'),
                paddingHorizontal: 10,
                borderRadius: 5,
                color: token('foreground'),
                backgroundColor: token('card')
              }}
              focusStyle={{ borderColor: token('focus') }}
              onChange={(e) => path.set(e.value)}
              onSubmit={(e) => void open(e.text)}
            />
            <View class="gap-2 flex-row items-center">
              <Action
                id="choose-folder"
                label={t('nativeFolder')}
                onPress={() => void choose()}
                disabled={!state().ready || !!busy()}
              />
              <Action
                id="open"
                primary
                label={t('nativeOpen')}
                onPress={() => void open(path())}
                disabled={!state().ready || !path() || !!busy()}
              />
              <If when={switching()}>
                <Action
                  id="cancel-switch"
                  label={t('cancel')}
                  onPress={() => {
                    controller.dismiss()
                    switching.set(false)
                    pickerFailed.set(false)
                  }}
                  disabled={!!busy()}
                />
              </If>
            </View>
            <If when={state().prefs.lastRoot}>
              <Text class="text-muted-foreground text-xs">{t('nativeRecent')}</Text>
              <View class="flex-row">
                <Action
                  id="recent"
                  label={state().prefs.lastRoot ?? ''}
                  onPress={() => void open(state().prefs.lastRoot ?? '')}
                  disabled={!!busy()}
                />
              </View>
            </If>
            <If when={!state().ready}>
              <Note text={t('loading')} />
            </If>
          </View>
        </View>
      </If>
      <View class="border-border px-3 gap-3 bg-card flex-row items-center border-t" style={{ height: 28 }}>
        <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1, textOverflow: 'ellipsis', flex: 1 }}>
          {root()}
        </Text>
        <If when={busy()}>{(phase) => <Text class="text-foreground text-xs">{t(busyKeys[phase()])}</Text>}</If>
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
    </View>
  )
}
