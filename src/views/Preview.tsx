import { AudioPlayer, Canvas, Image, Scroll, Text, View, batch, cleanup, computed, effect, signal, token } from 'nsh'
import {
  DataTable,
  DiffView,
  Slider,
  type DataTableCellClass,
  type DataTableColumn,
  type DataTableRef,
  type DiffDecoration,
  type DiffHunk,
  type DiffHunkBounds,
  type DiffStats,
  type DiffViewRef
} from 'nsh/base'

import { buildDiffViewStyles, spansToDiffDecorations } from '../app/colorSchemes'
import { DEFAULT_AUDIO_VOLUME, failure, type PreviewFindHandle } from '../app/desk'
import { isMarkdownFilePath } from '../features/workspace-files/workspaceFilesModel'
import type { AssetData, NativeHighlightOutput } from '../services/lore/nativeGateway'
import {
  SupersededTaskError,
  buildDiffOverviewMarkRects,
  buildFullFileUnifiedSearchLines,
  buildSideSearchLines,
  computeDiffOverviewMarks,
  computeDiffOverviewViewport,
  computeScrollOffsetForMark,
  computeScrollOffsetForThumbTop,
  extractPatchHeaderPath,
  formatBytes,
  hitTestDiffOverviewMark,
  normalizePatchPath,
  parseCsvPreview,
  parsePatchSearchLines,
  pickVisibleSearchIndices,
  resolveAdjacentDiffMark,
  resolveCurrentDiffMarkOrdinal,
  searchCsvCells,
  searchDiffLines,
  stepSearchIndex,
  type DiffSearchMatch,
  type DiffSearchResult
} from '../shared/portable'
import type { StructuredAssetPreview as StructuredAssetPreviewData } from '../types'
import { FIND_CURRENT_MATCH_BG, FIND_MATCH_BG, FindBar } from '../ui/FindBar'
import { Icon, Tool } from '../ui/Surface'
import { Action, Hint, Note, type Label, type UI } from '../ui/ui'
import { MarkdownDiffPreview } from './MarkdownPreview'

/** 快速 32 位 FNV-1a 内容签名，用于精准判断文本/补丁正文是否变化，避免仅截前缀漏判或内容未变时误重算高亮。 */
export function textSignature(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`
}

export interface UseReadOptions<T> {
  /**
   * 身份键：当 source 变化但身份键未变时（如同文件刷新、调整 diff 选项），
   * 在新请求返回前保留上一份结果且不进入 loading 态，避免卸载预览/差异控件导致闪烁；
   * 切换文件或工作区时身份键变化，仍会立即清空旧内容防止串显。
   */
  keepPreviousKey?: () => unknown
  /** 可选内容等价比较：刷新结果与当前展示一致时复用旧引用，避免下游重渲染与高亮闪烁。 */
  equals?: (prev: T, next: T) => boolean
}

/** 所有可变配置在读取时取值，切换工作区、页码或刷新后不显示先前文件的内容。 */
export function useRead<K, T>(
  source: () => K | null,
  load: (input: K, active: () => boolean) => Promise<T>,
  options?: UseReadOptions<T>
) {
  const active = computed(source)
  const keepKey = options?.keepPreviousKey ? computed(options.keepPreviousKey) : null
  const result = signal<{ input: K; identity?: unknown; value?: T; error?: string } | null>(null)
  effect(() => {
    const input = active()
    if (input === null) {
      // 离开文本/冲突预览时异步释放旧结果引用，避免多 MB 字符串滞留内存，同时不在 effect 内同步写信号。
      let disposed = false
      queueMicrotask(() => {
        if (!disposed && active() === null && result() !== null) result.set(null)
      })
      return () => {
        disposed = true
      }
    }
    const identity = keepKey ? keepKey() : undefined
    let disposed = false
    void Promise.resolve()
      .then(() => load(input, () => !disposed))
      .then(
        (value) => {
          if (disposed) return
          const prev = result()
          if (
            prev &&
            prev.error === undefined &&
            prev.value !== undefined &&
            (!keepKey || prev.identity === identity) &&
            options?.equals?.(prev.value, value)
          ) {
            result.set({ input, identity, value: prev.value })
            return
          }
          result.set({ input, identity, value })
        },
        (error) => {
          // 被更新请求淘汰的排队任务属于正常控制流，不得覆盖为“不可用”错误。
          if (disposed || error instanceof SupersededTaskError) return
          result.set({ input, identity, error: failure(error) })
        }
      )
    return () => {
      disposed = true
    }
  })
  const state = () => {
    const current = active()
    if (current === null) return null
    const latest = result()
    if (!latest) return null
    if (latest.input === current) return latest
    if (keepKey && latest.identity === keepKey() && latest.value !== undefined && latest.error === undefined) {
      return latest
    }
    return null
  }
  return {
    value: () => state()?.value,
    loading: () => active() !== null && !state(),
    /** 当前 active key 的最新请求仍在途（包含 keepPreviousKey 保活刷新期）。 */
    fetching: () => active() !== null && result()?.input !== active(),
    error: () => state()?.error
  }
}

const METADATA_LABELS = {
  version: 'assetMetadataVersion',
  formatVersion: 'assetMetadataFormatVersion',
  engineVersion: 'assetMetadataEngineVersion',
  fileSize: 'assetMetadataFileSize',
  metadataSize: 'assetMetadataMetadataSize',
  dataOffset: 'assetMetadataDataOffset',
  indexOffset: 'assetMetadataIndexOffset',
  indexSize: 'assetMetadataIndexSize',
  legacyVersion: 'assetMetadataLegacyVersion',
  legacyUe3Version: 'assetMetadataLegacyUe3Version',
  endianness: 'assetMetadataEndianness',
  pointerSize: 'assetMetadataPointerSize',
  floatingPoint: 'assetMetadataFloatingPoint',
  blockCount: 'assetMetadataBlockCount',
  objectCount: 'assetMetadataObjectCount',
  meshCount: 'assetMetadataMeshCount',
  materialCount: 'assetMetadataMaterialCount',
  imageCount: 'assetMetadataImageCount',
  sceneCount: 'assetMetadataSceneCount',
  actionCount: 'assetMetadataActionCount',
  armatureCount: 'assetMetadataArmatureCount',
  width: 'assetMetadataWidth',
  height: 'assetMetadataHeight',
  depth: 'assetMetadataDepth',
  layers: 'assetMetadataLayers',
  faces: 'assetMetadataFaces',
  mipLevels: 'assetMetadataMipLevels',
  format: 'assetMetadataPixelFormat',
  typeSize: 'assetMetadataTypeSize',
  compression: 'assetMetadataCompression'
} satisfies Record<string, Label>

const WARNING_LABELS = {
  unrealPakVersionedIndex: 'assetWarningUnrealPakVersionedIndex',
  unrealPakInvalidIndex: 'assetWarningUnrealPakInvalidIndex',
  unityLegacyBundleDirectoryUnavailable: 'assetWarningUnityLegacyBundleDirectoryUnavailable',
  unityLzmaDirectoryUnavailable: 'assetWarningUnityLzmaDirectoryUnavailable',
  unityDeclaredSizeMismatch: 'assetWarningUnityDeclaredSizeMismatch',
  unityVersionMetadataMissing: 'assetWarningUnityVersionMetadataMissing',
  godotEncryptedDirectory: 'assetWarningGodotEncryptedDirectory',
  unrealCompanionRequiresPackage: 'assetWarningUnrealCompanionRequiresPackage',
  unrealVersionedSummaryOnly: 'assetWarningUnrealVersionedSummaryOnly',
  unityObjectTableVersionDependent: 'assetWarningUnityObjectTableVersionDependent',
  godotResourceHeaderOnly: 'assetWarningGodotResourceHeaderOnly',
  blenderEmbeddedThumbnailUnavailable: 'assetWarningBlenderEmbeddedThumbnailUnavailable',
  blenderMetadataDecompressionLimited: 'assetWarningBlenderMetadataDecompressionLimited',
  unrealEmbeddedThumbnailUnavailable: 'assetWarningUnrealEmbeddedThumbnailUnavailable'
} satisfies Record<string, Label>

function ModelPreview(p: { ui: UI; model: string; truncated?: boolean }) {
  const wire = signal(false)
  const id = p.model
  const side = signal(0)
  const activeSlot = signal<0 | 1>(0)
  const slotSrc = [signal(''), signal('')] as const
  const unavailable = signal(false)
  // 使用双缓冲 <Image>（前台顶层 + 后台底层）避免 <Canvas drawImage> 对新 data URL 清屏再异步解码造成的闪烁：
  // 新帧始终在被前台不透明背景遮挡的后台槽位完成原生解码，待 onLoad 后再原子切换 zIndex 翻页。
  let mounted = true
  let hasDisplayedFrame = false
  let pendingSlot: 0 | 1 | null = null
  let pendingSrc = ''
  let queuedSrc: string | null = null

  function presentFrame(image: string) {
    if (!mounted) return
    const current = activeSlot()
    if (hasDisplayedFrame && image === slotSrc[current]()) {
      unavailable.set(false)
      return
    }
    if (pendingSlot !== null) {
      queuedSrc = image
      return
    }
    const target: 0 | 1 = hasDisplayedFrame ? (current === 0 ? 1 : 0) : 0
    if (hasDisplayedFrame && image === slotSrc[target]()) {
      activeSlot.set(target)
      unavailable.set(false)
      return
    }
    pendingSlot = target
    pendingSrc = image
    slotSrc[target].set(image)
  }

  function flushQueue() {
    if (!mounted || pendingSlot !== null || queuedSrc === null) return
    const next = queuedSrc
    queuedSrc = null
    presentFrame(next)
  }

  function onSlotLoad(slot: 0 | 1) {
    if (!mounted) return
    if (pendingSlot === slot && slotSrc[slot]() === pendingSrc) {
      hasDisplayedFrame = true
      activeSlot.set(slot)
      unavailable.set(false)
      pendingSlot = null
      pendingSrc = ''
      flushQueue()
    }
  }

  function onSlotError(slot: 0 | 1) {
    if (!mounted) return
    if (pendingSlot === slot) {
      pendingSlot = null
      pendingSrc = ''
      if (!hasDisplayedFrame) unavailable.set(true)
      flushQueue()
    }
  }

  const model = p.ui.gateway.openModel(id, (image) => {
    if (!mounted) return
    if (image === null) {
      if (!hasDisplayedFrame) unavailable.set(true)
      return
    }
    presentFrame(image)
  })
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => {
    mounted = false
    if (resizeTimer !== undefined) clearTimeout(resizeTimer)
    pendingSlot = null
    pendingSrc = ''
    queuedSrc = null
    model.close()
  })
  const yaw = signal(0.6)
  const pitch = signal(0.38)
  const zoom = signal(1)
  effect(() => {
    const size = side()
    if (size <= 0) return
    model.request(yaw(), pitch(), zoom(), size, wire())
  })
  let lastPointer: { x: number; y: number } | null = null
  return (
    <View class="flex-1">
      <View
        style={{ flex: 1, position: 'relative', overflow: 'hidden', backgroundColor: token('panel') }}
        testID="model-canvas"
        onLayout={(e) => {
          const next = Math.round(Math.min(1280, e.bounds.size.width, e.bounds.size.height))
          if (next <= 0) return
          if (resizeTimer !== undefined) {
            clearTimeout(resizeTimer)
            resizeTimer = undefined
          }
          if (next === side()) return
          // 首帧立即生效；拖拽分隔条调整面板尺寸时短防抖，避免逐像素触发软件光栅重绘。
          if (side() === 0) {
            side.set(next)
            return
          }
          resizeTimer = setTimeout(() => {
            resizeTimer = undefined
            if (mounted && next !== side()) side.set(next)
          }, 80)
        }}
        onStartShouldSetResponder={() => true}
        onResponderTerminationRequest={() => false}
        onResponderGrant={(e) => {
          lastPointer = { x: e.pageX, y: e.pageY }
          return true
        }}
        onResponderMove={(e) => {
          if (lastPointer) {
            const dx = e.pageX - lastPointer.x
            const dy = e.pageY - lastPointer.y
            if (dx !== 0 || dy !== 0) {
              batch(() => {
                yaw.set(yaw() + dx / 100)
                pitch.set(Math.max(-1.45, Math.min(1.45, pitch() + dy / 100)))
              })
            }
          }
          lastPointer = { x: e.pageX, y: e.pageY }
        }}
        onResponderRelease={() => {
          lastPointer = null
        }}
        onResponderTerminate={() => {
          lastPointer = null
        }}
        onWheel={(e) => {
          const step = e.delta.y > 0 ? 1 / 1.12 : e.delta.y < 0 ? 1.12 : 1
          if (step !== 1) zoom.update((n) => Math.max(0.15, Math.min(8, n * step)))
        }}
      >
        <Each of={[0, 1] as const}>
          {(slot) => (
            <View
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                zIndex: activeSlot() === slot() ? 2 : 1,
                backgroundColor: token('panel'),
                pointerEvents: 'none'
              }}
            >
              <If when={slotSrc[slot()]()}>
                {(src) => (
                  <Image
                    src={src()}
                    fadeDuration={0}
                    style={{ flex: 1, objectFit: 'contain' }}
                    onLoad={() => onSlotLoad(slot())}
                    onError={() => onSlotError(slot())}
                  />
                )}
              </If>
            </View>
          )}
        </Each>
      </View>
      <If when={unavailable()}>
        <Note text={p.ui.word('unavailable')} />
      </If>
      <If when={p.truncated}>
        <Text class="text-muted-foreground text-xs px-2">{p.ui.word('meshLimit')}</Text>
      </If>
      <View class="gap-1 px-2 py-1 flex-row items-center">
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
        <Action
          id="model-reset"
          label={p.ui.t('restoreDefaults')}
          onPress={() => {
            batch(() => {
              yaw.set(0.6)
              pitch.set(0.38)
              zoom.set(1)
            })
          }}
        />
      </View>
    </View>
  )
}

function normalizeAudioVolume(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_AUDIO_VOLUME
  return Math.round(Math.max(0, Math.min(1, value)) * 100) / 100
}

/** 音频只响应用户明确的播放动作，支持进度拖动、全局音量持久化与静音切换；卸载时立刻释放原生对象。 */
function AudioPreview(p: { ui: UI; src: string; mime?: string; fileName?: string }) {
  const current = signal(0)
  const duration = signal(0)
  const volume = computed(() => normalizeAudioVolume(p.ui.desk.options().audioVolume))
  const muted = signal(false)
  const playing = signal(false)
  const error = signal(false)
  const instance = signal<AudioPlayer | null>(null)

  effect(() => {
    const player = instance()
    const nextVolume = muted() ? 0 : volume()
    if (player) player.volume = nextVolume
  })

  function ensurePlayer() {
    let player = instance()
    if (!player) {
      player = new AudioPlayer(p.src)
      player.volume = muted() ? 0 : volume()
      instance.set(player)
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
    return player
  }

  function play() {
    let player: AudioPlayer
    try {
      player = ensurePlayer()
    } catch {
      error.set(true)
      return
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

  function seekTo(next: number) {
    current.set(next)
    instance()?.seek(next)
  }

  function changeVolume(next: number) {
    const clamped = normalizeAudioVolume(next)
    muted.set(false)
    const player = instance()
    if (player) player.volume = clamped
    p.ui.desk.resize({ audioVolume: clamped })
  }

  function toggleMute() {
    const nextMuted = !muted()
    muted.set(nextMuted)
    const player = instance()
    if (player) player.volume = nextMuted ? 0 : volume()
  }

  cleanup(() => instance()?.dispose())
  const time = (t: number) => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0')
  const effectiveVolume = () => (muted() ? 0 : volume())

  return (
    <View class="px-4 py-4 flex-1 items-center justify-center" style={{ backgroundColor: token('code') }}>
      <View
        testID="audio-preview-card"
        style={{
          width: '100%',
          maxWidth: 360,
          padding: 16,
          gap: 14,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: token('border'),
          backgroundColor: token('card')
        }}
      >
        <If when={p.fileName || p.mime}>
          <View class="gap-3 flex-row items-center">
            <View
              class="items-center justify-center"
              style={{
                width: 36,
                height: 36,
                flexShrink: 0,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: token('border'),
                backgroundColor: token('secondary')
              }}
            >
              <Icon name="audio-lines" size={18} tone="soft" />
            </View>
            <View class="flex-1" style={{ minWidth: 0, gap: 2 }}>
              <If when={p.fileName}>
                <Text class="text-foreground font-semibold" style={{ fontSize: 13, numberOfLines: 1 }}>
                  {p.fileName}
                </Text>
              </If>
              <If when={p.mime}>
                <Text
                  style={{
                    fontSize: 10,
                    fontFamily: 'monospace',
                    color: token('muted-foreground'),
                    numberOfLines: 1
                  }}
                >
                  {p.mime}
                </Text>
              </If>
            </View>
          </View>
        </If>

        <View style={{ gap: 4 }}>
          <View style={{ paddingHorizontal: 6 }}>
            <Slider
              testID="audio-seek-slider"
              min={0}
              max={Math.max(1, duration())}
              step={0.1}
              value={Math.min(current(), Math.max(1, duration()))}
              disabled={duration() <= 0}
              style={{ width: '100%', opacity: duration() <= 0 ? 0.55 : 1 }}
              trackStyle={{ height: 20, justifyContent: 'center' }}
              indicatorStyle={{ height: 4, borderRadius: 2, backgroundColor: token('lineStrong') }}
              rangeStyle={{ height: 4, borderRadius: 2, backgroundColor: token('primary') }}
              thumbStyle={{
                width: 12,
                height: 12,
                borderRadius: 6,
                backgroundColor: token('panel'),
                borderWidth: 2,
                borderColor: token('primary')
              }}
              onChange={(e) => seekTo(typeof e.value === 'number' ? e.value : e.value[0])}
            />
          </View>
          <View class="flex-row items-center justify-between">
            <Text style={{ fontSize: 11, fontFamily: 'monospace', color: token('muted-foreground') }}>
              {time(current())}
            </Text>
            <Text style={{ fontSize: 11, fontFamily: 'monospace', color: token('muted-foreground') }}>
              {time(duration())}
            </Text>
          </View>
        </View>

        <View class="gap-2 flex-row items-center" style={{ minWidth: 0 }}>
          <Tool
            id="audio-start"
            icon="skip-back"
            size={14}
            width={28}
            height={28}
            outline
            label={p.ui.word('restartAudio')}
            onPress={() => seekTo(0)}
          />
          <Action
            id="audio-play"
            primary
            glyph={playing() ? 'pause' : 'play'}
            label={p.ui.word(playing() ? 'pause' : 'play')}
            onPress={play}
          />
          <View class="gap-1.5 flex-1 flex-row items-center justify-end" style={{ minWidth: 0 }}>
            <Tool
              id="audio-mute"
              icon={effectiveVolume() === 0 ? 'volume-x' : 'volume-2'}
              size={14}
              width={28}
              height={28}
              outline
              label={p.ui.word(muted() ? 'unmuteAudio' : 'muteAudio')}
              onPress={toggleMute}
            />
            <View style={{ flex: 1, minWidth: 36, maxWidth: 80, paddingHorizontal: 6 }}>
              <Slider
                testID="audio-volume-slider"
                min={0}
                max={1}
                step={0.05}
                value={effectiveVolume()}
                style={{ width: '100%' }}
                trackStyle={{ height: 20, justifyContent: 'center' }}
                indicatorStyle={{ height: 4, borderRadius: 2, backgroundColor: token('lineStrong') }}
                rangeStyle={{ height: 4, borderRadius: 2, backgroundColor: token('primary') }}
                thumbStyle={{
                  width: 12,
                  height: 12,
                  borderRadius: 6,
                  backgroundColor: token('panel'),
                  borderWidth: 2,
                  borderColor: token('primary')
                }}
                onChange={(e) => changeVolume(typeof e.value === 'number' ? e.value : e.value[0])}
              />
            </View>
          </View>
        </View>

        <If when={error()}>
          <Text style={{ fontSize: 11, color: token('destructive') }}>{p.ui.word('audioUnavailable')}</Text>
        </If>
      </View>
    </View>
  )
}

interface CsvFindControl {
  open: () => boolean
  close: () => void
  focusToken: () => number
  sideLabel?: string
  onFocus?: () => void
  testID: string
  compact?: boolean
  registerNav?: (nav: { next: () => void; previous: () => void } | null) => void
}

/** 原生双向虚拟化 CSV 预览表格，对齐 Tauri `CsvTablePreview`。 */
function CsvPreview(p: { ui: UI; csv: string; find?: CsvFindControl }) {
  const tableRef = signal<DataTableRef | null>(null)
  const query = signal('')
  const caseSensitive = signal(false)
  const matchIdx = signal(-1)

  const parsed = computed(() => parseCsvPreview(p.csv, 120, 30))
  const colCount = computed(() => {
    const content = parsed()
    if (!content.rows.length) return 0
    const header = content.rows[0] ?? []
    return Math.max(header.length, ...content.rows.slice(1).map((r) => r.length))
  })
  const rawHeaderCells = computed(() => {
    const header = parsed().rows[0] ?? []
    return Array.from({ length: colCount() }, (_, index) => header[index] ?? '')
  })
  const bodyMatrix = computed(() => {
    const content = parsed()
    const count = colCount()
    return content.rows.slice(1).map((cells) => Array.from({ length: count }, (_, i) => cells[i] ?? ''))
  })
  const bodyRows = computed(() => {
    const count = colCount()
    return bodyMatrix().map((cells) => {
      const record: Record<string, string> = {}
      for (let i = 0; i < count; i += 1) record[`c${i}`] = cells[i] ?? ''
      return record
    })
  })
  const findOpen = () => Boolean(p.find?.open())
  const searchResult = computed(() =>
    findOpen() && query()
      ? searchCsvCells(rawHeaderCells(), bodyMatrix(), query(), { caseSensitive: caseSensitive() })
      : { matches: [], truncated: false }
  )
  const activeIdx = computed(() => {
    const total = searchResult().matches.length
    if (total === 0) return -1
    const idx = matchIdx()
    return idx >= 0 && idx < total ? idx : 0
  })
  let lastCsv = p.csv
  effect(() => {
    const nextCsv = p.csv
    if (nextCsv !== lastCsv) {
      lastCsv = nextCsv
      queueMicrotask(() => {
        if (p.csv === nextCsv) matchIdx.set(0)
      })
    }
  })
  const headerMatchClasses = computed(() => {
    const map = new Map<number, string>()
    if (!findOpen()) return map
    const matches = searchResult().matches
    if (!matches.length) return map
    const active = activeIdx()
    for (const i of pickVisibleSearchIndices(matches.length, active)) {
      const m = matches[i]!
      if (m.row !== -1) continue
      const cls = i === active ? 'bg-amber-500/55' : 'bg-amber-500/25'
      if (i === active || !map.has(m.col)) map.set(m.col, cls)
    }
    return map
  })
  const columns = computed<DataTableColumn[]>(() => {
    const content = parsed()
    if (!content.rows.length) return []
    const header = content.rows[0] ?? []
    const headerClasses = headerMatchClasses()
    return Array.from({ length: colCount() }, (_, index) => {
      const headerClass = headerClasses.get(index)
      return {
        key: `c${index}`,
        title: header[index] || p.ui.fmt('status.columnNumber', { number: index + 1 }),
        width: 140,
        minWidth: 64,
        ...(headerClass ? { headerClass } : {})
      }
    })
  })
  const cellClasses = computed<DataTableCellClass[]>(() => {
    if (!findOpen()) return []
    const matches = searchResult().matches
    if (!matches.length) return []
    const active = activeIdx()
    const classes: DataTableCellClass[] = []
    for (const i of pickVisibleSearchIndices(matches.length, active)) {
      const m = matches[i]!
      if (m.row < 0) continue
      classes.push({
        row: m.row,
        column: m.col,
        class: i === active ? 'bg-amber-500/55' : 'bg-amber-500/25'
      })
    }
    return classes
  })

  function revealMatch(index: number) {
    const ref = tableRef()
    const match = searchResult().matches[index]
    const col = match ? columns()[match.col] : undefined
    if (!ref || !match || !col) return
    if (match.row >= 0) ref.scrollToRow(match.row, false)
    ref.scrollToColumn(col.key, false)
  }
  function step(direction: 'next' | 'previous') {
    const total = searchResult().matches.length
    if (total === 0) return
    const nextIdx = stepSearchIndex(activeIdx(), total, direction)
    matchIdx.set(nextIdx)
    revealMatch(nextIdx)
  }
  function applyQuery(next: string) {
    query.set(next)
    if (!next) {
      matchIdx.set(-1)
      return
    }
    const total = searchResult().matches.length
    matchIdx.set(total > 0 ? 0 : -1)
    if (total > 0) revealMatch(0)
  }
  function applyCase(next: boolean) {
    caseSensitive.set(next)
    const total = searchResult().matches.length
    matchIdx.set(total > 0 ? 0 : -1)
    if (total > 0) revealMatch(0)
  }

  effect(() => {
    const register = p.find?.registerNav
    if (!register) return
    const nav = {
      next: () => step('next'),
      previous: () => step('previous')
    }
    register(nav)
    return () => register(null)
  })

  return (
    <View class="flex-1">
      <If when={findOpen() ? p.find : null}>
        {(ctrl) => (
          <View style={{ borderBottomWidth: 1, borderColor: token('border'), backgroundColor: token('panel') }}>
            <FindBar
              ui={p.ui}
              id={ctrl().testID}
              sideLabel={ctrl().sideLabel}
              compact={ctrl().compact}
              query={query()}
              setQuery={applyQuery}
              current={activeIdx()}
              total={searchResult().matches.length}
              truncated={searchResult().truncated}
              caseSensitive={caseSensitive()}
              setCaseSensitive={applyCase}
              previous={() => step('previous')}
              next={() => step('next')}
              close={() => ctrl().close()}
              focusToken={ctrl().focusToken()}
              onFocus={() => ctrl().onFocus?.()}
            />
          </View>
        )}
      </If>
      <If
        when={parsed().rows.length === 0}
        else={
          <View class="flex-1">
            <If when={parsed().truncatedRows || parsed().truncatedCols}>
              <Text
                class="text-muted-foreground px-3 py-1.5 text-[11px]"
                style={{ borderBottomWidth: 1, borderColor: token('border') }}
              >
                {p.ui.fmt('status.csvPreviewTruncated', {
                  rows: parsed().rows.length,
                  columns: columns().length
                })}
              </Text>
            </If>
            <DataTable
              ref={(ref) => tableRef.set(ref)}
              data={bodyRows()}
              columns={columns()}
              cellClasses={cellClasses()}
              rowHeader
              stripe
              rowHeight={26}
              headerHeight={28}
              fontSize={12}
              rowSelectable={false}
              columnSelectable={false}
              style={{ flex: 1 }}
            />
          </View>
        }
      >
        <Note text={p.ui.t('theCsvFileIsEmpty')} />
      </If>
    </View>
  )
}

/** 原生结构化归档/引擎资产元数据视图，对齐 Tauri `StructuredAssetPreview`。 */
function StructuredDetails(p: { ui: UI; preview: StructuredAssetPreviewData; fileName: string; compact?: boolean }) {
  const factLabel = (key: string) =>
    Object.hasOwn(METADATA_LABELS, key) ? p.ui.t(METADATA_LABELS[key as keyof typeof METADATA_LABELS]) : key
  const factValue = (key: string, value: string) => {
    if (key === 'endianness' && value === 'little') return p.ui.t('littleEndian')
    if (key === 'endianness' && value === 'big') return p.ui.t('bigEndian')
    return value
  }
  const warningText = (code: string) =>
    p.ui.t(
      Object.hasOwn(WARNING_LABELS, code)
        ? WARNING_LABELS[code as keyof typeof WARNING_LABELS]
        : 'assetWarningLimitedPreview'
    )
  const archiveColumns = computed<DataTableColumn[]>(() => [
    { key: 'path', title: p.ui.t('assetEntryPath'), width: 240, minWidth: 120 },
    { key: 'size', title: p.ui.t('assetEntrySize'), width: 90, align: 'end' },
    { key: 'compressed', title: p.ui.t('assetEntryCompressedSize'), width: 100, align: 'end' }
  ])
  const archiveRows = computed(() =>
    p.preview.type === 'archive'
      ? p.preview.entries.map((row) => ({
          path: row.kind === 'directory' ? `${row.path}/` : row.path,
          size: formatBytes(row.size),
          compressed: row.compressedSize != null ? formatBytes(row.compressedSize) : '—'
        }))
      : []
  )

  return (
    <View class={p.compact ? '' : 'flex-1'} style={p.compact ? { maxHeight: 220 } : { flex: 1 }}>
      <Scroll style={{ flex: 1 }}>
        <View class="gap-2 p-3">
          <View class="gap-2 flex-row items-center">
            <Icon name={p.preview.type === 'archive' ? 'archive' : 'package'} size={15} tone="muted-foreground" />
            <Text class="text-foreground text-xs font-semibold flex-1" style={{ numberOfLines: 1 }}>
              {p.preview.format}
            </Text>
            <If when={p.preview.type === 'archive'}>
              <Text class="text-muted-foreground text-[11px]">
                {p.ui.fmt('status.archiveEntryCount', {
                  count: p.preview.type === 'archive' ? p.preview.totalEntries : 0
                })}
              </Text>
            </If>
          </View>

          <If when={(p.preview.warningCodes?.length ?? 0) > 0}>
            <View class="gap-1">
              <Each of={p.preview.warningCodes ?? []} key="index">
                {(code) => (
                  <View
                    class="px-2 py-1"
                    style={{
                      backgroundColor: token('orange'),
                      borderRadius: 3,
                      borderWidth: 1,
                      borderColor: token('border')
                    }}
                  >
                    <Text style={{ fontSize: 11, color: token('alert') }}>{warningText(code())}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>

          <If when={p.preview.facts.length > 0}>
            <View class="gap-1">
              <Each of={p.preview.facts} key={(fact) => fact.key}>
                {(fact) => (
                  <View
                    class="gap-2 py-1 flex-row items-center"
                    style={{ borderBottomWidth: 1, borderColor: token('lineSoft') }}
                  >
                    <Text class="text-muted-foreground text-[11px]" style={{ width: 132, numberOfLines: 1 }}>
                      {factLabel(fact().key)}
                    </Text>
                    <Text class="text-foreground text-xs flex-1" style={{ userSelect: 'text', numberOfLines: 2 }}>
                      {factValue(fact().key, fact().value)}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </If>

          <If when={p.preview.type === 'archive' && p.preview.entries.length > 0}>
            <View
              style={{ height: p.compact ? 140 : 260, borderWidth: 1, borderColor: token('border'), borderRadius: 3 }}
            >
              <DataTable
                data={archiveRows()}
                columns={archiveColumns()}
                rowHeight={24}
                headerHeight={26}
                fontSize={11}
                stripe
                rowSelectable={false}
                columnSelectable={false}
                style={{ flex: 1 }}
              />
            </View>
          </If>
          <If when={p.preview.type === 'archive' && p.preview.truncated}>
            <Text class="text-muted-foreground text-[11px]">
              {p.ui.fmt('status.archivePreviewTruncated', {
                shown: p.preview.type === 'archive' ? p.preview.entries.length : 0,
                total: p.preview.type === 'archive' ? p.preview.totalEntries : 0
              })}
            </Text>
          </If>
        </View>
      </Scroll>
    </View>
  )
}

function isStructuredPreview(details: unknown): details is StructuredAssetPreviewData {
  return (
    Boolean(details) &&
    typeof details === 'object' &&
    'type' in (details as Record<string, unknown>) &&
    'format' in (details as Record<string, unknown>) &&
    Array.isArray((details as { facts?: unknown }).facts)
  )
}

function AssetBody(p: { data: AssetData; ui: UI; fileName: string; csvFind?: CsvFindControl }) {
  // 音频与 3D 模型必须按实际 src / model ID keyed 挂载：当工作区刷新生成新的 Rust 模型句柄时，
  // 销毁旧组件触发 releaseModel / AudioPlayer.dispose，避免原生句柄泄漏并确保展示最新版本。
  return (
    <View class="flex-1">
      <Each of={p.data.audio ? [p.data.audio] : []} key={(src) => src}>
        {(src) => <AudioPreview ui={p.ui} src={src()} mime={p.data.mime} fileName={p.fileName} />}
      </Each>
      <If when={p.data.image}>
        {(src) => <Image src={src()} fadeDuration={0} style={{ flex: 1, objectFit: 'contain' }} />}
      </If>
      <Each of={p.data.model ? [p.data.model] : []} key={(id) => id}>
        {(model) => <ModelPreview ui={p.ui} model={model()} truncated={p.data.truncated} />}
      </Each>
      <If when={p.data.csv !== undefined}>
        <CsvPreview ui={p.ui} csv={p.data.csv ?? ''} find={p.csvFind} />
      </If>
      <If when={isStructuredPreview(p.data.details)}>
        <StructuredDetails
          ui={p.ui}
          preview={p.data.details as StructuredAssetPreviewData}
          fileName={p.fileName}
          compact={!!p.data.image}
        />
      </If>
      <If when={p.data.details && !isStructuredPreview(p.data.details)}>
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

export interface AssetSideResult {
  side: Side
  data?: AssetData
  error?: string
}

export interface AssetPairSnapshot {
  key: string
  before?: AssetSideResult
  after?: AssetSideResult
  standalone?: boolean
}

export function assetDataEquals(a?: AssetData, b?: AssetData): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (
    a.state !== b.state ||
    a.size !== b.size ||
    a.mime !== b.mime ||
    a.pages !== b.pages ||
    a.image !== b.image ||
    a.audio !== b.audio ||
    a.model !== b.model ||
    a.csv !== b.csv ||
    a.truncated !== b.truncated
  ) {
    return false
  }
  if (a.details === b.details) return true
  if (!a.details || !b.details) return false
  try {
    return JSON.stringify(a.details) === JSON.stringify(b.details)
  } catch {
    return false
  }
}

export function assetPairEquals(a?: AssetPairSnapshot, b?: AssetPairSnapshot): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.key === b.key &&
    a.standalone === b.standalone &&
    a.before?.error === b.before?.error &&
    a.after?.error === b.after?.error &&
    assetDataEquals(a.before?.data, b.before?.data) &&
    assetDataEquals(a.after?.data, b.after?.data)
  )
}

export async function loadAssetSide(
  ui: UI,
  side: Side,
  standalone: boolean,
  page: number,
  active: () => boolean
): Promise<AssetSideResult> {
  const o = ui.desk.options()
  const metadataOnly = standalone ? false : !o.binaryDiff
  try {
    const data = await ui.gateway.preview(
      ui.desk.root(),
      side.path,
      side.revision,
      metadataOnly,
      o.binaryLimit,
      page,
      active
    )
    return { side, data }
  } catch (err) {
    if (err instanceof SupersededTaskError) throw err
    return { side, error: failure(err) }
  }
}

export async function loadAssetPair(
  ui: UI,
  before: Side | undefined,
  after: Side | undefined,
  standalone: boolean,
  active: () => boolean
): Promise<AssetPairSnapshot> {
  const o = ui.desk.options()
  const metadataOnly = standalone ? false : !o.binaryDiff
  const key = JSON.stringify([ui.desk.root(), before ?? null, after ?? null, standalone, metadataOnly, o.binaryLimit])
  const [beforeRes, afterRes] = await Promise.all([
    before ? loadAssetSide(ui, before, standalone, 0, active) : Promise.resolve(undefined),
    after ? loadAssetSide(ui, after, standalone, 0, active) : Promise.resolve(undefined)
  ])
  return { key, before: beforeRes, after: afterRes, standalone }
}

function AssetSidePane(p: {
  ui: UI
  pairKey: string
  base: AssetSideResult
  label?: string
  standalone?: boolean
  noRightBorder?: boolean
  csvFind?: CsvFindControl
}) {
  const sideKey = computed(() => JSON.stringify([p.pairKey, p.base.side.path, p.base.side.revision ?? '']))
  // 工作区 PDF 刷新后需使页缓存失效，同时保持 sideKey 不变以留住用户当前翻到的页码。
  const workspaceVersion = computed(() =>
    p.base.side.revision ? '' : `${p.ui.desk.epoch()}|${p.base.data?.size ?? ''}|${p.base.data?.pages ?? ''}`
  )
  const pageState = signal<{ key: string; page: number } | null>(null)
  // 缓存最近浏览过的 PDF 页面（上限 6 页），前后翻页可瞬时命中无需重复光栅化。
  const pageCache = new Map<string, AssetSideResult>()
  cleanup(() => {
    pageCache.clear()
  })
  const page = computed(() => {
    const state = pageState()
    return state && state.key === sideKey() ? state.page : 0
  })
  // 首页直接复用已预加载的 base，仅在 PDF 翻到后续页时按需请求，翻页期间保留上一页画面。
  const pagedRequest = useRead(
    () => (page() > 0 ? `${sideKey()}|${workspaceVersion()}|${page()}` : null),
    async (cacheKey, active) => {
      const cached = pageCache.get(cacheKey)
      if (cached) {
        pageCache.delete(cacheKey)
        pageCache.set(cacheKey, cached)
        return cached
      }
      const loaded = await loadAssetSide(p.ui, p.base.side, Boolean(p.standalone), page(), active)
      if (!loaded.error && loaded.data) {
        pageCache.set(cacheKey, loaded)
        while (pageCache.size > 6) {
          const oldest = pageCache.keys().next().value
          if (oldest === undefined) break
          pageCache.delete(oldest)
        }
      }
      return loaded
    },
    {
      keepPreviousKey: () => sideKey(),
      equals: (prev, next) => prev.error === next.error && assetDataEquals(prev.data, next.data)
    }
  )
  const activeResult = computed(() => (page() === 0 ? p.base : (pagedRequest.value() ?? p.base)))
  const data = () => activeResult().data
  const error = () => activeResult().error
  const fileName = () => p.base.side.path.split('/').at(-1) ?? p.base.side.path
  const totalPages = () => data()?.pages ?? p.base.data?.pages ?? 1
  const currentPage = () => Math.min(page(), Math.max(0, totalPages() - 1))
  return (
    <View class={p.noRightBorder ? 'flex-1' : 'border-border flex-1 border-r'}>
      <If when={!p.standalone}>
        <View
          class="bg-card gap-2 px-2.5 flex-row items-center"
          style={{ height: 32, borderBottomWidth: 1, borderColor: token('border') }}
        >
          <Text class="text-foreground text-xs font-medium" style={{ flex: 1, numberOfLines: 1 }}>
            {p.label ?? data()?.mime ?? ''}
          </Text>
          <If when={data()}>
            {(d) => (
              <Text style={{ fontSize: 11, fontFamily: 'monospace', color: token('muted-foreground') }}>
                {formatBytes(d().size)}
              </Text>
            )}
          </If>
        </View>
      </If>
      <If when={error()}>
        {(code) => (
          <Note
            text={
              code() === 'pdf_password_protected'
                ? p.ui.t('pdfPasswordProtectedInlinePreview_0be1')
                : p.ui.word('unavailable')
            }
          />
        )}
      </If>
      <If when={!error() ? data() : null}>
        {(value) => (
          <View class="flex-1">
            <AssetBody ui={p.ui} data={value()} fileName={fileName()} csvFind={p.csvFind} />
            <If when={totalPages() > 1}>
              <View class="gap-1 px-2 py-1 flex-row items-center">
                <Action
                  id="previous-page"
                  label="‹"
                  hint={p.ui.word('previous')}
                  disabled={currentPage() === 0}
                  onPress={() => pageState.set({ key: sideKey(), page: Math.max(0, currentPage() - 1) })}
                />
                <Text class="text-foreground text-xs">{currentPage() + 1 + ' / ' + totalPages()}</Text>
                <Action
                  id="next-page"
                  label="›"
                  hint={p.ui.word('next')}
                  disabled={currentPage() + 1 >= totalPages()}
                  onPress={() => pageState.set({ key: sideKey(), page: Math.min(totalPages() - 1, currentPage() + 1) })}
                />
              </View>
            </If>
          </View>
        )}
      </If>
    </View>
  )
}

/** 任一侧超限、不支持或关闭二进制 Diff 时展示与 Tauri 对齐的居中大小变化对比卡片。 */
function SizeOnlyCard(p: {
  ui: UI
  reason: 'tooLarge' | 'unsupported' | 'metadataOnly'
  beforeSize?: number
  afterSize?: number
  standalone?: boolean
}) {
  const title = () =>
    p.reason === 'tooLarge'
      ? p.ui.t('binaryPreviewSizeOnly')
      : p.reason === 'metadataOnly'
        ? p.ui.t('binaryDiffHidden')
        : p.ui.t('binaryPreviewUnsupportedSizeOnly')
  const hint = () =>
    p.reason === 'tooLarge'
      ? p.ui.t('binaryPreviewSizeOnlyHint')
      : p.reason === 'metadataOnly'
        ? p.ui.t('binaryPreviewMetadataOnlyHint')
        : p.ui.t('binaryPreviewUnsupportedSizeOnlyHint')
  const delta = () => {
    if (p.beforeSize === undefined && p.afterSize === undefined) return null
    return (p.afterSize ?? 0) - (p.beforeSize ?? 0)
  }
  return (
    <View class="p-6 flex-1 items-center justify-center">
      <View
        class="gap-2 p-4"
        style={{
          width: 380,
          maxWidth: 440,
          backgroundColor: token('card'),
          borderWidth: 1,
          borderColor: token('border'),
          borderRadius: 6
        }}
      >
        <View class="gap-2 flex-row items-center">
          <Icon
            name={p.reason === 'tooLarge' ? 'triangle-alert' : 'file'}
            size={16}
            tone={p.reason === 'tooLarge' ? 'alert' : 'muted-foreground'}
          />
          <Text class="text-foreground text-sm font-semibold">{title()}</Text>
        </View>
        <Text class="text-muted-foreground text-xs">{hint()}</Text>
        <View class="gap-3 pt-2 flex-row items-center" style={{ borderTopWidth: 1, borderColor: token('lineSoft') }}>
          <If when={!p.standalone}>
            <View class="flex-1">
              <Text class="text-muted-foreground text-[10px]">{p.ui.word('before')}</Text>
              <Text class="text-foreground text-xs font-semibold">
                {p.beforeSize !== undefined ? formatBytes(p.beforeSize) : '—'}
              </Text>
            </View>
            <Text class="text-muted-foreground text-xs">{'→'}</Text>
          </If>
          <View class="flex-1">
            <Text class="text-muted-foreground text-[10px]">
              {p.standalone ? p.ui.t('assetMetadataFileSize') : p.ui.word('after')}
            </Text>
            <Text class="text-foreground text-xs font-semibold">
              {p.afterSize !== undefined ? formatBytes(p.afterSize) : '—'}
            </Text>
          </View>
          <If when={!p.standalone && delta() !== null}>
            <View>
              <Text class="text-muted-foreground text-[10px]">{p.ui.t('fileSizeChange')}</Text>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '600',
                  color: token(delta()! > 0 ? 'plusInk' : delta()! < 0 ? 'minusInk' : 'muted-foreground')
                }}
              >
                {(delta()! > 0 ? '+' : delta()! < 0 ? '−' : '') + formatBytes(Math.abs(delta()!))}
              </Text>
            </View>
          </If>
        </View>
      </View>
    </View>
  )
}

export function AssetComparison(p: {
  ui: UI
  before?: Side
  after?: Side
  standalone?: boolean
  /** 若外层已与文件标题一起原子预加载，直接复用首帧快照避免重复读取。 */
  preloaded?: AssetPairSnapshot | null
}) {
  // 不可变历史修订（两边均带 revision 或仅单侧带 revision）不随工作区 epoch 重复解码。
  const request = useRead(
    () => {
      if (p.preloaded !== undefined) return null
      if (!p.before && !p.after) return null
      const o = p.ui.desk.options()
      const metadataOnly = p.standalone ? false : !o.binaryDiff
      const watchEpoch = (p.before && !p.before.revision) || (p.after && !p.after.revision)
      return JSON.stringify([
        p.ui.desk.root(),
        p.before ?? null,
        p.after ?? null,
        Boolean(p.standalone),
        metadataOnly,
        o.binaryLimit,
        watchEpoch ? p.ui.desk.epoch() : 0
      ])
    },
    (_, active) => loadAssetPair(p.ui, p.before, p.after, Boolean(p.standalone), active),
    {
      keepPreviousKey: () => p.ui.desk.root(),
      equals: assetPairEquals
    }
  )

  const snapshot = computed(() => (p.preloaded !== undefined ? p.preloaded : (request.value() ?? null)))
  const csvFindOpen = signal(false)
  const csvFocusSide = signal<'before' | 'after'>('after')
  const beforeCsvFocus = signal(0)
  const afterCsvFocus = signal(0)
  let beforeCsvNav: { next: () => void; previous: () => void } | null = null
  let afterCsvNav: { next: () => void; previous: () => void } | null = null

  const hasBeforeCsv = computed(() => snapshot()?.before?.data?.csv !== undefined)
  const hasAfterCsv = computed(() => snapshot()?.after?.data?.csv !== undefined)
  const hasBothCsv = computed(() => hasBeforeCsv() && hasAfterCsv())
  const hasAnyCsv = computed(() => hasBeforeCsv() || hasAfterCsv())

  effect(() => {
    const hasAny = hasAnyCsv()
    const hasBefore = hasBeforeCsv()
    const hasAfter = hasAfterCsv()
    if (!hasAny) {
      queueMicrotask(() => {
        if (!hasAnyCsv() && csvFindOpen()) csvFindOpen.set(false)
      })
      return
    }
    if ((!hasBefore && hasAfter) || (hasBefore && !hasAfter)) {
      const only = hasAfter ? 'after' : 'before'
      queueMicrotask(() => {
        if (csvFocusSide() !== only) csvFocusSide.set(only)
      })
    }
    const handle: PreviewFindHandle = {
      open: (target) => {
        csvFindOpen.set(true)
        const preferred =
          target === 'old'
            ? hasBeforeCsv()
              ? 'before'
              : 'after'
            : target === 'new'
              ? hasAfterCsv()
                ? 'after'
                : 'before'
              : hasBothCsv()
                ? csvFocusSide()
                : hasAfterCsv()
                  ? 'after'
                  : 'before'
        csvFocusSide.set(preferred)
        if (preferred === 'before') beforeCsvFocus.update((n) => n + 1)
        else afterCsvFocus.update((n) => n + 1)
      },
      close: () => csvFindOpen.set(false),
      isOpen: () => csvFindOpen(),
      findNext: () => (csvFocusSide() === 'before' ? beforeCsvNav?.next() : afterCsvNav?.next()),
      findPrevious: () => (csvFocusSide() === 'before' ? beforeCsvNav?.previous() : afterCsvNav?.previous())
    }
    const unregister = p.ui.desk.registerPreviewFind(handle)
    return () => unregister()
  })

  const beforeCsvFind: CsvFindControl = {
    open: () => csvFindOpen(),
    close: () => csvFindOpen.set(false),
    focusToken: () => beforeCsvFocus(),
    get sideLabel() {
      return hasBothCsv() ? p.ui.t('findSideBefore') : undefined
    },
    get compact() {
      return hasBothCsv()
    },
    onFocus: () => csvFocusSide.set('before'),
    testID: 'csv-find-old',
    registerNav: (nav) => {
      beforeCsvNav = nav
    }
  }
  const afterCsvFind: CsvFindControl = {
    open: () => csvFindOpen(),
    close: () => csvFindOpen.set(false),
    focusToken: () => afterCsvFocus(),
    get sideLabel() {
      return hasBothCsv() ? p.ui.t('findSideAfter') : undefined
    },
    get compact() {
      return hasBothCsv()
    },
    onFocus: () => csvFocusSide.set('after'),
    testID: 'csv-find-new',
    registerNav: (nav) => {
      afterCsvNav = nav
    }
  }

  const summarize = (res?: AssetSideResult) => {
    const d = res?.data
    if (!d) return undefined
    return {
      size: d.size,
      state: d.state,
      hasBody: Boolean(d.audio || d.image || d.model || d.csv !== undefined || d.details)
    }
  }

  const fallbackReason = computed<'tooLarge' | 'unsupported' | 'metadataOnly' | null>(() => {
    const current = snapshot()
    if (!current) return null
    const items = [summarize(current.before), summarize(current.after)].filter(
      (x): x is { size: number; state: AssetData['state']; hasBody: boolean } => x !== undefined
    )
    if (!items.length) return null
    // 若任一侧已有可展示内容（如缩略图或结构化详情），保留完整双栏对比；否则使用居中摘要卡。
    if (items.some((item) => item.hasBody)) return null
    if (items.some((item) => item.state === 'metadataOnly')) return 'metadataOnly'
    if (items.some((item) => item.state === 'tooLarge')) return 'tooLarge'
    if (items.some((item) => item.state === 'unsupported')) return 'unsupported'
    return null
  })

  return (
    <If when={snapshot()} else={<View class="flex-1" />}>
      {(current) => (
        <View class="flex-1">
          <If when={fallbackReason()}>
            {(reason) => (
              <SizeOnlyCard
                ui={p.ui}
                reason={reason()}
                beforeSize={current().before?.data?.size}
                afterSize={current().after?.data?.size}
                standalone={current().standalone}
              />
            )}
          </If>
          <If when={!fallbackReason()}>
            <View class="flex-1 flex-row">
              <If when={current().before}>
                {(before) => (
                  <AssetSidePane
                    ui={p.ui}
                    pairKey={current().key}
                    base={before()}
                    label={p.ui.word('before')}
                    noRightBorder={!current().after}
                    csvFind={beforeCsvFind}
                  />
                )}
              </If>
              <If when={current().after}>
                {(after) => (
                  <AssetSidePane
                    ui={p.ui}
                    pairKey={current().key}
                    base={after()}
                    label={current().standalone ? undefined : p.ui.word('after')}
                    standalone={current().standalone}
                    noRightBorder
                    csvFind={afterCsvFind}
                  />
                )}
              </If>
            </View>
          </If>
        </View>
      )}
    </If>
  )
}

export interface FullFileDiffSource {
  oldText: string
  newText: string
}

export interface TextPatchNavigationState {
  /** 当前最贴合视口或最近一次跳转的 1-based 差异块序号（无差异时为 0）。 */
  current: number
  /** 当前文本差异的总差异块数。 */
  total: number
}

export interface TextPatchNavigationHandle {
  previous: () => void
  next: () => void
  /** 直接读取响应式差异块进度，避免通过 effect 同步信号导致二次图计算。 */
  state: () => TextPatchNavigationState
}

/** 变更标题栏共用的“上一个 / 下一个差异”导航控件，保持中性工业桌面风格。 */
export function DiffHunkNavigator(p: { ui: UI; handle: TextPatchNavigationHandle | null }) {
  const nav = () => p.handle?.state() ?? null
  const total = () => nav()?.total ?? 0
  const current = () => nav()?.current ?? 0
  const disabled = () => !p.handle || total() === 0
  return (
    <View class="gap-1 flex-row items-center">
      <If when={total() > 0}>
        <Text
          testID="diff-hunk-counter"
          style={{
            fontSize: 10,
            color: token('muted-foreground'),
            fontFamily: 'monospace',
            paddingHorizontal: 3
          }}
        >
          {`${Math.max(1, current())} / ${total()}`}
        </Text>
      </If>
      <Tool
        id="diff-prev-hunk"
        icon="arrow-up"
        size={13}
        width={24}
        height={24}
        outline
        disabled={disabled()}
        label={p.ui.t('diffPreviousChange')}
        onPress={() => p.handle?.previous()}
      />
      <Tool
        id="diff-next-hunk"
        icon="arrow-down"
        size={13}
        width={24}
        height={24}
        outline
        disabled={disabled()}
        label={p.ui.t('diffNextChange')}
        onPress={() => p.handle?.next()}
      />
    </View>
  )
}

/**
 * 虚拟化文本差异渲染器，对齐 Tauri `TextDiffView`：
 * - 接入 Rust TextMate 语法高亮与 16 套内置/自定义配色方案；
 * - 支持展开全文（按需加载真实前后正文，失败时保留部分 patch 视图并提示）；
 * - 启用 `inline="wordAlt"`、`softWrap`、交互式 `renderSeparator` 与 `onStatsChange`。
 */
/** 剥离/解码补丁头路径已统一收口到 shared/portable/textSearch.ts 的 `extractPatchHeaderPath`。 */

export function formatExpandFullFileError(ui: UI, err: unknown): string {
  const code = failure(err)
  if (code === 'revision_text_file_missing') return ui.t('revisionTextFileMissing')
  if (code === 'revision_text_too_large') return ui.t('revisionTextTooLarge')
  if (code === 'revision_text_decode_failed') return ui.t('revisionTextDecodeFailed')
  return ui.word('unavailable')
}

export function TextPatch(p: {
  ui: UI
  patch: string
  /** 并行加载全文与补丁时标记补丁仍在途，避免全文失败回退补丁的瞬间误显“无差异”。 */
  patchLoading?: boolean
  path?: string
  contextKey?: string
  /** 仅工作区 Diff 需要随 epoch 刷新展开全文；不可变历史修订设为 false 避免后台轮询重读。 */
  watchEpoch?: boolean
  loadFullFiles?: () => Promise<FullFileDiffSource>
  /** 若外层已原子加载前后全文（含失败回退信息），直接复用而不在内部重复读取。 */
  preloadedFull?: { value?: FullFileDiffSource; error?: string } | null
  /** 若一侧无文件（如新增或删除），双栏模式下自动回退为单栏展示且不改动用户偏好。 */
  singleSided?: boolean
  /** 手动开启 Markdown 渲染模式（默认关闭，仅对 Markdown 文件生效）。 */
  markdownRendered?: boolean
  /** 新增或删除文件时直接单栏渲染对应一侧正文。 */
  diffAction?: 'added' | 'deleted'
  /** 通知外层当前是否实际渲染 Markdown（加载失败回退原始 diff 时为 false）。 */
  onMarkdownShowingChange?: (showing: boolean) => void
  onStats?: (stats: { additions: number; deletions: number }) => void
  onNavigationReady?: (handle: TextPatchNavigationHandle | null) => void
}) {
  const diffRef = signal<DiffViewRef | null>(null)
  const fullFiles = signal<{ key: string; fileKey: string; value?: FullFileDiffSource; error?: string } | null>(null)
  const highlight = signal<{ key: string; schemeKey: string; output: NativeHighlightOutput | null } | null>(null)
  const patchFileKey = signal<string | null>(null)
  const hunkBounds = signal<DiffHunkBounds[]>([])
  const hunks = signal<DiffHunk[]>([])
  const diffStats = signal<DiffStats | null>(null)
  // 将视口尺寸与滚动偏移拆成两个独立信号：滚动/拖拽期间只动滑块 top，不重算全部差异格子或重绘 Canvas。
  const layoutMetrics = signal({ contentHeight: 0, viewportHeight: 0 })
  const scrollY = signal(0)
  const rulerHeight = signal(0)
  const hoveredRuler = signal<{ key: string; y: number } | null>(null)
  const activeHunk = signal<{ key: string; index: number } | null>(null)
  const dragActiveKey = signal<string | null>(null)
  const dragThumbTop = signal<number | null>(null)
  let dragMeta: {
    key: string
    startPageY: number
    startThumbTop: number
    thumbHeight: number
    trackHeight: number
  } | null = null
  let lastSentDragScrollY = 0
  let pendingDragScrollY: number | null = null
  let dragRafId: number | null = null

  const cleanPath = computed(() => normalizePatchPath(p.path ?? ''))
  const hasPreloadedFull = computed(() => p.preloadedFull !== undefined && p.preloadedFull !== null)
  const wantExpand = computed(() => !!p.ui.desk.options().expandFullFile && (hasPreloadedFull() || !!p.loadFullFiles))
  const wantMarkdown = computed(() =>
    Boolean(p.markdownRendered && isMarkdownFilePath(cleanPath()) && (hasPreloadedFull() || !!p.loadFullFiles))
  )
  const wantFull = computed(() => wantExpand() || wantMarkdown())
  const contextLines = computed(() => p.ui.desk.options().contextLines)
  const singleSided = computed(() => {
    if (p.singleSided !== undefined) return p.singleSided
    if (!p.patch) return false
    return /^---\s+\/dev\/null$/m.test(p.patch) || /^\+\+\+\s+\/dev\/null$/m.test(p.patch)
  })
  const layoutMode = computed<'split' | 'unified'>(() =>
    p.ui.state().prefs.split && !singleSided() ? 'split' : 'unified'
  )
  const fileKey = computed(() => JSON.stringify([cleanPath(), p.contextKey ?? '']))
  const patchSig = computed(() => textSignature(p.patch))
  // 全文加载仅依赖文件身份与工作区版本，不绑定 patchSig，避免调整上下文行数或补丁晚到时重复读取全文。
  const loadKey = computed(() => JSON.stringify([fileKey(), wantFull(), p.watchEpoch ? p.ui.desk.epoch() : 0]))

  let fullTicket = 0
  effect(() => {
    if (hasPreloadedFull()) return
    const key = loadKey()
    const currentFileKey = fileKey()
    const loader = p.loadFullFiles
    if (!wantFull() || !loader) {
      let disposed = false
      queueMicrotask(() => {
        if (!disposed && !wantFull() && fullFiles() !== null) fullFiles.set(null)
      })
      return () => {
        disposed = true
      }
    }
    let disposed = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const current = ++fullTicket
    let retries = 0
    const startLoad = () => {
      if (disposed || current !== fullTicket) return
      void loader().then(
        (value) => {
          if (disposed || current !== fullTicket) return
          const prev = fullFiles()
          if (
            prev &&
            prev.fileKey === currentFileKey &&
            prev.value &&
            prev.value.oldText === value.oldText &&
            prev.value.newText === value.newText
          ) {
            fullFiles.set({ key, fileKey: currentFileKey, value: prev.value })
            return
          }
          fullFiles.set({ key, fileKey: currentFileKey, value })
        },
        (err) => {
          if (disposed || current !== fullTicket) return
          // 同通道后台读取抢占时短暂重试，避免一直停留在空白等待态；仍被淘汰则回退到补丁并展示原因。
          if ((err instanceof SupersededTaskError || failure(err) === 'heavy_read_superseded') && retries < 2) {
            retries += 1
            retryTimer = setTimeout(startLoad, 120)
            return
          }
          fullFiles.set({ key, fileKey: currentFileKey, error: formatExpandFullFileError(p.ui, err) })
        }
      )
    }
    // 在微任务中发起读取，避免 loadFullFiles 内部访问的外层载荷信号把 patchSig 变更绑进全文重载。
    queueMicrotask(startLoad)
    return () => {
      disposed = true
      if (retryTimer !== undefined) clearTimeout(retryTimer)
    }
  })

  const activeFull = computed(() => {
    if (hasPreloadedFull()) return p.preloadedFull ?? null
    if (!wantFull()) return null
    const loaded = fullFiles()
    if (!loaded) return null
    if (loaded.key === loadKey()) return loaded
    // 刷新或切文件加载期间保留上一份全文对照，避免闪烁退回“正在读取...”或折叠补丁。
    if (loaded.value && !loaded.error) return loaded
    return null
  })
  const markdownFull = computed<FullFileDiffSource | null>(() => {
    if (!wantMarkdown()) return null
    if (hasPreloadedFull()) return p.preloadedFull?.value ?? null
    const loaded = fullFiles()
    // Markdown 渲染严格匹配当前文件键，避免切文件加载期间将上一份文档渲染到新标题下。
    if (!loaded || loaded.fileKey !== fileKey()) return null
    return loaded.value ?? null
  })
  const showingMarkdown = computed(() => Boolean(wantMarkdown() && markdownFull()))
  effect(() => {
    p.onMarkdownShowingChange?.(showingMarkdown())
  })
  cleanup(() => {
    p.onMarkdownShowingChange?.(false)
  })
  /** 展开全文或渲染 Markdown 首次加载期间等待对应全文就绪，避免先闪出折叠补丁或上一文件正文。 */
  const waitingForFull = computed(() => {
    if (hasPreloadedFull()) return false
    if (wantMarkdown()) {
      const loaded = fullFiles()
      const currentFailed = Boolean(loaded && loaded.fileKey === fileKey() && loaded.error)
      return !markdownFull() && !currentFailed
    }
    return wantExpand() && !activeFull()
  })

  const ignoreAnyWhitespace = computed(() => {
    const o = p.ui.desk.options()
    return (o.ignoreWhitespaceEol ?? o.ignoreWhitespace) || (o.ignoreWhitespaceInline ?? o.ignoreWhitespace)
  })

  // 配色面板身份与具体文件路径解耦，在非默认主题下切换文件时不闪回默认背景色。
  const schemeKey = computed(() =>
    JSON.stringify([
      p.ui.colorSchemes.activeSchemeId(),
      p.ui.colorSchemes.resolvedAppearance(),
      p.ui.colorSchemes.revision()
    ])
  )

  const hlKey = computed(() => {
    const full = activeFull()?.value
    return JSON.stringify([
      cleanPath(),
      schemeKey(),
      p.contextKey ?? '',
      full ? `full:${textSignature(full.oldText)}:${textSignature(full.newText)}` : `patch:${patchSig()}`
    ])
  })

  let hlTicket = 0
  effect(() => {
    if (waitingForFull() || showingMarkdown()) return
    const key = hlKey()
    const currentSchemeKey = schemeKey()
    const path = cleanPath()
    const schemeId = p.ui.colorSchemes.activeSchemeId()
    const appearance = p.ui.colorSchemes.resolvedAppearance()
    const full = activeFull()?.value
    const patchText = p.patch
    if (!patchText && !full) return
    const input = full ? { oldText: full.oldText, newText: full.newText } : { patch: patchText }
    if (p.ui.gateway.peekHighlightDiff(path, schemeId, appearance, input) !== undefined) {
      ++hlTicket
      return
    }
    let disposed = false
    const current = ++hlTicket
    void p.ui.gateway.highlightDiff(path, schemeId, appearance, input).then((output) => {
      if (!disposed && current === hlTicket) highlight.set({ key, schemeKey: currentSchemeKey, output })
    })
    return () => {
      disposed = true
    }
  })

  const headerFileKey = computed(() => (activeFull()?.value ? null : extractPatchHeaderPath(p.patch)))

  // 仅当 patch 头部无法直接提取路径时，再异步向 DiffView 询问识别到的 file.path，并先清掉上一文件的旧键。
  effect(() => {
    const ref = diffRef()
    const patchText = p.patch
    if (!ref || !patchText || activeFull()?.value || showingMarkdown()) return
    const fallback = headerFileKey()
    if (fallback) {
      if (patchFileKey() !== fallback) patchFileKey.set(fallback)
      return
    }
    if (patchFileKey() !== null) patchFileKey.set(null)
    let disposed = false
    void ref.files().then((list) => {
      if (!disposed) patchFileKey.set(list[0]?.path ?? null)
    })
    return () => {
      disposed = true
    }
  })

  const activeHighlight = computed(() => {
    const full = activeFull()?.value
    if (!p.patch && !full) return null
    const cached = p.ui.gateway.peekHighlightDiff(
      cleanPath(),
      p.ui.colorSchemes.activeSchemeId(),
      p.ui.colorSchemes.resolvedAppearance(),
      full ? { oldText: full.oldText, newText: full.newText } : { patch: p.patch }
    )
    if (cached !== undefined) return cached
    const state = highlight()
    return state && state.key === hlKey() ? state.output : null
  })
  // 切换文件或同文件正文刚更新、新高亮尚在计算期间，继续保持同配色方案面板，避免背景色与行号栏闪回默认主题。
  const activePalette = computed(() => {
    const exact = activeHighlight()
    if (exact) return exact.palette
    const state = highlight()
    if (state && state.schemeKey === schemeKey() && state.output) return state.output.palette
    return p.ui.gateway.peekThemePalette(p.ui.colorSchemes.activeSchemeId(), p.ui.colorSchemes.resolvedAppearance())
  })
  const findOpen = signal(false)
  const activeFindSide = signal<'old' | 'new'>('new')
  const oldQuery = signal('')
  const oldCase = signal(false)
  const oldMatchIdx = signal(-1)
  const oldFocusToken = signal(0)
  const newQuery = signal('')
  const newCase = signal(false)
  const newMatchIdx = signal(-1)
  const newFocusToken = signal(0)
  const unifiedQuery = signal('')
  const unifiedCase = signal(false)
  const unifiedMatchIdx = signal(-1)
  const unifiedFocusToken = signal(0)

  const EMPTY_DIFF_SEARCH: DiffSearchResult = { matches: [], truncated: false }
  const parsedPatchSearchLines = computed(() =>
    !findOpen() || activeFull()?.value ? null : parsePatchSearchLines(p.patch)
  )
  const oldSearchLines = computed(() => {
    if (!findOpen() || layoutMode() !== 'split') return []
    const full = activeFull()?.value
    return full ? buildSideSearchLines('old', full.oldText) : (parsedPatchSearchLines()?.oldLines ?? [])
  })
  const newSearchLines = computed(() => {
    if (!findOpen() || layoutMode() !== 'split') return []
    const full = activeFull()?.value
    return full ? buildSideSearchLines('new', full.newText) : (parsedPatchSearchLines()?.newLines ?? [])
  })
  const unifiedSearchLines = computed(() => {
    if (!findOpen() || layoutMode() !== 'unified') return []
    const full = activeFull()?.value
    return full
      ? buildFullFileUnifiedSearchLines(full.oldText, full.newText, ignoreAnyWhitespace())
      : (parsedPatchSearchLines()?.unifiedLines ?? [])
  })

  const oldSearchResult = computed(() =>
    findOpen() && layoutMode() === 'split' && oldQuery()
      ? searchDiffLines(oldSearchLines(), oldQuery(), { caseSensitive: oldCase() })
      : EMPTY_DIFF_SEARCH
  )
  const newSearchResult = computed(() =>
    findOpen() && layoutMode() === 'split' && newQuery()
      ? searchDiffLines(newSearchLines(), newQuery(), { caseSensitive: newCase() })
      : EMPTY_DIFF_SEARCH
  )
  const unifiedSearchResult = computed(() =>
    findOpen() && layoutMode() === 'unified' && unifiedQuery()
      ? searchDiffLines(unifiedSearchLines(), unifiedQuery(), { caseSensitive: unifiedCase() })
      : EMPTY_DIFF_SEARCH
  )

  const clampIdx = (idx: number, total: number) => (total === 0 ? -1 : idx >= 0 && idx < total ? idx : 0)
  const oldActiveIdx = computed(() => clampIdx(oldMatchIdx(), oldSearchResult().matches.length))
  const newActiveIdx = computed(() => clampIdx(newMatchIdx(), newSearchResult().matches.length))
  const unifiedActiveIdx = computed(() => clampIdx(unifiedMatchIdx(), unifiedSearchResult().matches.length))

  // 在单栏与双栏之间切换时同步最近编辑的关键字，并重置匹配游标避免落到旧文件/旧布局索引。
  let lastSearchLayout: 'split' | 'unified' = layoutMode()
  let lastSearchFileKey = fileKey()
  let unifiedDirty = false
  let splitDirty = false
  effect(() => {
    const curFile = fileKey()
    if (curFile !== lastSearchFileKey) {
      lastSearchFileKey = curFile
      queueMicrotask(() => {
        if (fileKey() !== curFile) return
        oldMatchIdx.set(0)
        newMatchIdx.set(0)
        unifiedMatchIdx.set(0)
      })
    }
  })
  effect(() => {
    const mode = layoutMode()
    if (mode === lastSearchLayout) return
    const prevMode = lastSearchLayout
    lastSearchLayout = mode
    if (mode === 'split' && prevMode === 'unified') {
      if ((unifiedDirty || (!oldQuery() && !newQuery())) && unifiedQuery()) {
        oldQuery.set(unifiedQuery())
        newQuery.set(unifiedQuery())
        oldCase.set(unifiedCase())
        newCase.set(unifiedCase())
      }
      unifiedDirty = false
      oldMatchIdx.set(0)
      newMatchIdx.set(0)
    } else if (mode === 'unified' && prevMode === 'split') {
      if (splitDirty || !unifiedQuery()) {
        const preferred = activeFindSide() === 'old' ? oldQuery() : newQuery()
        const fallback = activeFindSide() === 'old' ? newQuery() : oldQuery()
        if (preferred) {
          unifiedQuery.set(preferred)
          unifiedCase.set(activeFindSide() === 'old' ? oldCase() : newCase())
        } else if (fallback) {
          unifiedQuery.set(fallback)
          unifiedCase.set(activeFindSide() === 'old' ? newCase() : oldCase())
        }
      }
      splitDirty = false
      unifiedMatchIdx.set(0)
    }
  })

  function revealDiffMatch(match: DiffSearchMatch | undefined) {
    const ref = diffRef()
    if (!ref || !match) return
    const path = activeFull()?.value ? undefined : (headerFileKey() ?? patchFileKey() ?? undefined)
    if (!activeFull()?.value && !path) return
    ref.revealLine(match.side, match.line, {
      ...(path ? { path } : {}),
      vertical: 'center',
      animated: false
    })
  }
  function stepSide(side: 'old' | 'new', direction: 'next' | 'previous') {
    const matches = side === 'old' ? oldSearchResult().matches : newSearchResult().matches
    if (!matches.length) return
    const current = side === 'old' ? oldActiveIdx() : newActiveIdx()
    const nextIdx = stepSearchIndex(current, matches.length, direction)
    if (side === 'old') oldMatchIdx.set(nextIdx)
    else newMatchIdx.set(nextIdx)
    revealDiffMatch(matches[nextIdx])
  }
  function stepUnified(direction: 'next' | 'previous') {
    const matches = unifiedSearchResult().matches
    if (!matches.length) return
    const nextIdx = stepSearchIndex(unifiedActiveIdx(), matches.length, direction)
    unifiedMatchIdx.set(nextIdx)
    revealDiffMatch(matches[nextIdx])
  }
  function applyOldQuery(next: string) {
    splitDirty = true
    oldQuery.set(next)
    const matches = oldSearchResult().matches
    oldMatchIdx.set(next && matches.length ? 0 : -1)
    if (next && matches.length) revealDiffMatch(matches[0])
  }
  function applyNewQuery(next: string) {
    splitDirty = true
    newQuery.set(next)
    const matches = newSearchResult().matches
    newMatchIdx.set(next && matches.length ? 0 : -1)
    if (next && matches.length) revealDiffMatch(matches[0])
  }
  function applyUnifiedQuery(next: string) {
    unifiedDirty = true
    unifiedQuery.set(next)
    const matches = unifiedSearchResult().matches
    unifiedMatchIdx.set(next && matches.length ? 0 : -1)
    if (next && matches.length) revealDiffMatch(matches[0])
  }
  function applyOldCase(next: boolean) {
    splitDirty = true
    oldCase.set(next)
    const matches = oldSearchResult().matches
    oldMatchIdx.set(matches.length ? 0 : -1)
    if (matches.length) revealDiffMatch(matches[0])
  }
  function applyNewCase(next: boolean) {
    splitDirty = true
    newCase.set(next)
    const matches = newSearchResult().matches
    newMatchIdx.set(matches.length ? 0 : -1)
    if (matches.length) revealDiffMatch(matches[0])
  }
  function applyUnifiedCase(next: boolean) {
    unifiedDirty = true
    unifiedCase.set(next)
    const matches = unifiedSearchResult().matches
    unifiedMatchIdx.set(matches.length ? 0 : -1)
    if (matches.length) revealDiffMatch(matches[0])
  }

  const hasDiffContent = computed(
    () => !waitingForFull() && !showingMarkdown() && Boolean(p.patch || activeFull()?.value)
  )
  effect(() => {
    if (!hasDiffContent()) return
    const handle: PreviewFindHandle = {
      open: (target) => {
        findOpen.set(true)
        if (layoutMode() === 'split') {
          const side = target ?? activeFindSide()
          activeFindSide.set(side)
          if (side === 'old') oldFocusToken.update((n) => n + 1)
          else newFocusToken.update((n) => n + 1)
        } else {
          unifiedFocusToken.update((n) => n + 1)
        }
      },
      close: () => findOpen.set(false),
      isOpen: () => findOpen(),
      findNext: () => {
        if (layoutMode() === 'split') stepSide(activeFindSide(), 'next')
        else stepUnified('next')
      },
      findPrevious: () => {
        if (layoutMode() === 'split') stepSide(activeFindSide(), 'previous')
        else stepUnified('previous')
      }
    }
    const unregister = p.ui.desk.registerPreviewFind(handle)
    return () => unregister()
  })

  const searchDecorations = computed<DiffDecoration[]>(() => {
    if (!findOpen()) return []
    const patchPath = activeFull()?.value ? null : (headerFileKey() ?? patchFileKey())
    const out: DiffDecoration[] = []
    const pushFor = (matches: readonly DiffSearchMatch[], activeIdx: number) => {
      if (!matches.length) return
      for (const i of pickVisibleSearchIndices(matches.length, activeIdx)) {
        const m = matches[i]!
        const entry: DiffDecoration = {
          side: m.side,
          range: { start: { line: m.line, column: m.startCol }, end: { line: m.line, column: m.endCol } },
          style: { backgroundColor: i === activeIdx ? FIND_CURRENT_MATCH_BG : FIND_MATCH_BG }
        }
        if (patchPath) entry.path = patchPath
        out.push(entry)
      }
    }
    if (layoutMode() === 'split') {
      pushFor(oldSearchResult().matches, oldActiveIdx())
      pushFor(newSearchResult().matches, newActiveIdx())
    } else {
      pushFor(unifiedSearchResult().matches, unifiedActiveIdx())
    }
    return out
  })
  const decorations = computed(() => {
    const base = spansToDiffDecorations(
      activeHighlight(),
      activeFull()?.value ? null : (headerFileKey() ?? patchFileKey())
    )
    const search = searchDecorations()
    return search.length ? [...base, ...search] : base
  })
  const styles = computed(() => buildDiffViewStyles(activePalette()))

  const overviewContentKey = computed(() => {
    const full = activeFull()?.value
    return JSON.stringify([
      fileKey(),
      full ? `full:${textSignature(full.oldText)}:${textSignature(full.newText)}` : `patch:${patchSig()}`,
      layoutMode(),
      contextLines(),
      ignoreAnyWhitespace()
    ])
  })

  let hunkTicket = 0
  let hunksStale = true
  let syncStatsRafId: number | null = null
  let lastResetFileKey = ''
  function cancelSyncStatsFrame() {
    if (syncStatsRafId !== null) {
      cancelAnimationFrame(syncStatsRafId)
      syncStatsRafId = null
    }
  }
  function refreshHunks(ref = diffRef()) {
    if (!ref) return
    const current = ++hunkTicket
    void ref.hunks().then(
      (list) => {
        if (current === hunkTicket) {
          hunksStale = false
          hunks.set(list)
        }
      },
      () => {
        // DiffView 卸载或重建期间忽略陈旧的异步 hunk 查询。
      }
    )
  }

  // 切换到不同文件时取消残留拖拽帧并重置垂直滚动条至顶部；同文件刷新保留当前阅读位置。
  effect(() => {
    const currentFile = fileKey()
    const ref = diffRef()
    if (!ref) return
    if (lastResetFileKey && lastResetFileKey !== currentFile) {
      cancelPendingDragFrame()
      dragMeta = null
      lastSentDragScrollY = 0
      ref.setScrollOffset({ x: 0, y: 0 })
      queueMicrotask(() => {
        if (fileKey() === currentFile) {
          scrollY.set(0)
          if (dragThumbTop() !== null) dragThumbTop.set(null)
          if (dragActiveKey() !== null) dragActiveKey.set(null)
        }
      })
    }
    lastResetFileKey = currentFile
  })

  // 切换文件、补丁正文、展开全文或布局模式时废弃在途旧 hunk 查询，
  // 并在下一帧向原生 DiffView 复核一次 stats() 与 hunks()，防止相同行数被去重跳过或陈旧 onStatsChange 污染。
  effect(() => {
    const key = overviewContentKey()
    const ref = diffRef()
    ++hunkTicket
    hunksStale = true
    cancelSyncStatsFrame()
    if (!ref) return
    syncStatsRafId = requestAnimationFrame(() => {
      syncStatsRafId = null
      if (overviewContentKey() !== key) return
      void ref.stats().then(
        (stats) => {
          if (overviewContentKey() !== key) return
          const prev = diffStats()
          if (!prev || prev.added !== stats.added || prev.deleted !== stats.deleted || prev.hunks !== stats.hunks) {
            diffStats.set(stats)
          }
          p.onStats?.({ additions: stats.added, deletions: stats.deleted })
        },
        () => {}
      )
      if (hunksStale) refreshHunks(ref)
    })
  })

  const hoveredRulerY = computed(() => {
    const hovered = hoveredRuler()
    return hovered && hovered.key === overviewContentKey() ? hovered.y : null
  })
  const isRulerHovered = computed(() => hoveredRulerY() !== null)
  const activeHunkIndex = computed(() => {
    const active = activeHunk()
    return active && active.key === overviewContentKey() ? active.index : null
  })
  const isDraggingRuler = computed(() => dragActiveKey() === overviewContentKey())

  const overviewMarks = computed(() => {
    const metrics = layoutMetrics()
    const height = rulerHeight() || metrics.viewportHeight
    return computeDiffOverviewMarks(
      hunkBounds().map((item) => ({
        index: item.index,
        top: item.bounds.origin.y,
        height: item.bounds.size.height
      })),
      hunks(),
      metrics.contentHeight,
      height,
      3
    )
  })

  const overviewViewport = computed(() => {
    // 拖拽期间直接使用与鼠标 pageY 1:1 锁定的滑块 top，且只在独立原生 View 上更新一个数值，不重绘差异格子画布。
    if (isDraggingRuler()) {
      const top = dragThumbTop()
      if (top !== null && dragMeta && dragMeta.key === overviewContentKey()) {
        return { top, height: dragMeta.thumbHeight, scrollable: true }
      }
    }
    const metrics = layoutMetrics()
    const height = rulerHeight() || metrics.viewportHeight
    return computeDiffOverviewViewport(scrollY(), metrics.viewportHeight, metrics.contentHeight, height, 18)
  })

  const currentHunkOrdinal = computed(() => {
    const marks = overviewMarks()
    if (marks.length) {
      const metrics = layoutMetrics()
      return resolveCurrentDiffMarkOrdinal(marks, activeHunkIndex(), scrollY(), metrics.viewportHeight)
    }
    const fallbackCount = diffStats()?.hunks ?? hunks().length
    return fallbackCount > 0 ? 1 : 0
  })

  const totalHunkCount = computed(() => overviewMarks().length || diffStats()?.hunks || hunks().length)

  function cancelPendingDragFrame() {
    if (dragRafId !== null) {
      cancelAnimationFrame(dragRafId)
      dragRafId = null
    }
    pendingDragScrollY = null
  }

  function flushPendingDragScroll() {
    dragRafId = null
    const targetY = pendingDragScrollY
    pendingDragScrollY = null
    if (targetY === null) return
    if (Math.abs(targetY - lastSentDragScrollY) < 0.5) return
    lastSentDragScrollY = targetY
    diffRef()?.setScrollOffset({ x: 0, y: targetY })
  }

  function scheduleDragScroll(targetY: number) {
    pendingDragScrollY = targetY
    if (dragRafId !== null) return
    // 将高回报率鼠标事件按显示帧节流合批，避免每毫秒向 GPUI 堆积 setScrollOffset 导致排版卡顿。
    dragRafId = requestAnimationFrame(flushPendingDragScroll)
  }

  function navigateHunk(direction: 'next' | 'previous') {
    const ref = diffRef()
    if (!ref) return
    const marks = overviewMarks()
    const metrics = layoutMetrics()
    if (marks.length && metrics.contentHeight > 0) {
      const target = resolveAdjacentDiffMark(marks, activeHunkIndex(), scrollY(), metrics.viewportHeight, direction)
      if (!target) return
      activeHunk.set({ key: overviewContentKey(), index: target.index })
      const targetY = computeScrollOffsetForMark(target, metrics.contentHeight, metrics.viewportHeight)
      lastSentDragScrollY = targetY
      scrollY.set(targetY)
      ref.setScrollOffset({ x: 0, y: targetY })
      return
    }
    const fallback = direction === 'next' ? ref.nextHunk() : ref.previousHunk()
    void fallback.then(
      (index) => {
        if (typeof index === 'number') activeHunk.set({ key: overviewContentKey(), index })
      },
      () => {
        // DiffView 卸载期间忽略陈旧的异步跳转返回。
      }
    )
  }

  const navHandle: TextPatchNavigationHandle = {
    previous: () => navigateHunk('previous'),
    next: () => navigateHunk('next'),
    state: () => ({ current: currentHunkOrdinal(), total: totalHunkCount() })
  }
  p.onNavigationReady?.(navHandle)
  cleanup(() => {
    cancelPendingDragFrame()
    cancelSyncStatsFrame()
    p.onNavigationReady?.(null)
  })

  const hoveredMark = computed(() => {
    if (isDraggingRuler()) return null
    const y = hoveredRulerY()
    if (y === null) return null
    return hitTestDiffOverviewMark(overviewMarks(), y, 4)
  })

  const showOverviewRuler = computed(() => {
    if (!overviewViewport().scrollable) return false
    const stats = diffStats()
    if (hunkBounds().length > 0) return true
    if (stats !== null && stats.hunks === 0) return false
    return Boolean(p.patch || activeFull()?.value)
  })

  effect(() => {
    if (showOverviewRuler()) return
    if (hoveredRuler() !== null) hoveredRuler.set(null)
    if (rulerHeight() !== 0) rulerHeight.set(0)
  })

  const overviewPalette = computed(() => {
    const palette = activePalette()
    const customSurface = Boolean(palette && !palette.isDefault)
    const rawBg = customSurface && palette?.gutterBackground ? palette.gutterBackground : token('subtle')
    // 保证标尺轨道背景始终完全不透明，彻底遮挡 DiffView 下方默认滚动条。
    const trackBg = rawBg.startsWith('#') && rawBg.length === 9 ? rawBg.slice(0, 7) : rawBg
    return {
      trackBg,
      added: customSurface && palette?.indicatorAdded ? palette.indicatorAdded : token('success'),
      deleted: customSurface && palette?.indicatorDeleted ? palette.indicatorDeleted : token('destructive')
    }
  })

  const overviewTooltip = computed(() => {
    const totalHunks = totalHunkCount()
    const hit = hoveredMark()
    if (hit) {
      return p.ui.fmt('status.diffOverviewHunk', {
        current: hit.ordinal,
        total: Math.max(totalHunks, hit.ordinal),
        added: hit.newLines,
        deleted: hit.oldLines
      })
    }
    const stats = diffStats()
    const added = stats?.added ?? hunks().reduce((sum, item) => sum + item.newLines, 0)
    const deleted = stats?.deleted ?? hunks().reduce((sum, item) => sum + item.oldLines, 0)
    if (!totalHunks) return p.ui.t('diffOverviewRuler')
    return p.ui.fmt('status.diffOverviewSummary', {
      count: totalHunks,
      added,
      deleted
    })
  })

  function startRulerDrag(pointerY: number, pageY: number) {
    const ref = diffRef()
    const metrics = layoutMetrics()
    const trackHeight = rulerHeight() || metrics.viewportHeight
    if (!ref || metrics.contentHeight <= 0 || trackHeight <= 0) return
    const key = overviewContentKey()
    cancelPendingDragFrame()
    hoveredRuler.set(null)
    const currentOffset = scrollY()
    const viewport = computeDiffOverviewViewport(
      currentOffset,
      metrics.viewportHeight,
      metrics.contentHeight,
      trackHeight,
      18
    )

    // 按在当前滑块内部时保留精确抓取点，绝不先跳变居中。
    if (viewport.scrollable && pointerY >= viewport.top && pointerY <= viewport.top + viewport.height) {
      lastSentDragScrollY = currentOffset
      dragMeta = {
        key,
        startPageY: pageY,
        startThumbTop: viewport.top,
        thumbHeight: viewport.height,
        trackHeight
      }
      dragThumbTop.set(viewport.top)
      dragActiveKey.set(key)
      return
    }

    const hit = hitTestDiffOverviewMark(overviewMarks(), pointerY, 4)
    let targetY: number
    if (hit) {
      activeHunk.set({ key, index: hit.index })
      targetY = computeScrollOffsetForMark(hit, metrics.contentHeight, metrics.viewportHeight)
    } else {
      const centeredTop = Math.max(0, Math.min(trackHeight - viewport.height, pointerY - viewport.height / 2))
      targetY = computeScrollOffsetForThumbTop(
        centeredTop,
        viewport.height,
        trackHeight,
        metrics.contentHeight,
        metrics.viewportHeight
      )
    }

    lastSentDragScrollY = targetY
    scrollY.set(targetY)
    ref.setScrollOffset({ x: 0, y: targetY })

    if (viewport.scrollable) {
      const nextViewport = computeDiffOverviewViewport(
        targetY,
        metrics.viewportHeight,
        metrics.contentHeight,
        trackHeight,
        18
      )
      dragMeta = {
        key,
        startPageY: pageY,
        startThumbTop: nextViewport.top,
        thumbHeight: nextViewport.height,
        trackHeight
      }
      dragThumbTop.set(nextViewport.top)
      dragActiveKey.set(key)
    }
  }

  function moveRulerDrag(pageY: number) {
    const key = overviewContentKey()
    if (!dragMeta || dragMeta.key !== key) return
    const travel = Math.max(0, dragMeta.trackHeight - dragMeta.thumbHeight)
    if (travel <= 0) return
    const nextThumbTop = Math.max(0, Math.min(travel, dragMeta.startThumbTop + (pageY - dragMeta.startPageY)))
    const prevTop = dragThumbTop()
    if (prevTop !== null && Math.abs(nextThumbTop - prevTop) < 0.25) return
    dragThumbTop.set(nextThumbTop)

    const metrics = layoutMetrics()
    const targetY = computeScrollOffsetForThumbTop(
      nextThumbTop,
      dragMeta.thumbHeight,
      dragMeta.trackHeight,
      metrics.contentHeight,
      metrics.viewportHeight
    )
    scheduleDragScroll(targetY)
  }

  function finishRulerDrag() {
    const hadDrag = dragMeta !== null || dragActiveKey() !== null
    const finalPending = pendingDragScrollY
    cancelPendingDragFrame()
    if (finalPending !== null && Math.abs(finalPending - lastSentDragScrollY) >= 0.5) {
      lastSentDragScrollY = finalPending
      diffRef()?.setScrollOffset({ x: 0, y: finalPending })
    }
    if (hadDrag) {
      scrollY.set(lastSentDragScrollY)
    }
    dragMeta = null
    dragThumbTop.set(null)
    dragActiveKey.set(null)
  }

  return (
    <View
      class="flex-1"
      onKeyDown={(e) => {
        if (e.isComposing || showingMarkdown() || totalHunkCount() === 0) return
        if (e.key === 'F7') {
          navigateHunk(e.modifiers.shift ? 'previous' : 'next')
          return
        }
        if (e.modifiers.alt && !e.modifiers.control && !e.modifiers.platform) {
          if (e.key === 'ArrowDown') navigateHunk('next')
          else if (e.key === 'ArrowUp') navigateHunk('previous')
        }
      }}
    >
      <If when={activeFull()?.error}>
        {(reason) => (
          <View
            class="gap-2 px-3 py-1.5 flex-row items-center"
            style={{
              backgroundColor: token('orange'),
              borderBottomWidth: 1,
              borderColor: token('border')
            }}
          >
            <Text style={{ fontSize: 11, fontWeight: '600', color: token('alert') }}>
              {p.ui.t('expandFullFileFailed')}
            </Text>
            <Text style={{ flex: 1, fontSize: 11, color: token('soft'), numberOfLines: 1 }}>{reason()}</Text>
          </View>
        )}
      </If>
      <If when={waitingForFull()}>
        <View class="flex-1" />
      </If>
      <If when={!waitingForFull() && showingMarkdown() ? markdownFull() : null}>
        {(md) => (
          <MarkdownDiffPreview
            ui={p.ui}
            filePath={cleanPath()}
            oldText={md().oldText}
            newText={md().newText}
            layout={layoutMode()}
            diffAction={p.diffAction}
          />
        )}
      </If>
      <If when={!waitingForFull() && !showingMarkdown()}>
        <If
          when={p.patch || activeFull()?.value}
          else={p.patchLoading ? <View class="flex-1" /> : <Note text={p.ui.word('noDiff')} />}
        >
          <View class="flex-1">
            <If when={findOpen()}>
              <If
                when={layoutMode() === 'split'}
                else={
                  <View style={{ borderBottomWidth: 1, borderColor: token('border'), backgroundColor: token('panel') }}>
                    <FindBar
                      ui={p.ui}
                      id="diff-find"
                      query={unifiedQuery()}
                      setQuery={applyUnifiedQuery}
                      current={unifiedActiveIdx()}
                      total={unifiedSearchResult().matches.length}
                      truncated={unifiedSearchResult().truncated}
                      caseSensitive={unifiedCase()}
                      setCaseSensitive={applyUnifiedCase}
                      previous={() => stepUnified('previous')}
                      next={() => stepUnified('next')}
                      close={() => findOpen.set(false)}
                      focusToken={unifiedFocusToken()}
                    />
                  </View>
                }
              >
                <View
                  class="flex-row items-center"
                  style={{ borderBottomWidth: 1, borderColor: token('border'), backgroundColor: token('panel') }}
                >
                  <View class="flex-1" style={{ minWidth: 0, borderRightWidth: 1, borderColor: token('border') }}>
                    <FindBar
                      ui={p.ui}
                      id="diff-find-old"
                      sideLabel={p.ui.t('findSideBefore')}
                      compact
                      query={oldQuery()}
                      setQuery={applyOldQuery}
                      current={oldActiveIdx()}
                      total={oldSearchResult().matches.length}
                      truncated={oldSearchResult().truncated}
                      caseSensitive={oldCase()}
                      setCaseSensitive={applyOldCase}
                      previous={() => stepSide('old', 'previous')}
                      next={() => stepSide('old', 'next')}
                      close={() => findOpen.set(false)}
                      focusToken={oldFocusToken()}
                      onFocus={() => activeFindSide.set('old')}
                    />
                  </View>
                  <View class="flex-1" style={{ minWidth: 0 }}>
                    <FindBar
                      ui={p.ui}
                      id="diff-find-new"
                      sideLabel={p.ui.t('findSideAfter')}
                      compact
                      query={newQuery()}
                      setQuery={applyNewQuery}
                      current={newActiveIdx()}
                      total={newSearchResult().matches.length}
                      truncated={newSearchResult().truncated}
                      caseSensitive={newCase()}
                      setCaseSensitive={applyNewCase}
                      previous={() => stepSide('new', 'previous')}
                      next={() => stepSide('new', 'next')}
                      close={() => findOpen.set(false)}
                      focusToken={newFocusToken()}
                      onFocus={() => activeFindSide.set('new')}
                    />
                  </View>
                </View>
              </If>
            </If>
            <View class="flex-1" style={{ position: 'relative' }}>
              <DiffView
                ref={(ref) => diffRef.set(ref)}
                testID="text-diff"
                oldValue={activeFull()?.value?.oldText}
                newValue={activeFull()?.value?.newText}
                patch={activeFull()?.value ? undefined : p.patch}
                expandAll={!!activeFull()?.value}
                contextLines={contextLines()}
                ignoreWhitespace={ignoreAnyWhitespace()}
                indicators="bars"
                inline="wordAlt"
                softWrap
                highlighting={false}
                decorations={decorations()}
                language={cleanPath()}
                fontFamily="monospace"
                contentInset={{ top: 7, right: showOverviewRuler() ? 14 : 0 }}
                styles={styles()}
                renderSeparator={(sep) => (
                  <View
                    role="button"
                    focusable
                    onPress={() => diffRef()?.expand(sep.gap, 'all')}
                    class="gap-2 px-3 flex-row items-center"
                    style={{
                      height: 24,
                      backgroundColor: token('subtle'),
                      borderTopWidth: 1,
                      borderBottomWidth: 1,
                      borderColor: token('lineSoft')
                    }}
                    hoverStyle={{ backgroundColor: token('hover') }}
                  >
                    <Text style={{ fontSize: 11, color: token('muted-foreground'), fontFamily: 'monospace' }}>
                      {sep.lines > 0 ? p.ui.fmt('status.diffUnmodifiedLines', { count: sep.lines }) : sep.header || '⋯'}
                    </Text>
                    <If when={sep.lines > 0}>
                      <Text style={{ fontSize: 10, color: token('brand') }}>{p.ui.t('diffExpandAll')}</Text>
                    </If>
                  </View>
                )}
                onStatsChange={(e) => {
                  diffStats.set(e.stats)
                  p.onStats?.({ additions: e.stats.added, deletions: e.stats.deleted })
                  refreshHunks()
                }}
                onScroll={(e) => {
                  const prev = layoutMetrics()
                  if (
                    Math.abs(prev.contentHeight - e.contentSize.height) >= 0.5 ||
                    Math.abs(prev.viewportHeight - e.size.height) >= 0.5
                  ) {
                    layoutMetrics.set({
                      contentHeight: e.contentSize.height,
                      viewportHeight: e.size.height
                    })
                  }
                  // 拖拽期间由局部 dragThumbTop 独占滑块位置，避免异步 onScroll 回声触发二次计算。
                  if (!isDraggingRuler() && Math.abs(scrollY() - e.offset.y) >= 0.5) {
                    scrollY.set(e.offset.y)
                  }
                }}
                onHunkBoundsChange={(e) => {
                  hunkBounds.set(e.hunkBounds)
                  const currentHunks = hunks()
                  if (hunksStale || e.hunkBounds.length !== currentHunks.length) {
                    refreshHunks()
                  }
                }}
                layout={layoutMode()}
                lineNumbers
                fontSize={12}
                lineHeight={20}
                style={{ flex: 1 }}
              />
              <If when={showOverviewRuler()}>
                {/* 差异概览标尺覆盖 DiffView 右侧 14px 默认滚动条轨道（配合 contentInset.right 避让正文）；
                    静态差异格子 Canvas 在下，移动中的视口滑块 View 在上，滚动/拖拽期间零 Canvas 重绘且滑块不被大片变更遮挡。 */}
                <View
                  testID="diff-overview-ruler"
                  accessibilityLabel={p.ui.t('diffOverviewRuler')}
                  tooltip={isDraggingRuler() ? undefined : <Hint text={overviewTooltip()} />}
                  style={{
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    right: 0,
                    width: 14,
                    zIndex: 2,
                    backgroundColor: overviewPalette().trackBg,
                    borderLeftWidth: 1,
                    borderColor: token('lineSoft')
                  }}
                  onLayout={(e) => {
                    const nextHeight = e.bounds.size.height
                    if (nextHeight > 0 && nextHeight !== rulerHeight()) rulerHeight.set(nextHeight)
                  }}
                  onStartShouldSetResponder={() => true}
                  onResponderTerminationRequest={() => false}
                  onResponderGrant={(e) => {
                    startRulerDrag(e.locationY, e.pageY)
                    return true
                  }}
                  onResponderMove={(e) => {
                    moveRulerDrag(e.pageY)
                  }}
                  onResponderRelease={() => finishRulerDrag()}
                  onResponderTerminate={() => finishRulerDrag()}
                  onMouseMove={(e) => {
                    if (isDraggingRuler()) return
                    const key = overviewContentKey()
                    const y = Math.round(e.position.y)
                    const prev = hoveredRuler()
                    if (prev && prev.key === key && prev.y === y) return
                    hoveredRuler.set({ key, y })
                  }}
                  onMouseLeave={() => {
                    hoveredRuler.set(null)
                  }}
                  onWheel={(e) => {
                    if (isDraggingRuler()) return
                    const ref = diffRef()
                    const metrics = layoutMetrics()
                    const maxScroll = Math.max(0, metrics.contentHeight - metrics.viewportHeight)
                    if (!ref || maxScroll <= 0) return
                    const delta = e.deltaMode === 'lines' ? e.delta.y * 20 : e.delta.y
                    const nextY = Math.max(0, Math.min(maxScroll, scrollY() + delta))
                    scrollY.set(nextY)
                    ref.setScrollOffset({ x: 0, y: nextY })
                  }}
                >
                  <Canvas
                    style={{
                      position: 'absolute',
                      top: 0,
                      bottom: 0,
                      left: 0,
                      right: 0,
                      pointerEvents: 'none'
                    }}
                    draw={(cx, size) => {
                      if (size.width <= 0 || size.height <= 0) return
                      const marks = overviewMarks()
                      const palette = overviewPalette()
                      const layout = layoutMode()
                      const activeHover = hoveredMark()
                      const currentActive = activeHunkIndex()

                      if (marks.length > 200) {
                        // 超大差异存在数百个差异块时按像素行合并同色区间，避免单帧执行上千次重叠 fillRect。
                        const rows = Math.max(1, Math.ceil(size.height))
                        const mask = new Uint8Array(rows)
                        for (const mark of marks) {
                          const bit = mark.kind === 'added' ? 1 : mark.kind === 'deleted' ? 2 : 3
                          const y0 = Math.max(0, Math.min(rows - 1, Math.floor(mark.top)))
                          const y1 = Math.max(y0 + 1, Math.min(rows, Math.ceil(mark.top + mark.height)))
                          for (let y = y0; y < y1; y += 1) mask[y] |= bit
                        }
                        const innerWidth = Math.max(2, size.width - 4)
                        const gap = innerWidth >= 5 ? 1 : 0
                        const leftWidth = Math.max(1, Math.floor((innerWidth - gap) / 2))
                        const rightWidth = Math.max(1, innerWidth - gap - leftWidth)
                        cx.globalAlpha = 0.72
                        for (let y = 0; y < rows;) {
                          const bits = mask[y]
                          if (bits === 0) {
                            y += 1
                            continue
                          }
                          let end = y + 1
                          while (end < rows && mask[end] === bits) end += 1
                          const h = end - y
                          if (bits === 3) {
                            if (layout === 'unified' && h >= 6) {
                              const topH = Math.floor(h / 2)
                              cx.fillStyle = palette.deleted
                              cx.fillRect(2, y, innerWidth, topH)
                              cx.fillStyle = palette.added
                              cx.fillRect(2, y + topH, innerWidth, h - topH)
                            } else {
                              // 紧凑区间与 split 模式均采用左右分列（左红删、右绿增），避免 h=1 时向下越界 1px。
                              cx.fillStyle = palette.deleted
                              cx.fillRect(2, y, leftWidth, h)
                              cx.fillStyle = palette.added
                              cx.fillRect(2 + leftWidth + gap, y, rightWidth, h)
                            }
                          } else {
                            cx.fillStyle = bits === 1 ? palette.added : palette.deleted
                            cx.fillRect(2, y, innerWidth, h)
                          }
                          y = end
                        }
                        for (const focus of [
                          activeHover ? { mark: activeHover, alpha: 0.22 } : null,
                          currentActive !== null
                            ? (() => {
                                const found = marks.find((m) => m.index === currentActive)
                                return found && found.index !== activeHover?.index ? { mark: found, alpha: 0.14 } : null
                              })()
                            : null
                        ]) {
                          if (!focus) continue
                          cx.globalAlpha = focus.alpha
                          cx.fillStyle = token('foreground')
                          cx.fillRect(0, Math.max(0, focus.mark.top - 1), size.width, focus.mark.height + 2)
                        }
                        cx.globalAlpha = 1
                        return
                      }

                      for (const mark of marks) {
                        const isHovered = activeHover?.index === mark.index
                        const isActive = currentActive === mark.index
                        if (isHovered || isActive) {
                          cx.globalAlpha = isHovered ? 0.22 : 0.14
                          cx.fillStyle = token('foreground')
                          cx.fillRect(0, Math.max(0, mark.top - 1), size.width, mark.height + 2)
                        }
                        cx.globalAlpha = isHovered || isActive ? 0.92 : 0.72
                        const rects = buildDiffOverviewMarkRects(mark, size.width, layout, 2)
                        for (const rect of rects) {
                          cx.fillStyle = rect.tone === 'added' ? palette.added : palette.deleted
                          cx.fillRect(rect.x, rect.y, rect.width, rect.height)
                        }
                      }
                      cx.globalAlpha = 1
                    }}
                  />
                  <If when={overviewViewport().scrollable}>
                    <View
                      style={{
                        position: 'absolute',
                        left: 1,
                        right: 1,
                        top: overviewViewport().top,
                        height: overviewViewport().height,
                        borderRadius: 2,
                        backgroundColor:
                          token('foreground').slice(0, 7) + (isDraggingRuler() || isRulerHovered() ? '48' : '2e'),
                        borderWidth: 1,
                        borderColor:
                          token('foreground').slice(0, 7) + (isDraggingRuler() || isRulerHovered() ? 'c0' : '80'),
                        pointerEvents: 'none'
                      }}
                    />
                  </If>
                </View>
              </If>
            </View>
          </View>
        </If>
      </If>
    </View>
  )
}
