import type { OperationProgress, OperationProgressUnit } from '../../types'
import { formatBytes } from './formatBytes'

/** 超过该时长没有新快照就提示“可能无进展”：Rust 端只在数据变化时发快照，静默即无进展。 */
export const PROGRESS_STALL_MS = 15_000

/**
 * 暂存的进度事件名。暂存只有计数没有总量，文案要据此写成“已暂存 N 个文件”；
 * 按事件名而不是操作名判断，因为多个操作都会走到暂存。
 */
export const STAGE_PROGRESS_TAG = 'fileStageProgress'

/** 速率的指数平滑系数：越大越灵敏，越小越稳定。 */
const RATE_SMOOTHING = 0.3

const PROGRESS_UNITS: readonly OperationProgressUnit[] = ['files', 'bytes', 'fragments']

export type ProgressTranslator = (key: string, params?: Record<string, unknown>) => string

export interface ActiveOperationProgress {
  /** Rust 进度事件名（如 `branchPushFragmentProgress`、`fileStageProgress`）。 */
  tagName?: string
  /** 归一化后的结构化进度快照。 */
  progress: OperationProgress
  /** 本条快照到达前端时的本地墙钟时间戳（毫秒）。 */
  progressAt: number
  /** 主指标为字节时的平滑传输速率（字节/秒）。 */
  rate?: number
  /** 片段上传等附带累计字节数时的平滑字节速率（字节/秒）。 */
  bytesRate?: number
}

export interface ProgressView {
  /** 0 到 1；null 表示不确定（暂存、总量仍在增长、推送准备阶段）。 */
  fraction: number | null
  /** 总量尚未定稿：数字只能当作“至少”。 */
  approximate: boolean
  stalled: boolean
  /** 距上一个快照到达已经过去的时间；停滞提示以它为准，而不是总耗时。 */
  idleMs: number
  /** 自操作开始的耗时：Rust 单调时钟加上快照到达后的墙钟间隔。 */
  elapsedMs: number
  rate: number | undefined
  bytesRate: number | undefined
}

export interface ProgressText {
  /** 状态栏上的紧凑文本。 */
  summary: string
  /** 悬停提示与操作历史详情：逐项列出计数、传输量、速率与耗时。 */
  detail: string
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * 校验 Rust 归一化后的进度载荷（见 `crates/lore-core/src/lore_adapter/progress.rs`）。
 *
 * 形状不符时返回 undefined，调用方不得把未知字段直接拼成数字串展示。
 */
export function parseOperationProgress(data: Record<string, unknown> | undefined): OperationProgress | undefined {
  const unit = PROGRESS_UNITS.find((candidate) => candidate === data?.unit)
  const current = nonNegative(data?.current)
  if (!data || !unit || current === undefined) return undefined
  return {
    unit,
    current,
    total: nonNegative(data.total),
    totalFinal: data.totalFinal === true,
    files: nonNegative(data.files),
    filesTotal: nonNegative(data.filesTotal),
    bytes: nonNegative(data.bytes),
    bytesTotal: nonNegative(data.bytesTotal),
    stepIndex: nonNegative(data.stepIndex),
    stepCount: nonNegative(data.stepCount),
    elapsedMs: nonNegative(data.elapsedMs) ?? 0
  }
}

/**
 * 由相邻两个快照估算主指标速率（单位/秒）。
 *
 * 单位或步骤变化意味着度量口径变了（例如总量定稿后由文件数切到字节数），旧速率不可比，
 * 直接放弃；时钟没有前进或数值回退时沿用旧值。
 */
export function nextProgressRate(
  previous: OperationProgress | undefined,
  previousRate: number | undefined,
  next: OperationProgress
): number | undefined {
  if (!previous || previous.unit !== next.unit || previous.stepIndex !== next.stepIndex) return undefined
  const seconds = (next.elapsedMs - previous.elapsedMs) / 1_000
  const delta = next.current - previous.current
  if (seconds <= 0 || delta < 0) return previousRate
  const instant = delta / seconds
  return previousRate === undefined ? instant : previousRate + RATE_SMOOTHING * (instant - previousRate)
}

/**
 * 推送等以片段为主指标但附带累计 `bytes` 的操作，单独估算字节上传速率（字节/秒）。
 * 推送的 `bytes` 在整个操作期间跨轮单调累计，切换版本轮次时无需清零。
 */
export function nextProgressBytesRate(
  previous: OperationProgress | undefined,
  previousRate: number | undefined,
  next: OperationProgress
): number | undefined {
  if (!previous || previous.unit !== next.unit) return undefined
  if (previous.bytes === undefined || next.bytes === undefined) return undefined
  const seconds = (next.elapsedMs - previous.elapsedMs) / 1_000
  const delta = next.bytes - previous.bytes
  if (seconds <= 0 || delta < 0) return previousRate
  const instant = delta / seconds
  return previousRate === undefined ? instant : previousRate + RATE_SMOOTHING * (instant - previousRate)
}

/** 构造下一帧流式进度状态，保留平滑速率供渲染期按当前语言格式化。 */
export function advanceOperationProgress(
  previous: ActiveOperationProgress | null,
  tagName: string | undefined,
  data: Record<string, unknown> | undefined,
  now: number
): ActiveOperationProgress | null {
  const parsed = parseOperationProgress(data)
  if (!parsed) return previous
  return {
    tagName,
    progress: parsed,
    progressAt: now,
    rate: nextProgressRate(previous?.progress, previous?.rate, parsed),
    bytesRate: nextProgressBytesRate(previous?.progress, previous?.bytesRate, parsed)
  }
}

/** 把当前活动进度与墙钟时间折算成渲染视图，便于单测验证进度条比例、耗时与停滞判定。 */
export function deriveProgressView(active: ActiveOperationProgress | null, now: number): ProgressView | null {
  if (!active) return null
  const { progress } = active
  const sinceSnapshot = Math.max(0, now - active.progressAt)
  const total = progress.total
  const fraction =
    total !== undefined && total > 0 && progress.totalFinal ? Math.min(1, Math.max(0, progress.current / total)) : null
  return {
    fraction,
    approximate: total !== undefined && !progress.totalFinal,
    stalled: sinceSnapshot >= PROGRESS_STALL_MS,
    idleMs: sinceSnapshot,
    elapsedMs: progress.elapsedMs + sinceSnapshot,
    rate: active.rate,
    bytesRate: active.bytesRate
  }
}

/** `mm:ss`，超过一小时为 `h:mm:ss`。 */
export function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Math.floor(Math.max(0, elapsedMs) / 1_000)
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}

function formatTotalLabel(progress: OperationProgress): string {
  const total = progress.total ?? 0
  if (progress.unit === 'bytes') {
    const formatted = formatBytes(total)
    return progress.totalFinal ? formatted : `${formatted}+`
  }
  return progress.totalFinal ? formatCount(total) : `${formatCount(total)}+`
}

function primaryCounts(progress: OperationProgress, fmt: ProgressTranslator): string | undefined {
  if (progress.total === undefined) return undefined
  const current = progress.unit === 'bytes' ? formatBytes(progress.current) : formatCount(progress.current)
  const total = formatTotalLabel(progress)
  switch (progress.unit) {
    case 'bytes':
      return fmt('status.progressOfBytes', { current, total })
    case 'fragments':
      return fmt('status.progressOfFragments', { current, total })
    case 'files':
      return fmt('status.progressOfFiles', { current, total })
  }
}

/**
 * 把归一化进度快照折算成可读的多语言摘要与详情；总量未知时只陈述已完成数量，绝不编造百分比。
 *
 * `tagName` 用来区分“暂存的计数”和“还没有数字的准备阶段”。
 */
export function describeOperationProgress(
  tagName: string | undefined,
  progress: OperationProgress,
  view: ProgressView,
  fmt: ProgressTranslator
): ProgressText {
  const percent = view.fraction === null ? undefined : `${Math.floor(view.fraction * 100)}%`
  const counts = primaryCounts(progress, fmt)
  const step =
    progress.stepCount !== undefined && progress.stepCount > 1 && progress.stepIndex !== undefined
      ? fmt('status.progressRevisionStep', { index: progress.stepIndex, count: progress.stepCount })
      : undefined
  const elapsed = formatElapsed(view.elapsedMs)

  const uploaded =
    progress.unit === 'fragments' && progress.bytes !== undefined && progress.bytes > 0
      ? fmt('status.progressUploaded', { size: formatBytes(progress.bytes) })
      : undefined

  let headline: string | undefined = percent
  if (headline === undefined) {
    if (counts) headline = counts
    else if (tagName === STAGE_PROGRESS_TAG) {
      headline = fmt('status.progressStaged', { count: progress.current, value: formatCount(progress.current) })
    } else headline = fmt('operationProgress.preparing')
  }

  // 推送大文件时首个片段完成前 current 可能长时间为 0，在状态栏摘要中附带已上传大小，避免误以为卡在 0%。
  // 字节进度已知总量时同样展示“当前 / 总量”，一眼即可看到规模。
  const summaryMetric =
    percent !== undefined
      ? progress.unit === 'bytes'
        ? counts
        : progress.unit === 'fragments'
          ? uploaded
          : counts
      : uploaded

  const stalled = view.stalled ? fmt('status.progressStalled', { seconds: Math.round(view.idleMs / 1_000) }) : undefined
  // 停滞提示排在耗时之前：窗口过窄被省略号截断时，先丢掉的是耗时而不是警告。
  const summary = [step, headline, summaryMetric, stalled, elapsed].filter(Boolean).join(' · ')

  const effectiveRate =
    progress.unit === 'bytes' ? view.rate : progress.unit === 'fragments' ? view.bytesRate : undefined
  const rate =
    effectiveRate !== undefined && effectiveRate > 0
      ? fmt('status.progressRate', { rate: formatBytes(effectiveRate) })
      : undefined
  const files =
    progress.unit === 'bytes' && progress.files !== undefined && progress.filesTotal !== undefined
      ? fmt('status.progressOfFiles', { current: formatCount(progress.files), total: formatCount(progress.filesTotal) })
      : undefined
  const transferredBytes =
    progress.unit === 'files' && progress.bytes !== undefined && progress.bytes > 0
      ? formatBytes(progress.bytes)
      : undefined
  const detailPrimary = counts ?? (percent === undefined ? headline : undefined)
  const detail = [step, detailPrimary, files, uploaded, transferredBytes, rate, stalled, elapsed]
    .filter(Boolean)
    .join(' · ')
  return { summary, detail }
}
