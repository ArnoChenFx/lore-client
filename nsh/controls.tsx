import { Text, View, token } from 'nsh'
import { Input, Button } from 'nsh/base'

import { Action, type UI } from './ui'

export function FieldInput(p: {
  id: string
  label: string
  value: string
  set: (v: string) => void
  secure?: boolean
  multi?: boolean
  height?: number
  placeholder?: string
  readOnly?: boolean
  submit?: () => void
}) {
  return (
    <Input
      testID={p.id}
      accessibilityLabel={p.label}
      value={p.value}
      onChange={(e) => p.set(e.value)}
      onSubmit={() => p.submit?.()}
      placeholder={p.placeholder ?? p.label}
      masked={p.secure ?? false}
      readonly={p.readOnly ?? false}
      multiline={p.multi ?? false}
      autoCorrect={false}
      style={{
        fontSize: 13,
        paddingHorizontal: 9,
        paddingVertical: 5,
        height: p.height ?? (p.multi ? 78 : 32),
        borderWidth: 1,
        borderRadius: 5,
        color: token('foreground'),
        borderColor: token('border'),
        backgroundColor: token('card')
      }}
      focusStyle={{ borderColor: token('focus') }}
      hoverStyle={{ borderColor: token('focus') }}
    />
  )
}

export function Check(p: {
  id: string
  active: boolean
  label: string
  set: (v: boolean) => void
  disabled?: boolean
}) {
  return (
    <Button
      testID={p.id}
      role="checkbox"
      accessibilityLabel={p.label}
      accessibilityState={{ checked: p.active }}
      onPress={() => p.set(!p.active)}
      disabled={!!p.disabled}
      class="gap-2 flex-row items-center"
      style={{ height: 29, opacity: p.disabled ? 0.55 : 1 }}
    >
      <View
        class="items-center justify-center"
        style={{
          width: 14,
          height: 14,
          borderRadius: 3,
          borderWidth: 1,
          borderColor: token(p.active ? 'focus' : 'muted-foreground'),
          backgroundColor: token(p.active ? 'primary' : 'card')
        }}
      >
        <Text style={{ fontSize: 11, color: token('primary-foreground') }}>{p.active ? '✓' : ''}</Text>
      </View>
      <Text class="text-foreground text-xs">{p.label}</Text>
    </Button>
  )
}

export function DiffControls(p: { ui: UI }) {
  const { state, controller, t, desk } = p.ui
  return (
    <View class="gap-1 flex-row items-center">
      <Action
        id="whitespace"
        label="≈"
        hint={p.ui.field('ignoreWhitespaceInline')}
        active={desk.options().ignoreWhitespace}
        onPress={() => desk.save({ ignoreWhitespace: !desk.options().ignoreWhitespace })}
      />
      <Action
        id="diff-layout"
        label={t(state().prefs.split ? 'diffStyleUnified' : 'diffStyleSplit')}
        onPress={() => controller.configure({ split: !state().prefs.split })}
      />
    </View>
  )
}
