import { AudioPlayer, cleanup, Canvas, Image, Scroll, Text, View, computed, effect, signal, token } from 'nsh'
import { DiffView } from 'nsh/base'

import type { AssetData } from '../src/services/lore/nativeGateway'
import { formatBytes, parseCsvPreview } from '../src/shared/portable'
import { failure } from './desk'
import { Action, Note, type UI } from './ui'

/** 所有可变配置在读取时取值，切换工作区、页码或刷新后不显示先前文件的内容。 */
export function useRead<K, T>(source: () => K | null, load: (input: K, active: () => boolean) => Promise<T>) {
  const active = computed(source)
  const result = signal<{ input: K; value?: T; error?: string } | null>(null)
  effect(() => {
    const input = active()
    if (input === null) return
    let disposed = false
    void Promise.resolve()
      .then(() => load(input, () => !disposed))
      .then(
        (value) => {
          if (!disposed) result.set({ input, value })
        },
        (error) => {
          if (!disposed) result.set({ input, error: failure(error) })
        }
      )
    return () => {
      disposed = true
    }
  })
  const state = () => (result()?.input === active() ? result() : null)
  return { value: () => state()?.value, loading: () => active() !== null && !state(), error: () => state()?.error }
}

function ModelPreview(p: { ui: UI; model: string; truncated?: boolean }) {
  const wire = signal(false)
  // 交互过程中最多保留一帧在途和一组最新相机参数。后端绘制期间继续显示上一帧。
  const id = p.model
  const side = signal(0)
  const frame = signal('')
  const unavailable = signal(false)
  // 原生 Canvas 在收到新的 data URL 后会异步加载图片。先预取再替换当前帧，
  // 保留上一帧直到新帧可绘制，避免相机拖动时出现空白闪烁。
  let frameTicket = 0
  let mounted = true
  const model = p.ui.gateway.openModel(id, (image) => {
    const ticket = ++frameTicket
    if (image === null) {
      unavailable.set(true)
      return
    }
    void Image.prefetch(image)
      .then(() => {
        if (!mounted || ticket !== frameTicket) return
        frame.set(image)
        unavailable.set(false)
      })
      .catch(() => {
        if (mounted && ticket === frameTicket) unavailable.set(true)
      })
  })
  cleanup(() => {
    mounted = false
    ++frameTicket
    model.close()
  })
  const yaw = signal(0.6),
    pitch = signal(0.38),
    zoom = signal(1)
  effect(() => {
    const size = side()
    if (size <= 0) return
    model.request(yaw(), pitch(), zoom(), size, wire())
  })
  const last = signal<{ x: number; y: number } | null>(null)
  return (
    <View class="flex-1">
      <Canvas
        style={{ flex: 1 }}
        testID="model-canvas"
        onLayout={(e) => side.set(Math.round(Math.min(1280, e.bounds.size.width, e.bounds.size.height)))}
        onMouseMove={(e) => {
          if (!e.pressedButton) {
            last.set(null)
            return
          }
          const previous = last()
          if (previous) {
            yaw.set(yaw() + (e.position.x - previous.x) / 100)
            pitch.set(pitch() + (e.position.y - previous.y) / 100)
          }
          last.set(e.position)
        }}
        onMouseUp={() => {
          last.set(null)
        }}
        draw={(ctx, size) => {
          const data = frame()
          if (!data) return
          const edge = Math.min(size.width, size.height)
          ctx.drawImage(data, (size.width - edge) / 2, (size.height - edge) / 2, edge, edge)
        }}
      />
      <If when={unavailable()}>
        <Note text={p.ui.word('unavailable')} />
      </If>
      <If when={p.truncated}>
        <Text class="text-muted-foreground text-xs px-2">{p.ui.word('meshLimit')}</Text>
      </If>
      <View class="gap-1 px-2 py-1 flex-row">
        <Action id="model-view" label={p.ui.word(wire() ? 'solid' : 'wireframe')} onPress={() => wire.set(!wire())} />
        <Action id="rotate" label="↻" hint={p.ui.word('rotate')} onPress={() => yaw.update((n) => n + 0.4)} />
        <Action
          id="zoom-out"
          label="−"
          hint={p.ui.word('zoomOut')}
          onPress={() => zoom.update((n) => Math.max(0.15, n / 1.25))}
        />
        <Action
          id="zoom-in"
          label="+"
          hint={p.ui.word('zoomIn')}
          onPress={() => zoom.update((n) => Math.min(8, n * 1.25))}
        />
      </View>
    </View>
  )
}

/** 音频只响应用户明确的播放动作。切换路径或离开面板立即停止并释放原生播放对象。 */
function AudioPreview(p: { ui: UI; src: string }) {
  const current = signal(0),
    duration = signal(0),
    playing = signal(false),
    error = signal(false)
  const instance = signal<AudioPlayer | null>(null)
  function play() {
    let player = instance()
    if (!player) {
      try {
        player = new AudioPlayer(p.src)
        instance.set(player)
      } catch {
        error.set(true)
        return
      }
      player.on('progress', (e) => {
        current.set(e.currentTime)
        duration.set(e.duration)
      })
      player.on('load', (e) => duration.set(e.duration))
      player.on('end', () => playing.set(false))
      player.on('error', () => {
        playing.set(false)
        error.set(true)
      })
    }
    if (playing()) {
      player.pause()
      playing.set(false)
    } else {
      error.set(false)
      void player
        .play()
        .then(() => playing.set(true))
        .catch(() => error.set(true))
    }
  }
  cleanup(() => instance()?.dispose())
  const time = (t: number) => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0')
  return (
    <View class="gap-4 px-3 flex-1 items-center justify-center">
      <Text class="text-foreground text-sm">{time(current()) + ' / ' + time(duration())}</Text>
      <View class="gap-2 flex-row">
        <Action
          id="audio-start"
          label="↤"
          hint={p.ui.word('restartAudio')}
          onPress={() => {
            instance()?.seek(0)
            current.set(0)
          }}
        />
        <Action id="audio-play" label={p.ui.word(playing() ? 'pause' : 'play')} onPress={play} />
      </View>
      <If when={error()}>
        <Note text={p.ui.word('audioUnavailable')} />
      </If>
    </View>
  )
}

function AssetBody(p: { data: AssetData; ui: UI }) {
  const table = computed(() => (p.data.csv !== undefined ? parseCsvPreview(p.data.csv, 120, 30) : null))
  return (
    <View class="flex-1">
      <If when={p.data.audio}>{(src) => <AudioPreview ui={p.ui} src={src()} />}</If>
      <If when={p.data.image}>{(src) => <Image src={src()} style={{ flex: 1, objectFit: 'contain' }} />}</If>
      <If when={p.data.model}>{(model) => <ModelPreview ui={p.ui} model={model()} truncated={p.data.truncated} />}</If>
      <If when={table()}>
        {(content) => (
          <Scroll style={{ flex: 1 }}>
            <Scroll horizontal>
              <View>
                <Each of={content().rows} key="index">
                  {(row) => (
                    <View class="border-border flex-row border-b">
                      <Each of={row()} key="index">
                        {(cell) => (
                          <Text
                            style={{
                              width: 146,
                              padding: 6,
                              numberOfLines: 2,
                              fontSize: 12,
                              color: token('foreground'),
                              borderRightWidth: 1,
                              borderColor: token('border')
                            }}
                          >
                            {cell()}
                          </Text>
                        )}
                      </Each>
                    </View>
                  )}
                </Each>
              </View>
            </Scroll>
          </Scroll>
        )}
      </If>
      <If when={p.data.details}>
        <Scroll style={{ maxHeight: p.data.image ? 140 : 500 }}>
          <Text class="text-foreground text-xs p-3" style={{ userSelect: 'text' }}>
            {JSON.stringify(p.data.details, null, 2).slice(0, 24000)}
          </Text>
        </Scroll>
      </If>
      <If when={!p.data.audio && !p.data.image && !p.data.model && p.data.csv === undefined && !p.data.details}>
        <Note
          text={p.ui.word(
            p.data.state === 'tooLarge' ? 'large' : p.data.state === 'metadataOnly' ? 'metadataOnly' : 'unsupported'
          )}
        />
      </If>
    </View>
  )
}

export interface Side {
  path: string
  revision?: string
}
function Pane(p: { ui: UI; side: Side; label?: string; report: (bytes: number | undefined) => void }) {
  const page = signal(0)
  const displayed = signal<AssetData | null>(null)
  const source = computed(() => {
    const { root, options, epoch } = p.ui.desk
    const o = options()
    return JSON.stringify([root(), p.side.path, p.side.revision, !o.binaryDiff, o.binaryLimit, epoch()])
  })
  const request = useRead(
    () => source() + '|' + page(),
    async (_, active) => {
      const o = p.ui.desk.options()
      if (active()) p.report(undefined)
      const value = await p.ui.gateway.preview(
        p.ui.desk.root(),
        p.side.path,
        p.side.revision,
        !o.binaryDiff,
        o.binaryLimit,
        page(),
        active
      )
      if (active()) p.report(value.size)
      return value
    }
  )
  // 刷新或翻页期间继续保留上一份已完成内容。请求失败时也保留最后一帧，
  // 只有初次加载才显示占位，避免文件状态变化让预览区域整块闪烁。
  effect(() => {
    const value = request.value()
    if (value) displayed.set(value)
  })
  const data = () => displayed()
  return (
    <View class="border-border flex-1 border-r">
      <View class="bg-card gap-1 px-2 flex-row items-center" style={{ height: 34 }}>
        <Text class="text-foreground text-xs" style={{ flex: 1, numberOfLines: 1 }}>
          {p.label ?? data()?.mime ?? p.ui.word('loading')}
        </Text>
        <If when={data()}>{(data) => <Text class="text-muted-foreground text-xs">{formatBytes(data().size)}</Text>}</If>
      </View>
      <If when={request.loading() && !data()}>
        <Note text={p.ui.t('loading')} />
      </If>
      <If when={request.error() && !data()}>
        <Note text={p.ui.word('unavailable')} />
      </If>
      <If when={data()}>
        {(value) => (
          <View class="flex-1">
            <AssetBody ui={p.ui} data={value()} />
            <If when={(value().pages ?? 1) > 1}>
              <View class="gap-1 px-2 py-1 flex-row items-center">
                <Action
                  id="previous-page"
                  label="‹"
                  hint={p.ui.word('previous')}
                  disabled={page() === 0}
                  onPress={() => page.update((n) => Math.max(0, n - 1))}
                />
                <Text class="text-foreground text-xs">{page() + 1 + ' / ' + value().pages}</Text>
                <Action
                  id="next-page"
                  label="›"
                  hint={p.ui.word('next')}
                  disabled={page() + 1 >= (value().pages ?? 1)}
                  onPress={() => page.update((n) => n + 1)}
                />
              </View>
            </If>
          </View>
        )}
      </If>
    </View>
  )
}

export function AssetComparison(p: { ui: UI; before?: Side; after?: Side; standalone?: boolean }) {
  // 只有文件或不可变修订变化时才重建 Pane。工作区刷新由 Pane 内部重新读取，
  // 保留已显示的预览内容，避免文件状态变化时卸载整个预览区域。
  const id = computed(() => JSON.stringify([p.ui.desk.root(), p.before, p.after]))
  return (
    <Each of={[id()]}>
      {() => {
        // 新增或删除一侧确实为空，另一侧加载失败时却不能估算为零。
        const before = signal<number | undefined>(p.before ? undefined : 0)
        const after = signal<number | undefined>(p.after ? undefined : 0)
        const delta = computed(() => {
          const a = before(),
            b = after()
          if (a === undefined || b === undefined) return ''
          return (b > a ? '+' : b < a ? '−' : '') + formatBytes(Math.abs(b - a))
        })
        return (
          <View class="flex-1">
            <View class="flex-1 flex-row">
              <If when={p.before}>
                {(side) => (
                  <Pane ui={p.ui} report={(size) => before.set(size)} label={p.ui.word('before')} side={side()} />
                )}
              </If>
              <If when={p.after}>
                {(side) => (
                  <Pane
                    ui={p.ui}
                    report={(size) => after.set(size)}
                    label={p.standalone ? undefined : p.ui.word('after')}
                    side={side()}
                  />
                )}
              </If>
            </View>
            <If when={!p.standalone && delta()}>
              <Text class="text-muted-foreground text-xs px-2 py-1">{'Δ ' + delta()}</Text>
            </If>
          </View>
        )
      }}
    </Each>
  )
}

/** 两个视图都使用宿主的虚拟化差异渲染器。行号、词内变化、增删条和内容共享主题。 */
export function TextPatch(p: { ui: UI; patch: string; path?: string }) {
  return (
    <If when={p.patch} else={<Note text={p.ui.word('noDiff')} />}>
      <DiffView
        testID="text-diff"
        patch={p.patch}
        indicators="bars"
        inline="word"
        highlighting
        language={/\.(ini|json|jsonc)$/i.test(p.path ?? '') ? 'json' : p.path?.split('.').at(-1)}
        fontFamily="monospace"
        contentInset={{ top: 7 }}
        styles={{
          separator: { height: 1, paddingVertical: 0, backgroundColor: token('lineSoft') },
          side: { backgroundColor: token('code') },
          content: { color: token('foreground'), paddingHorizontal: 10 },
          gutter: { backgroundColor: token('subtle') },
          lineNumber: { color: token('muted-foreground'), fontSize: 11 },
          lineNumberAdded: { color: token('plusInk') },
          lineNumberDeleted: { color: token('minusInk') },
          lineAdded: { backgroundColor: token('addition') },
          lineDeleted: { backgroundColor: token('deletion') },
          indicatorAdded: { color: token('success'), backgroundColor: token('success') },
          indicatorDeleted: { color: token('destructive'), backgroundColor: token('destructive') },
          wordAdded: { backgroundColor: token('success').slice(0, 7) + '38' },
          wordDeleted: { backgroundColor: token('destructive').slice(0, 7) + '38' }
        }}
        layout={p.ui.state().prefs.split ? 'split' : 'unified'}
        lineNumbers
        fontSize={12}
        lineHeight={20}
        style={{ flex: 1 }}
      />
    </If>
  )
}
