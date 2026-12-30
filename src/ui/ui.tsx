import { Text, View, token, type ListRef, type ViewRef } from 'nsh'
import { Button, Tooltip } from 'nsh/base'

import type { ColorSchemeStore } from '../app/colorSchemes'
import type { Desk, Word, Field } from '../app/desk'
import type { ReaderController, ReaderState } from '../features/native-reader'
import type { AppUpdateInfo, UpdaterState } from '../features/native-reader/updater'
import type { AppLocale } from '../i18n/locales/zh-CN'
import type { Command, Gateway } from '../services/lore/nativeGateway'
import { Icon, type Glyph } from './Glyph'

export type Label = { [K in keyof AppLocale]: AppLocale[K] extends string ? K : never }[keyof AppLocale]
export interface UI {
  desk: Desk
  gateway: Gateway
  colorSchemes: ColorSchemeStore
  updater: {
    state: () => UpdaterState
    nshVersion: () => string
    check: (options?: { quiet?: boolean; openDialogOnAvailable?: boolean }) => Promise<AppUpdateInfo | null>
    downloadAndInstall: (mode: 'restart' | 'quit') => Promise<boolean>
    cancelDownload: () => void
  }
  word: (key: Word) => string
  field: (key: Field) => string
  command: (key: Command) => string
  state: () => ReaderState
  controller: ReaderController
  t: (key: Label) => string
  /** 支持插值与复数的多语言查找（用于动态计数与状态句）。 */
  fmt: (key: string, params?: Record<string, unknown>) => string
  justNow: () => string
  publishHint: (branch: string) => string
  storageText: (key: 'sharedStoreSummary' | 'sharedStoreUsage', count: number, size: string) => string
  count: (
    name: 'nativeFileCount' | 'nativeRows' | 'minutesAgo' | 'hoursAgo' | 'daysAgo' | 'visiblePointerCount',
    count: number
  ) => string
  language: () => string
  errorText: () => string
}

/** NSH 控件由其原生宿主处理焦点、键盘和辅助功能。使用同一套可随系统主题变化的令牌。 */
export function Action(p: {
  id: string
  label: string
  hint?: string
  onPress: () => void
  active?: boolean
  compact?: boolean
  primary?: boolean
  danger?: boolean
  glyph?: Glyph
  disabled?: boolean
  bind?: (ref: ViewRef) => void
  focus?: () => void
}) {
  return (
    <Button
      testID={p.id}
      ref={(node) => p.bind?.(node)}
      onFocusIn={() => p.focus?.()}
      accessibilityLabel={p.hint ?? p.label}
      tooltip={<Hint text={p.hint ?? p.label} />}
      onPress={p.onPress}
      disabled={p.disabled ?? false}
      selected={p.active ?? false}
      style={{
        flexDirection: 'row',
        gap: p.glyph ? 6 : 0,
        paddingHorizontal: p.compact ? 8 : 10,
        height: p.compact ? 24 : 30,
        borderWidth: 1,
        borderRadius: 3,
        alignItems: 'center',
        justifyContent: 'center',
        borderColor: token(p.danger ? 'destructive' : p.primary ? 'primary' : 'lineStrong'),
        backgroundColor: token(p.danger ? 'red' : p.primary ? 'primary' : p.active ? 'accent' : 'secondary'),
        opacity: p.disabled ? 0.55 : 1
      }}
      focusVisibleStyle={{ borderColor: token('focus'), outlineWidth: 1, outlineColor: token('focus') }}
      hoverStyle={{
        borderColor: token(p.danger ? 'destructive' : 'focus'),
        backgroundColor: token(p.danger ? 'red' : p.primary ? 'primaryHover' : 'hover')
      }}
      activeStyle={{
        borderColor: token(p.danger ? 'destructive' : 'focus'),
        backgroundColor: token(p.danger ? 'red' : p.primary ? 'primaryHover' : 'press')
      }}
    >
      <If when={p.glyph}>
        {(glyph) => (
          <Icon name={glyph()} size={13} tone={p.danger ? 'destructive' : p.primary ? 'primary-foreground' : 'soft'} />
        )}
      </If>
      <Text
        style={{
          fontSize: 12,
          fontWeight: p.primary ? '600' : '500',
          numberOfLines: 1,
          textOverflow: 'ellipsis',
          maxWidth: p.id === 'recent' ? 490 : p.id === 'current-branch' || p.id === 'switch-repository' ? 180 : 270,
          color: token(p.danger ? 'destructive' : p.primary ? 'primary-foreground' : 'foreground')
        }}
      >
        {p.label}
      </Text>
    </Button>
  )
}

export function Note(p: { text: string }) {
  return (
    <Text class="text-muted-foreground" style={{ fontSize: 13, padding: 16 }}>
      {p.text}
    </Text>
  )
}

/** 错误码始终来自适配层或宿主，不能把任意原生日志和用户目录暴露到提示中。 */
export function reason(code: string): Label {
  switch (code) {
    case 'reader_unmanaged':
      return 'nativeNotRepository'
    case 'directory_missing':
    case 'directory_unavailable':
    case 'repository_directory_missing':
    case 'repository_path_unavailable':
    case 'operation_workspace_not_canonical':
      return 'nativeBadDirectory'
    case 'reader_invalid_repository':
    case 'repository_config_parse_failed':
    case 'repository_metadata_missing':
    case 'repository_id_missing':
      return 'nativeInvalidRepository'
    case 'reader_permission_denied':
      return 'nativeDenied'
    case 'reader_offline':
      return 'nativeOffline'
    case 'auth_required':
      return 'nativeNeedsAuth'
    case 'reader_unsupported':
    case 'reader_incompatible':
      return 'nativeIncompatible'
    case 'reader_unavailable':
    case 'lore_task_join_failed':
    case 'tag_metadata_read_timeout':
      return 'nativeBackendUnavailable'
    case 'tag_name_exists':
      return 'tagNameAlreadyExists'
    case 'reader_missing_object':
    case 'revision_file_missing':
      return 'nativeMissingObject'
    case 'reader_preferences_invalid':
    case 'reader_preferences_unavailable':
      return 'nativePreferencesError'
    case 'reader_too_large':
      return 'nativeLarge'
    case 'storage_payload_invalid':
      return 'storagePayloadInvalid'
    default:
      return 'nativeReadFailed'
  }
}

/** NSH 的 tooltip 是原生元素；直接传字符串在桌面上不会生成浮层。 */
export function Hint(p: { text: string }) {
  return (
    <Tooltip class="bg-card border-border rounded-md px-3 py-2 border" style={{ maxWidth: 490 }}>
      <Text class="text-foreground text-xs">{p.text}</Text>
    </Tooltip>
  )
}

/** 菜单和竖向工具标签的方向键必须移动原生焦点，不能只改变高亮。
 * 不调用 onPress，防止仅用键盘浏览时触发检出或写入操作。
 */
export function focusGroup(size: () => number, disabled: (index: number) => boolean = () => false) {
  const controls = new Map<number, ViewRef>()
  let current = -1
  function move(key: string) {
    const count = size()
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key) || !count) return
    const step = key === 'ArrowUp' || key === 'End' ? -1 : 1
    let i = key === 'Home' ? -1 : key === 'End' ? 0 : current < 0 && step < 0 ? 0 : current
    for (let scanned = 0; scanned < count; scanned++) {
      i = (i + step + count) % count
      if (disabled(i)) continue
      current = i
      controls.get(i)?.focus()
      return i
    }
  }
  return {
    bind: (index: number, node: ViewRef) => {
      controls.set(index, node)
    },
    focus: (index: number) => {
      current = index
    },
    move
  }
}

/** 只有目标行确实离开可视区域时才移动列表。点击已经可见的行不会再把滚动条
 * 强制定位到中间，键盘导航和跨面板定位仍然可以把目标行带回视口。 */
export async function scrollListItemIntoView(
  list: ListRef | null,
  row: ViewRef | null | undefined,
  index: number,
  viewPosition = 0.5
) {
  if (!list) return
  const [viewport, item] = await Promise.all([list.measure(), row?.measure() ?? Promise.resolve(null)])
  if (viewport && item) {
    const viewportTop = viewport.pagePosition.y
    const viewportBottom = viewportTop + viewport.bounds.size.height
    const itemTop = item.pagePosition.y
    const itemBottom = itemTop + item.bounds.size.height
    if (itemTop >= viewportTop && itemBottom <= viewportBottom) return
  }
  list.scrollToIndex({ index, viewPosition, animated: false })
}
