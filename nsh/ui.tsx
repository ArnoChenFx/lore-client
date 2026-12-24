import { Text, View, token, type ViewRef } from 'nsh'
import { Button, Tooltip, type TreeEntry } from 'nsh/base'

import type { ReaderController, ReaderState } from '../src/features/native-reader'
import type { AppLocale } from '../src/i18n/locales/zh-CN'
import type { Command, Gateway } from '../src/services/lore/nativeGateway'
import type { Desk, Word, Field } from './desk'

export type Label = { [K in keyof AppLocale]: AppLocale[K] extends string ? K : never }[keyof AppLocale]
export interface UI {
  desk: Desk
  gateway: Gateway
  word: (key: Word) => string
  field: (key: Field) => string
  command: (key: Command) => string
  state: () => ReaderState
  controller: ReaderController
  t: (key: Label) => string
  count: (name: 'nativeFileCount' | 'nativeRows', count: number) => string
  language: () => string
}

/** NSH 控件由其原生宿主处理焦点、键盘和辅助功能。使用同一套可随系统主题变化的令牌。 */
export function Action(p: {
  id: string
  label: string
  hint?: string
  onPress: () => void
  active?: boolean
  primary?: boolean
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
        paddingHorizontal: 10,
        height: 29,
        borderWidth: 1,
        borderRadius: 5,
        alignItems: 'center',
        justifyContent: 'center',
        borderColor: token(p.primary ? 'primary' : 'border'),
        backgroundColor: token(p.primary ? 'primary' : p.active ? 'accent' : 'secondary'),
        opacity: p.disabled ? 0.55 : 1
      }}
      focusVisibleStyle={{ borderColor: token('focus') }}
      hoverStyle={{ borderColor: token('focus') }}
    >
      <Text
        style={{
          fontSize: 12,
          fontWeight: '500',
          numberOfLines: 1,
          textOverflow: 'ellipsis',
          maxWidth: p.id === 'recent' ? 490 : p.id === 'current-branch' || p.id === 'switch-repository' ? 180 : 270,
          color: token(p.primary ? 'primary-foreground' : 'foreground')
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
      return 'nativeBackendUnavailable'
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

/** Tree 的默认行没有缩进。显式保留展开图标轨道，让分组、嵌套目录和叶子按深度对齐。 */
export function TreeRow(p: { entry: TreeEntry; expanded: boolean; selected: boolean; reference?: boolean }) {
  const group = () => p.reference && p.entry.depth === 0
  return (
    <View
      class="gap-1 flex-row items-center"
      style={{
        height: 29,
        paddingRight: 8,
        paddingLeft: 8 + p.entry.depth * 13,
        backgroundColor: token(p.selected ? 'accent' : p.reference ? 'card' : 'background')
      }}
      hoverStyle={{ backgroundColor: token('hover') }}
    >
      <Text style={{ width: 12, fontSize: 12, color: token('muted-foreground') }}>
        {p.entry.folder ? (p.expanded ? '▾' : '▸') : ''}
      </Text>
      <Text
        style={{
          fontSize: 12,
          fontWeight: group() ? '600' : '400',
          flex: 1,
          numberOfLines: 1,
          textOverflow: 'ellipsis',
          color: token(p.entry.disabled ? 'muted-foreground' : 'foreground')
        }}
      >
        {p.entry.label}
      </Text>
    </View>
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
