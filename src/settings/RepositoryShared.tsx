import { View, Text, signal, token, cleanup } from 'nsh'

import { failure } from '../app/desk'
import { ResultRows } from '../app/Forms'
import type { NativeCalls } from '../services/lore/nativeCalls'
import type { Command, NativeResult } from '../services/lore/nativeGateway'
import { requiresConfirmation } from '../services/lore/nativeGateway'
import { Icon, type Glyph } from '../ui/Glyph'
import { reason, type UI } from '../ui/ui'
import { Caption } from './Shared'

export function SectionTitle(p: {
  icon: Glyph
  title: string
  description: string
  boxed?: boolean
  trailing?: () => ReturnType<typeof View>
}) {
  return (
    <View
      class="gap-3 flex-row items-center"
      style={{
        padding: p.boxed ? 10 : 0,
        paddingBottom: 11,
        borderWidth: p.boxed ? 1 : 0,
        borderBottomWidth: 1,
        borderColor: token('border'),
        borderRadius: p.boxed ? 4 : 0,
        backgroundColor: p.boxed ? token('background') : 'transparent'
      }}
    >
      <View
        class="items-center justify-center"
        style={{
          height: 30,
          width: 30,
          borderWidth: p.boxed ? 0 : 1,
          borderColor: token('border'),
          borderRadius: 4,
          backgroundColor: token('background')
        }}
      >
        <Icon name={p.icon} size={16} />
      </View>
      <View class="flex-1" style={{ minWidth: 0 }}>
        <Caption text={p.title} strong />
        <Caption text={p.description} muted />
      </View>
      <If when={p.trailing}>{(fn) => fn()()}</If>
    </View>
  )
}
export function Box(p: {
  title?: string
  icon?: Glyph
  children: ReturnType<typeof View> | ReturnType<typeof View>[]
  grow?: boolean
}) {
  return (
    <View
      style={{
        flex: p.grow ? 1 : undefined,
        minWidth: 0,
        gap: 12,
        borderColor: token('border'),
        backgroundColor: token('background'),
        borderRadius: 6,
        borderWidth: 1,
        paddingHorizontal: 16,
        paddingVertical: 14
      }}
    >
      <If when={p.title}>
        <View class="gap-2 flex-row items-center">
          <If when={p.icon}>{(icon) => <Icon name={icon()} size={14} />}</If>
          <View class="flex-1">
            <Caption text={p.title ?? ''} strong />
          </View>
        </View>
      </If>
      {p.children}
    </View>
  )
}
export function Empty(p: { icon: Glyph; title: string; hint: string }) {
  return (
    <View class="gap-1 items-center" style={{ paddingVertical: 86 }}>
      <Icon size={22} name={p.icon} tone="muted-foreground" />
      <Caption text={p.title} strong />
      <Caption text={p.hint} muted />
    </View>
  )
}
export function Problem(p: { ui: UI; code?: string }) {
  return (
    <View
      class="gap-2 p-2 flex-row items-center"
      style={{ backgroundColor: token('red'), borderWidth: 1, borderColor: token('destructive'), borderRadius: 4 }}
    >
      <Icon name="triangle-alert" tone="destructive" />
      <Text style={{ fontSize: 11, color: token('destructive'), flex: 1 }}>
        {p.code
          ? p.ui.fmt('status.nativeFailure', { reason: p.ui.t(reason(p.code)), code: p.code })
          : p.ui.word('unavailable')}
      </Text>
    </View>
  )
}

/** 仅读取动作使用就地结果区。写入统一走既有确认、仓库队列和重读路径。
 * 切换面板后旧请求不能污染新的查询结果，提交前按完整参数重新计算执行策略。 */
export function repositoryQuery(ui: UI) {
  const response = signal<{ command: Command; result: NativeResult } | null>(null)
  const error = signal('')
  const loading = signal(false)
  let ticket = 0
  cleanup(() => {
    ++ticket
  })
  async function read<K extends Command>(command: K, args: NativeCalls[K]) {
    if (requiresConfirmation({ command, args })) return
    const current = ++ticket
    loading.set(true)
    error.set('')
    response.set(null)
    try {
      const result = await ui.gateway.call(command, args)
      if (current !== ticket) return
      response.set({ command, result })
      return result
    } catch (e) {
      if (current === ticket) error.set(failure(e))
    } finally {
      if (current === ticket) loading.set(false)
    }
  }
  function clear() {
    ++ticket
    loading.set(false)
    response.set(null)
    error.set('')
  }
  return { read, clear, response, error, loading }
}
export function Output(p: { ui: UI; query: ReturnType<typeof repositoryQuery> }) {
  return (
    <View>
      <If when={p.query.error()}>
        <Problem ui={p.ui} code={p.query.error()} />
      </If>
      <If when={p.query.loading()}>
        <Caption text={p.ui.t('loading')} muted />
      </If>
      <If when={p.query.response()}>
        {(response) => (
          <Box>
            <ResultRows ui={p.ui} command={response().command} result={response().result} />
          </Box>
        )}
      </If>
    </View>
  )
}
