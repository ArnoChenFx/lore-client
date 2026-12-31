import { Overlay, Text, View, cleanup, computed, signal, token, type ViewRef } from 'nsh'
import { Button, Input } from 'nsh/base'

import { Icon, Tool } from './Surface'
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
        height: p.height ?? (p.multi ? 78 : 30),
        borderWidth: p.embedded ? 0 : 1,
        borderRadius: 3,
        color: token('foreground'),
        borderColor: token('lineStrong'),
        backgroundColor: token('input')
      }}
      focusStyle={
        p.embedded
          ? { borderColor: token('focus') }
          : { borderColor: token('focus'), outlineWidth: 1, outlineColor: token('focus'), outlineOffset: 0 }
      }
      hoverStyle={{ borderColor: token('focus') }}
    />
  )
}

export function Check(p: {
  hiddenLabel?: boolean
  id: string
  active: boolean
  label: string
  hint?: string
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
      style={{
        minHeight: 28,
        paddingHorizontal: 2,
        paddingVertical: 2,
        borderRadius: 3,
        opacity: p.disabled ? 0.45 : 1
      }}
      hoverStyle={{ backgroundColor: token('hover') }}
      focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus'), borderColor: token('focus') }}
      activeStyle={{ backgroundColor: token('press') }}
    >
      <View
        class="items-center justify-center"
        style={{
          width: 14,
          height: 14,
          borderRadius: 3,
          borderWidth: 1,
          flexShrink: 0,
          borderColor: token(p.active ? 'focus' : 'lineStrong'),
          backgroundColor: token(p.active ? 'primary' : 'input')
        }}
      >
        <If when={p.active}>
          <Icon name="check" size={10} tone="primary-foreground" />
        </If>
      </View>
      <If when={!p.hiddenLabel}>
        <View class="flex-1" style={{ gap: 1 }}>
          <Text class="text-foreground text-xs">{p.label}</Text>
          <If when={p.hint}>{(hint) => <Text class="text-muted-foreground text-[10px]">{hint()}</Text>}</If>
        </View>
      </If>
    </Button>
  )
}

/**
 * Diff 选项浮层，与 Tauri `DiffOptionsControl` 对齐。
 *
 * 工作区与 Revision 变更共用同一套选项：Unified/Split 布局、展开全文、显示二进制 Diff、
 * 上下文行数（0–100）、忽略行尾空白与忽略行内空白；修改上下文或空白选项后即时重读补丁。
 */
export function DiffControls(p: { ui: UI; workspace?: boolean; showTextLayoutOptions?: boolean }) {
  const { state, controller, t, desk } = p.ui
  const visible = signal(false)
  const anchor = signal<ViewRef | null>(null)
  const opts = computed(() => desk.options())
  const showTextLayout = () => p.showTextLayoutOptions !== false
  const ignoreEol = () => opts().ignoreWhitespaceEol ?? opts().ignoreWhitespace
  const ignoreInline = () => opts().ignoreWhitespaceInline ?? opts().ignoreWhitespace
  const hasNonDefault = computed(
    () =>
      !opts().binaryDiff ||
      opts().contextLines !== 3 ||
      ignoreEol() ||
      ignoreInline() ||
      (showTextLayout() && (state().prefs.split || !!opts().expandFullFile))
  )
  const contextDraft = signal(String(opts().contextLines))
  let contextTimer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => {
    if (contextTimer !== undefined) clearTimeout(contextTimer)
  })

  function closeMenu() {
    if (!visible()) return
    if (contextTimer !== undefined) flushContextLines()
    visible.set(false)
  }

  function openMenu() {
    if (visible()) {
      closeMenu()
      return
    }
    if (contextTimer !== undefined) {
      clearTimeout(contextTimer)
      contextTimer = undefined
    }
    contextDraft.set(String(opts().contextLines))
    visible.set(true)
  }

  function commitContextLines(raw: string) {
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed)) return
    const clamped = Math.max(0, Math.min(100, parsed))
    if (clamped !== opts().contextLines) {
      desk.save({ contextLines: clamped })
    }
  }

  function applyContextLines(raw: string) {
    const digitsOnly = raw.replace(/[^0-9]/g, '')
    contextDraft.set(digitsOnly)
    if (contextTimer !== undefined) clearTimeout(contextTimer)
    if (!digitsOnly) return
    // 输入多位上下文行数时做短防抖，避免每次按键触发磁盘持久化与后端重算 Diff。
    contextTimer = setTimeout(() => {
      contextTimer = undefined
      commitContextLines(digitsOnly)
    }, 240)
  }

  function flushContextLines() {
    if (contextTimer !== undefined) {
      clearTimeout(contextTimer)
      contextTimer = undefined
    }
    commitContextLines(contextDraft())
    contextDraft.set(String(opts().contextLines))
  }

  function toggleWhitespace(kind: 'eol' | 'inline') {
    const nextEol = kind === 'eol' ? !ignoreEol() : ignoreEol()
    const nextInline = kind === 'inline' ? !ignoreInline() : ignoreInline()
    desk.save({
      ignoreWhitespaceEol: nextEol,
      ignoreWhitespaceInline: nextInline,
      ignoreWhitespace: nextEol && nextInline
    })
  }

  return (
    <View onFocusOut={closeMenu}>
      <Tool
        id="diff-options"
        icon="sliders-horizontal"
        outline
        popoverTrigger
        size={13}
        label={t('diffOptions')}
        selected={visible() || hasNonDefault()}
        bind={(node) => {
          anchor.set(node)
        }}
        expanded={visible()}
        onPress={openMenu}
      />
      <If when={visible()}>
        <Overlay
          anchor={anchor()}
          align="end"
          placement="bottom"
          margin={4}
          onPressOutside={closeMenu}
          onCancel={closeMenu}
        >
          <View
            testID="diff-menu"
            role="dialog"
            accessibilityLabel={t('diffOptions')}
            style={{
              width: 276,
              padding: 10,
              gap: 6,
              backgroundColor: token('sheet'),
              borderWidth: 1,
              borderColor: token('lineStrong'),
              borderRadius: 5
            }}
          >
            <View
              class="gap-1.5 pb-1.5 flex-row items-center"
              style={{ borderBottomWidth: 1, borderColor: token('border') }}
            >
              <Icon name="sliders-horizontal" size={12} tone="muted-foreground" />
              <Text class="text-foreground font-semibold text-xs">{t('diffOptions')}</Text>
            </View>
            <If when={showTextLayout()}>
              <Text class="text-muted-foreground font-semibold text-[11px]">{t('diffStyleLayout')}</Text>
              <View class="gap-1">
                <Each
                  of={[
                    {
                      id: 'diff-unified',
                      split: false,
                      label: t('diffStyleUnified'),
                      hint: t('diffStyleUnifiedDescription')
                    },
                    {
                      id: 'diff-split',
                      split: true,
                      label: t('diffStyleSplit'),
                      hint: t('diffStyleSplitDescription')
                    }
                  ]}
                  key={(item) => item.id}
                >
                  {(item) => {
                    const selected = () => state().prefs.split === item().split
                    return (
                      <View
                        testID={item().id}
                        role="radio"
                        focusable
                        accessibilityLabel={item().label}
                        accessibilityState={{ checked: selected() }}
                        onPress={() => controller.configure({ split: item().split })}
                        class="gap-2 px-2 py-1.5 flex-row items-center"
                        style={{
                          borderRadius: 3,
                          borderWidth: 1,
                          borderColor: selected() ? token('focus') : token('border'),
                          backgroundColor: selected() ? token('accent') : token('subtle')
                        }}
                        hoverStyle={{ borderColor: token('focus') }}
                        focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
                      >
                        <Icon
                          name={item().split ? 'columns-3' : 'list'}
                          size={13}
                          tone={selected() ? 'brand' : 'muted-foreground'}
                        />
                        <View class="flex-1" style={{ gap: 1 }}>
                          <Text class="text-foreground text-xs font-medium">{item().label}</Text>
                          <Text class="text-muted-foreground text-[10px]">{item().hint}</Text>
                        </View>
                        <If when={selected()}>
                          <Icon name="check" size={13} tone="brand" />
                        </If>
                      </View>
                    )
                  }}
                </Each>
              </View>

              <View style={{ height: 1, backgroundColor: token('border'), marginVertical: 2 }} />

              <Check
                id="diff-expand-full-file"
                active={!!opts().expandFullFile}
                label={t('expandFullFile')}
                hint={t('expandFullFileHint')}
                set={(next) => desk.save({ expandFullFile: next })}
              />

              <View style={{ height: 1, backgroundColor: token('border'), marginVertical: 2 }} />
            </If>

            <Check
              id="diff-show-binary"
              active={opts().binaryDiff}
              label={t('showBinaryDiff')}
              set={(next) => {
                desk.save({ binaryDiff: next })
              }}
            />

            <View style={{ height: 1, backgroundColor: token('border'), marginVertical: 2 }} />

            <View class="gap-2 flex-row items-center">
              <Text class="text-foreground text-xs flex-1">{t('diffContextLines')}</Text>
              <View style={{ width: 72 }}>
                <FieldInput
                  id="diff-context-lines"
                  label={t('diffContextLines')}
                  value={contextDraft()}
                  set={applyContextLines}
                  blur={flushContextLines}
                  submit={flushContextLines}
                  height={26}
                  maxLength={3}
                />
              </View>
            </View>

            <View style={{ height: 1, backgroundColor: token('border'), marginVertical: 2 }} />

            <Check
              id="whitespace-eol"
              active={ignoreEol()}
              label={t('ignoreEndOfLineWhitespace')}
              set={() => toggleWhitespace('eol')}
            />
            <Check
              id="whitespace"
              active={ignoreInline()}
              label={t('ignoreInlineWhitespace')}
              set={() => toggleWhitespace('inline')}
            />
          </View>
        </Overlay>
      </If>
    </View>
  )
}
