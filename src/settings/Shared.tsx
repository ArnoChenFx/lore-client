import { View, Text, token } from 'nsh'
import { Select, type SelectItem } from 'nsh/base'

import { Icon, type Glyph } from '../ui/Glyph'
import { Hint } from '../ui/ui'

/** 标题和说明保留独立基线。窄列中的说明允许折行，避免挤压输入框或行尾按钮。 */
export function Caption(p: { text: string; strong?: boolean; mono?: boolean; lines?: number; muted?: boolean }) {
  return (
    <Text
      style={{
        fontSize: p.strong ? 12 : 11,
        fontWeight: p.strong ? '600' : '400',
        fontFamily: p.mono ? 'monospace' : undefined,
        color: token(p.strong ? 'foreground' : p.muted ? 'muted-foreground' : 'soft'),
        lineHeight: p.strong ? 17 : 16,
        numberOfLines: p.lines,
        textOverflow: 'ellipsis'
      }}
    >
      {p.text}
    </Text>
  )
}
export function Legend(p: { label: string }) {
  return (
    <View class="gap-2 flex-row items-center" style={{ height: 18 }}>
      <Caption text={p.label} strong />
      <View class="flex-1" style={{ height: 1, backgroundColor: token('border') }} />
    </View>
  )
}
export function Banner(p: { icon: Glyph; title: string; detail: string; danger?: boolean }) {
  return (
    <View
      class="gap-3 flex-row items-center"
      style={{
        minHeight: 56,
        padding: 10,
        borderWidth: 1,
        borderRadius: 4,
        borderColor: token(p.danger ? 'destructive' : 'border'),
        backgroundColor: token(p.danger ? 'red' : 'background')
      }}
    >
      <Icon name={p.icon} tone={p.danger ? 'destructive' : 'soft'} size={16} />
      <View class="flex-1">
        <Caption text={p.title} strong />
        <Caption text={p.detail} muted />
      </View>
    </View>
  )
}
export function Choice(p: {
  id: string
  label: string
  value: string | null
  options: SelectItem[]
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const title = () => p.options.find((item) => item.value === p.value)?.title || p.label
  return (
    <Select
      testID={p.id}
      accessibilityLabel={p.label}
      value={p.value}
      items={p.options}
      disabled={!!p.disabled}
      style={{
        // 与 FieldInput 和 Action 统一 30px 高度，避免同行出现上下错位。
        minWidth: 0,
        flexShrink: 1,
        height: 30,
        borderWidth: 1,
        borderRadius: 3,
        borderColor: token('lineStrong'),
        backgroundColor: token('input'),
        opacity: p.disabled ? 0.55 : 1
      }}
      focusVisibleStyle={{ borderColor: token('focus'), outlineWidth: 1, outlineColor: token('focus') }}
      hoverStyle={{ borderColor: token('focus') }}
      popupStyle={{
        borderWidth: 1,
        borderRadius: 4,
        borderColor: token('lineStrong'),
        backgroundColor: token('sheet')
      }}
      itemClass="hover:bg-accent focus:bg-chosen"
      itemStyle={{ fontSize: 12, color: token('foreground'), padding: 7 }}
      trigger={
        <View class="px-2 gap-1 flex-row items-center" style={{ height: 28 }} tooltip={<Hint text={title()} />}>
          <Text class="text-foreground text-xs flex-1" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>
            {title()}
          </Text>
          <Icon name="chevron-down" size={12} />
        </View>
      }
      onChange={(e) => {
        if (e.value !== null) p.onChange(e.value)
      }}
    />
  )
}
