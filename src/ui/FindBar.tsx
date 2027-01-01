import { Text, View, computed, effect, signal, token, type InputRef } from 'nsh'
import { Button, Input } from 'nsh/base'

import { Icon, Tool } from './Surface'
import { Hint, type UI } from './ui'

export const FIND_MATCH_BG = '#f59e0b44'
export const FIND_CURRENT_MATCH_BG = '#f59e0ba0'

/**
 * 可复用的紧凑型预览查找栏，供 Diff 单/双栏、代码、冲突、Markdown 与 CSV 预览共用。
 * `Escape` 由根容器 `ReaderApp` 优先关闭已打开的查找栏，避免同一次按键冒泡后误清提示条。
 */
export function FindBar(p: {
  ui: UI
  id: string
  query: string
  setQuery: (next: string) => void
  /** 当前 0-based 匹配序号；无匹配或编辑器尚未选中匹配时传 -1。 */
  current: number
  total: number
  truncated?: boolean
  caseSensitive: boolean
  setCaseSensitive: (next: boolean) => void
  previous: () => void
  next: () => void
  close: () => void
  /** 每次递增时把焦点移回输入框并全选现有关键字。 */
  focusToken?: number
  /** 双栏模式下的侧边标识（如“旧”/“新”）。 */
  sideLabel?: string
  placeholder?: string
  onFocus?: () => void
  compact?: boolean
}) {
  const inputRef = signal<InputRef | null>(null)
  let lastHandledFocus = -1
  let shiftEnterPending = false

  effect(() => {
    const tokenVal = p.focusToken ?? 0
    const ref = inputRef()
    if (!ref || tokenVal <= 0 || tokenVal === lastHandledFocus) return
    lastHandledFocus = tokenVal
    const raf = requestAnimationFrame(() => {
      ref.focus()
      ref.selectAll()
    })
    return () => cancelAnimationFrame(raf)
  })

  const hasQuery = computed(() => p.query.length > 0)
  const noMatches = computed(() => hasQuery() && p.total === 0)
  const counterText = computed(() => {
    if (!hasQuery()) return ''
    if (p.total === 0) return '0 / 0'
    const currentDisplay = p.current >= 0 ? p.current + 1 : 0
    return `${currentDisplay} / ${p.total}${p.truncated ? '+' : ''}`
  })
  const btnSize = () => (p.compact ? 20 : 22)

  return (
    <View
      testID={p.id + '-bar'}
      class="flex-row items-center"
      style={{
        width: '100%',
        minWidth: 0,
        flexShrink: 0,
        height: p.compact ? 32 : 34,
        paddingHorizontal: p.compact ? 4 : 8,
        gap: p.compact ? 3 : 6,
        overflow: 'hidden',
        backgroundColor: token('panel')
      }}
      onKeyDown={(e) => {
        if (e.isComposing) return
        if (e.key === 'Enter') {
          if (e.modifiers.shift) {
            shiftEnterPending = true
            p.previous()
          } else {
            shiftEnterPending = false
          }
        }
      }}
    >
      <If when={p.sideLabel}>
        {(label) => (
          <View
            style={{
              paddingHorizontal: 4,
              paddingVertical: 1,
              borderRadius: 3,
              backgroundColor: token('secondary'),
              borderWidth: 1,
              borderColor: token('border'),
              flexShrink: 0
            }}
          >
            <Text style={{ fontSize: 10, fontWeight: '600', color: token('soft') }}>{label()}</Text>
          </View>
        )}
      </If>
      <View
        class="flex-1 flex-row items-center"
        style={{
          minWidth: 0,
          height: 23,
          paddingHorizontal: p.compact ? 4 : 6,
          gap: p.compact ? 3 : 5,
          borderWidth: 1,
          borderRadius: 3,
          borderColor: token(noMatches() ? 'destructive' : 'border'),
          backgroundColor: token('input')
        }}
        hoverStyle={{ borderColor: token(noMatches() ? 'destructive' : 'focus') }}
        focusWithinStyle={{ borderColor: token(noMatches() ? 'destructive' : 'focus') }}
      >
        <Icon name="search" tone="muted-foreground" size={11} />
        <Input
          ref={(node) => {
            inputRef.set(node)
          }}
          testID={p.id}
          accessibilityLabel={p.placeholder ?? p.ui.t('findInPreview')}
          placeholder={p.placeholder ?? p.ui.t('findInPreview')}
          value={p.query}
          autoCorrect={false}
          onFocus={() => p.onFocus?.()}
          onChange={(e) => p.setQuery(e.value)}
          onSubmit={() => {
            if (shiftEnterPending) {
              shiftEnterPending = false
              return
            }
            p.next()
          }}
          style={{
            flex: 1,
            minWidth: 0,
            height: 21,
            padding: 0,
            borderWidth: 0,
            fontSize: 12,
            color: token('foreground'),
            placeholderColor: token('muted-foreground'),
            backgroundColor: 'transparent'
          }}
        />
      </View>
      <If when={hasQuery()}>
        <Text
          testID={p.id + '-count'}
          style={{
            fontSize: 10,
            fontFamily: 'monospace',
            flexShrink: 0,
            numberOfLines: 1,
            textAlign: 'right',
            color: token(noMatches() ? 'destructive' : 'muted-foreground')
          }}
        >
          {counterText()}
        </Text>
      </If>
      <Button
        testID={p.id + '-case'}
        accessibilityLabel={p.ui.t('findMatchCase')}
        accessibilityState={{ selected: p.caseSensitive }}
        selected={p.caseSensitive}
        tooltip={<Hint text={p.ui.t('findMatchCase')} />}
        onPress={() => p.setCaseSensitive(!p.caseSensitive)}
        class="items-center justify-center"
        style={{
          width: btnSize(),
          height: btnSize(),
          borderRadius: 3,
          borderWidth: 1,
          flexShrink: 0,
          borderColor: token(p.caseSensitive ? 'brandBorder' : 'border'),
          backgroundColor: token(p.caseSensitive ? 'brandSurface' : 'secondary')
        }}
        hoverStyle={{ backgroundColor: token(p.caseSensitive ? 'brandSurface' : 'hover') }}
        focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
      >
        <Text
          style={{
            fontSize: 10,
            fontWeight: '600',
            color: token(p.caseSensitive ? 'brand' : 'muted-foreground')
          }}
        >
          Aa
        </Text>
      </Button>
      <Tool
        id={p.id + '-prev'}
        icon="chevron-up"
        size={p.compact ? 12 : 13}
        width={btnSize()}
        height={btnSize()}
        disabled={p.total === 0}
        label={p.ui.t('findPreviousMatch')}
        onPress={() => p.previous()}
      />
      <Tool
        id={p.id + '-next'}
        icon="chevron-down"
        size={p.compact ? 12 : 13}
        width={btnSize()}
        height={btnSize()}
        disabled={p.total === 0}
        label={p.ui.t('findNextMatch')}
        onPress={() => p.next()}
      />
      <Tool
        id={p.id + '-close'}
        icon="x"
        size={p.compact ? 12 : 13}
        width={btnSize()}
        height={btnSize()}
        label={p.ui.t('findClose')}
        onPress={() => p.close()}
      />
    </View>
  )
}
