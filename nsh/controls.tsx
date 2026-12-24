import { Text, View, token } from 'nsh'
import { signal, type ViewRef } from 'nsh'
import { Input, Button } from 'nsh/base'

import { Tool, Menu } from './Surface'
import { type UI } from './ui'

export function FieldInput(p: {
  id: string
  label: string
  value: string
  set: (v: string) => void
  secure?: boolean
  multi?: boolean
  height?: number
  placeholder?: string
  embedded?: boolean
  readOnly?: boolean
  submit?: () => void
  blur?: () => void
  disabled?: boolean
  maxLength?: number
  mono?: boolean
}) {
  return (
    <Input
      testID={p.id}
      accessibilityLabel={p.label}
      value={p.value}
      onChange={(e) => p.set(e.value)}
      onSubmit={() => p.submit?.()}
      onBlur={() => p.blur?.()}
      maxLength={p.maxLength}
      disabled={p.disabled}
      placeholder={p.placeholder ?? p.label}
      masked={p.secure ?? false}
      readonly={p.readOnly ?? false}
      multiline={p.multi ?? false}
      autoCorrect={false}
      style={{
        // flex 行里的输入框必须允许收缩，否则长路径会把同一行的按钮推出可视区域。
        minWidth: 0,
        flexShrink: 1,
        fontSize: p.mono ? 11 : 12,
        fontFamily: p.mono ? 'monospace' : undefined,
        opacity: p.disabled ? 0.6 : 1,
        paddingHorizontal: 9,
        paddingVertical: 5,
        height: p.height ?? (p.multi ? 78 : 32),
        borderWidth: p.embedded ? 0 : 1,
        borderRadius: 3,
        color: token('foreground'),
        borderColor: token('border'),
        backgroundColor: token('input')
      }}
      focusStyle={{ borderColor: token('focus') }}
      hoverStyle={{ borderColor: token('focus') }}
    />
  )
}

export function Check(p: {
  hiddenLabel?: boolean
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
      hoverStyle={{ backgroundColor: token('hover') }}
      focusVisibleStyle={{ backgroundColor: token('chosen') }}
      activeStyle={{ backgroundColor: token('press') }}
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
      <If when={!p.hiddenLabel}>
        <Text class="text-foreground text-xs">{p.label}</Text>
      </If>
    </Button>
  )
}

export function DiffControls(p: { ui: UI; workspace?: boolean }) {
  const { state, controller, t, desk } = p.ui
  const visible = signal(false)
  const anchor = signal<ViewRef | null>(null)
  return (
    <View>
      <Tool
        id="diff-options"
        icon="sliders-horizontal"
        outline
        size={13}
        label={t('diffOptions')}
        bind={(node) => {
          anchor.set(node)
        }}
        expanded={visible()}
        onPress={() => visible.set(!visible())}
      />
      <If when={visible()}>
        <Menu
          id="diff-menu"
          anchor={anchor()!}
          close={() => visible.set(false)}
          items={[
            {
              id: 'diff-unified',
              label: t('diffStyleUnified'),
              checked: !state().prefs.split,
              run: () => controller.configure({ split: false })
            },
            {
              id: 'diff-split',
              label: t('diffStyleSplit'),
              checked: state().prefs.split,
              run: () => controller.configure({ split: true })
            },
            ...(p.workspace
              ? [
                  {
                    id: 'whitespace',
                    label: p.ui.field('ignoreWhitespaceInline'),
                    checked: desk.options().ignoreWhitespace,
                    run: () => desk.save({ ignoreWhitespace: !desk.options().ignoreWhitespace })
                  }
                ]
              : [])
          ]}
        />
      </If>
    </View>
  )
}
