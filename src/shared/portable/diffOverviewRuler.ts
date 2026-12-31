/**
 * Diff 右侧差异概览标尺（Overview Ruler）的纯几何与交互计算。
 *
 * 与宿主无关：统一把 `DiffView` 报告的内容坐标系（`hunkBounds` / `scrollOffset` / `contentSize`）
 * 映射到右侧概览轨道像素坐标，同时提供命中测试与点击/拖动跳转偏移计算。
 */

export interface DiffOverviewHunkInput {
  index: number
  oldLines: number
  newLines: number
}

export interface DiffOverviewHunkBoundInput {
  index: number
  top: number
  height: number
}

export type DiffOverviewMarkKind = 'added' | 'deleted' | 'modified'

export interface DiffOverviewMark {
  index: number
  /** 在当前可见变更块中的 1-based 序号，用于悬停提示。 */
  ordinal: number
  kind: DiffOverviewMarkKind
  /** 标尺轨道内的顶部像素位置（裁剪在 [0, trackHeight]）。 */
  top: number
  /** 标尺轨道内的绘制高度（至少 minMarkHeight，确保超长文件里单行差异清晰可见）。 */
  height: number
  oldLines: number
  newLines: number
  /** DiffView 原始内容坐标系中的垂直起点与高度，用于点击精准定位。 */
  contentTop: number
  contentHeight: number
}

export interface DiffOverviewViewport {
  top: number
  height: number
  scrollable: boolean
}

export interface DiffOverviewMarkRect {
  x: number
  y: number
  width: number
  height: number
  tone: 'added' | 'deleted'
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/** 根据旧/新行数确定差异块色块分类；若元数据尚未返回则回退为 `modified` 以免首帧空白。 */
export function classifyDiffOverviewMark(oldLines: number, newLines: number): DiffOverviewMarkKind {
  if (oldLines > 0 && newLines > 0) return 'modified'
  if (oldLines > 0) return 'deleted'
  if (newLines > 0) return 'added'
  return 'modified'
}

/**
 * 将 `DiffView` 报告的 hunk 边界与行数投影到概览标尺轨道。
 */
export function computeDiffOverviewMarks(
  bounds: readonly DiffOverviewHunkBoundInput[],
  hunks: readonly DiffOverviewHunkInput[],
  contentHeight: number,
  trackHeight: number,
  minMarkHeight = 3
): DiffOverviewMark[] {
  if (!bounds.length || !Number.isFinite(contentHeight) || contentHeight <= 0 || trackHeight <= 0) {
    return []
  }
  const hunkByIndex = new Map<number, DiffOverviewHunkInput>()
  for (const hunk of hunks) {
    hunkByIndex.set(hunk.index, hunk)
  }

  const scale = trackHeight / contentHeight
  const effectiveMinHeight = Math.min(trackHeight, Math.max(1, minMarkHeight))
  const marks: DiffOverviewMark[] = []

  for (let i = 0; i < bounds.length; i += 1) {
    const item = bounds[i]
    const hunk = hunkByIndex.get(item.index)
    const oldLines = hunk?.oldLines ?? 0
    const newLines = hunk?.newLines ?? 0
    const contentTop = Math.max(0, item.top)
    const contentSpan = Math.max(0, item.height)

    const rawTop = clamp(contentTop * scale, 0, trackHeight)
    const height = Math.min(trackHeight, Math.max(effectiveMinHeight, contentSpan * scale))
    const top = Math.min(rawTop, Math.max(0, trackHeight - height))

    marks.push({
      index: item.index,
      ordinal: i + 1,
      kind: classifyDiffOverviewMark(oldLines, newLines),
      top,
      height,
      oldLines,
      newLines,
      contentTop,
      contentHeight: contentSpan
    })
  }
  return marks
}

/**
 * 计算当前视口在概览标尺中的透明滑块范围。
 * 内容未超出视口高度时标记 `scrollable: false`，避免在整屏可见的小文件上绘制整条灰底。
 */
export function computeDiffOverviewViewport(
  scrollY: number,
  viewportHeight: number,
  contentHeight: number,
  trackHeight: number,
  minThumbHeight = 18
): DiffOverviewViewport {
  if (
    trackHeight <= 0 ||
    !Number.isFinite(contentHeight) ||
    contentHeight <= 0 ||
    !Number.isFinite(viewportHeight) ||
    viewportHeight <= 0
  ) {
    return { top: 0, height: 0, scrollable: false }
  }
  if (contentHeight <= viewportHeight + 0.5) {
    return { top: 0, height: trackHeight, scrollable: false }
  }
  const height = Math.min(trackHeight, Math.max(minThumbHeight, (viewportHeight / contentHeight) * trackHeight))
  const maxScroll = Math.max(1, contentHeight - viewportHeight)
  const ratio = clamp(scrollY / maxScroll, 0, 1)
  const top = ratio * Math.max(0, trackHeight - height)
  return { top, height, scrollable: true }
}

/**
 * 将单个差异块展开为 1 或 2 个红/绿矩形格子：
 * - 纯新增：整宽绿色格子；
 * - 纯删除：整宽红色格子；
 * - 混合变更：
 *   - `split` 模式左右分列（左红删、右绿增，高度足够时按双方行数比例反映篇幅）；
 *   - `unified` 模式在高度 ≥ 6px 时上下分块（上红下绿，贴合统一视图行序），更小时左右分列保持清晰。
 */
export function buildDiffOverviewMarkRects(
  mark: DiffOverviewMark,
  trackWidth: number,
  layout: 'split' | 'unified',
  horizontalPadding = 2
): DiffOverviewMarkRect[] {
  const innerWidth = Math.max(2, trackWidth - horizontalPadding * 2)
  const x = horizontalPadding
  const y = mark.top
  const h = mark.height

  if (mark.kind === 'added') {
    return [{ x, y, width: innerWidth, height: h, tone: 'added' }]
  }
  if (mark.kind === 'deleted') {
    return [{ x, y, width: innerWidth, height: h, tone: 'deleted' }]
  }

  if (layout === 'unified' && h >= 6 && mark.oldLines > 0 && mark.newLines > 0) {
    const total = mark.oldLines + mark.newLines
    const deletedHeight = clamp(Math.round((h * mark.oldLines) / total), 2, h - 2)
    const addedHeight = Math.max(2, h - deletedHeight)
    return [
      { x, y, width: innerWidth, height: deletedHeight, tone: 'deleted' },
      { x, y: y + deletedHeight, width: innerWidth, height: addedHeight, tone: 'added' }
    ]
  }

  const gap = innerWidth >= 5 ? 1 : 0
  const leftWidth = Math.max(1, Math.floor((innerWidth - gap) / 2))
  const rightWidth = Math.max(1, innerWidth - gap - leftWidth)
  let deletedHeight = h
  let addedHeight = h
  if (layout === 'split' && h >= 8 && mark.oldLines > 0 && mark.newLines > 0 && mark.oldLines !== mark.newLines) {
    const maxLines = Math.max(mark.oldLines, mark.newLines)
    deletedHeight = Math.max(3, Math.round((h * mark.oldLines) / maxLines))
    addedHeight = Math.max(3, Math.round((h * mark.newLines) / maxLines))
  }
  return [
    { x, y, width: leftWidth, height: deletedHeight, tone: 'deleted' },
    { x: x + leftWidth + gap, y, width: rightWidth, height: addedHeight, tone: 'added' }
  ]
}

/** 在按 `contentTop` 递增排列的差异块中，二分定位第一个 `contentTop > target` 的下标。 */
function upperBoundByContentTop(marks: readonly DiffOverviewMark[], target: number): number {
  let lo = 0
  let hi = marks.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (marks[mid].contentTop <= target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** 在按 `index` 递增排列的差异块中定位目标下标，未按 index 升序时自动兜底线性扫描。 */
function findMarkPosByIndex(marks: readonly DiffOverviewMark[], targetIndex: number): number {
  let lo = 0
  let hi = marks.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const idx = marks[mid].index
    if (idx === targetIndex) return mid
    if (idx < targetIndex) lo = mid + 1
    else hi = mid - 1
  }
  return marks.findIndex((item) => item.index === targetIndex)
}

/** 命中测试：在给定容差内返回中心距指针最近的差异块（完整兼容底部贴边裁剪与等距优先前项语义）。 */
export function hitTestDiffOverviewMark(
  marks: readonly DiffOverviewMark[],
  pointerY: number,
  tolerance = 3
): DiffOverviewMark | null {
  if (!marks.length) return null
  const minY = pointerY - tolerance
  const maxY = pointerY + tolerance
  let best: DiffOverviewMark | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i]
    if (mark.top > maxY || mark.top + mark.height < minY) continue
    const distance = Math.abs(pointerY - (mark.top + mark.height * 0.5))
    if (distance < bestDistance) {
      bestDistance = distance
      best = mark
    }
  }
  return best
}

/** 点击具体差异块时计算舒适的目标滚动位置（为较小变更块保留上方上下文留白）。 */
export function computeScrollOffsetForMark(
  mark: Pick<DiffOverviewMark, 'contentTop' | 'contentHeight'>,
  contentHeight: number,
  viewportHeight: number
): number {
  const maxScroll = Math.max(0, contentHeight - viewportHeight)
  if (maxScroll <= 0) return 0
  const contextPadding = mark.contentHeight < viewportHeight * 0.6 ? Math.min(viewportHeight * 0.2, 120) : 0
  return clamp(mark.contentTop - contextPadding, 0, maxScroll)
}

/** 点击轨道空白处或拖拽标尺时，把视口中心对齐到指针对应的文档比例位置。 */
export function computeScrollOffsetForRulerY(
  pointerY: number,
  trackHeight: number,
  contentHeight: number,
  viewportHeight: number
): number {
  const maxScroll = Math.max(0, contentHeight - viewportHeight)
  if (trackHeight <= 0 || maxScroll <= 0) return 0
  const ratio = clamp(pointerY / trackHeight, 0, 1)
  return clamp(ratio * contentHeight - viewportHeight / 2, 0, maxScroll)
}

/**
 * `computeDiffOverviewViewport` 的精确反函数：根据视口滑块顶部像素位置反算目标滚动偏移，
 * 保证无论文件多长（即使滑块命中最小高度限制）拖拽时滑块都与鼠标 1:1 严格跟手。
 */
export function computeScrollOffsetForThumbTop(
  thumbTop: number,
  thumbHeight: number,
  trackHeight: number,
  contentHeight: number,
  viewportHeight: number
): number {
  const maxScroll = Math.max(0, contentHeight - viewportHeight)
  const travel = trackHeight - thumbHeight
  if (maxScroll <= 0 || travel <= 0) return 0
  const ratio = clamp(thumbTop / travel, 0, 1)
  return ratio * maxScroll
}

function isMarkNearViewport(mark: DiffOverviewMark, scrollY: number, viewportHeight: number, margin = 40): boolean {
  if (viewportHeight <= 0) return true
  const markBottom = mark.contentTop + Math.max(1, mark.contentHeight)
  return markBottom >= scrollY - margin && mark.contentTop <= scrollY + viewportHeight + margin
}

/**
 * 计算当前最贴合视口或最近一次跳转的 1-based 差异块序号（无差异时返回 0）。
 */
export function resolveCurrentDiffMarkOrdinal(
  marks: readonly DiffOverviewMark[],
  activeMarkIndex: number | null,
  scrollY: number,
  viewportHeight: number
): number {
  if (!marks.length) return 0
  if (activeMarkIndex !== null) {
    const pos = findMarkPosByIndex(marks, activeMarkIndex)
    if (pos >= 0 && isMarkNearViewport(marks[pos], scrollY, viewportHeight, 24)) {
      return marks[pos].ordinal
    }
  }
  // 利用 `contentTop` 单调递增，先通过二分定位视口上边界附近的最后一个起始块。
  const firstAfterTop = upperBoundByContentTop(marks, scrollY)
  if (viewportHeight > 0) {
    const viewportBottom = scrollY + viewportHeight
    // 正向检查紧邻视口上方、可能跨入视口顶部的候选块，保持首个可见块的确定性顺序。
    const windowStart = Math.max(0, firstAfterTop - 4)
    for (let i = windowStart; i < firstAfterTop; i += 1) {
      const item = marks[i]
      if (item.contentTop + Math.max(1, item.contentHeight) > scrollY && item.contentTop < viewportBottom) {
        return item.ordinal
      }
    }
    // 再检查首个起点落在视口内的块。
    if (firstAfterTop < marks.length && marks[firstAfterTop].contentTop < viewportBottom) {
      return marks[firstAfterTop].ordinal
    }
  }
  return firstAfterTop > 0 ? marks[firstAfterTop - 1].ordinal : marks[0].ordinal
}

/**
 * 计算“上一个 / 下一个差异”目标块：
 * - 若上次跳转的目标仍在视口附近，则按顺序前后步进并首尾循环；
 * - 若尚未跳转或用户已手动滚动远离上次目标，则以当前视口上方锚点为基准定位紧邻的上/下一个差异块。
 */
export function resolveAdjacentDiffMark(
  marks: readonly DiffOverviewMark[],
  activeMarkIndex: number | null,
  scrollY: number,
  viewportHeight: number,
  direction: 'next' | 'previous'
): DiffOverviewMark | null {
  if (!marks.length) return null
  if (marks.length === 1) return marks[0]

  if (activeMarkIndex !== null) {
    const pos = findMarkPosByIndex(marks, activeMarkIndex)
    if (pos >= 0 && isMarkNearViewport(marks[pos], scrollY, viewportHeight, 40)) {
      const step = direction === 'next' ? 1 : -1
      return marks[(pos + step + marks.length) % marks.length]
    }
  }

  const anchorY = scrollY + Math.min(Math.max(0, viewportHeight) * 0.22, 130)
  if (direction === 'next') {
    const idx = upperBoundByContentTop(marks, anchorY + 4)
    return idx < marks.length ? marks[idx] : marks[0]
  }

  // `upperBoundByContentTop(marks, anchorY - 4)` 返回第一个 `>= anchorY - 4` 或 `> anchorY - 4` 的下标，
  // 需回退到严格 `< anchorY - 4` 的最后一个元素。
  let idx = upperBoundByContentTop(marks, anchorY - 4) - 1
  while (idx >= 0 && marks[idx].contentTop >= anchorY - 4) idx -= 1
  return idx >= 0 ? marks[idx] : marks[marks.length - 1]
}
