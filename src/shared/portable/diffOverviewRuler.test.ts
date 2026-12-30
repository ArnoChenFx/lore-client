import { describe, expect, it } from 'bun:test'

import {
  buildDiffOverviewMarkRects,
  classifyDiffOverviewMark,
  computeDiffOverviewMarks,
  computeDiffOverviewViewport,
  computeScrollOffsetForMark,
  computeScrollOffsetForRulerY,
  computeScrollOffsetForThumbTop,
  hitTestDiffOverviewMark,
  resolveAdjacentDiffMark,
  resolveCurrentDiffMarkOrdinal
} from './diffOverviewRuler'

describe('diff overview ruler projection', () => {
  it('classifies pure additions, pure deletions, and mixed modifications', () => {
    expect(classifyDiffOverviewMark(0, 5)).toBe('added')
    expect(classifyDiffOverviewMark(4, 0)).toBe('deleted')
    expect(classifyDiffOverviewMark(3, 7)).toBe('modified')
    expect(classifyDiffOverviewMark(0, 0)).toBe('modified')
  })

  it('projects hunk bounds into track coordinates with a readable minimum mark height', () => {
    const marks = computeDiffOverviewMarks(
      [
        { index: 0, top: 0, height: 20 },
        { index: 1, top: 2000, height: 400 },
        { index: 2, top: 3995, height: 5 }
      ],
      [
        { index: 0, oldLines: 0, newLines: 1 },
        { index: 1, oldLines: 10, newLines: 10 },
        { index: 2, oldLines: 2, newLines: 0 }
      ],
      4000,
      400,
      3
    )

    expect(marks).toHaveLength(3)
    expect(marks[0]).toMatchObject({ ordinal: 1, kind: 'added', top: 0, height: 3 })
    expect(marks[1]).toMatchObject({ ordinal: 2, kind: 'modified', top: 200, height: 40 })
    expect(marks[2]).toMatchObject({ ordinal: 3, kind: 'deleted', top: 397, height: 3 })
  })

  it('builds single-tone and dual-tone red/green cells for split and unified layouts', () => {
    const [added, modified, deleted] = computeDiffOverviewMarks(
      [
        { index: 0, top: 0, height: 100 },
        { index: 1, top: 200, height: 200 },
        { index: 2, top: 500, height: 100 }
      ],
      [
        { index: 0, oldLines: 0, newLines: 5 },
        { index: 1, oldLines: 10, newLines: 2 },
        { index: 2, oldLines: 4, newLines: 0 }
      ],
      1000,
      200,
      3
    )

    expect(buildDiffOverviewMarkRects(added, 14, 'split')).toEqual([
      { x: 2, y: 0, width: 10, height: 20, tone: 'added' }
    ])
    expect(buildDiffOverviewMarkRects(deleted, 14, 'split')).toEqual([
      { x: 2, y: 100, width: 10, height: 20, tone: 'deleted' }
    ])

    const splitMixed = buildDiffOverviewMarkRects(modified, 14, 'split')
    expect(splitMixed).toHaveLength(2)
    expect(splitMixed[0]).toMatchObject({ tone: 'deleted', x: 2, height: 40 })
    expect(splitMixed[1]).toMatchObject({ tone: 'added', height: 8 })
    expect(splitMixed[1].x).toBeGreaterThan(splitMixed[0].x + splitMixed[0].width)

    const unifiedMixed = buildDiffOverviewMarkRects(modified, 14, 'unified')
    expect(unifiedMixed).toHaveLength(2)
    expect(unifiedMixed[0]).toMatchObject({ tone: 'deleted', x: 2, width: 10, y: 40 })
    expect(unifiedMixed[1]).toMatchObject({ tone: 'added', x: 2, width: 10 })
    expect(unifiedMixed[1].y).toBe(unifiedMixed[0].y + unifiedMixed[0].height)
    expect(unifiedMixed[0].height + unifiedMixed[1].height).toBe(40)
  })

  it('computes viewport indicator bounds and suppresses it when content fits without scrolling', () => {
    expect(computeDiffOverviewViewport(0, 500, 400, 500).scrollable).toBe(false)

    const top = computeDiffOverviewViewport(0, 500, 2000, 400, 18)
    expect(top).toEqual({ top: 0, height: 100, scrollable: true })

    const bottom = computeDiffOverviewViewport(1500, 500, 2000, 400, 18)
    expect(bottom).toEqual({ top: 300, height: 100, scrollable: true })

    // 超长文件命中 minThumbHeight 时，滑块位置与目标滚动偏移必须互为精确反函数（零漂移跟手）。
    const clampedThumb = computeDiffOverviewViewport(0, 500, 50000, 400, 18)
    expect(clampedThumb.height).toBe(18)
    for (const thumbTop of [0, 45, 191, 382]) {
      const scrollY = computeScrollOffsetForThumbTop(thumbTop, clampedThumb.height, 400, 50000, 500)
      const roundTrip = computeDiffOverviewViewport(scrollY, 500, 50000, 400, 18)
      expect(roundTrip.top).toBeCloseTo(thumbTop, 5)
    }
  })

  it('hit-tests nearest marks within tolerance and computes clamped jump offsets', () => {
    const marks = computeDiffOverviewMarks(
      [
        { index: 0, top: 400, height: 80 },
        { index: 1, top: 1200, height: 120 }
      ],
      [
        { index: 0, oldLines: 0, newLines: 4 },
        { index: 1, oldLines: 6, newLines: 0 }
      ],
      2000,
      200,
      3
    )

    expect(hitTestDiffOverviewMark(marks, 42)?.index).toBe(0)
    expect(hitTestDiffOverviewMark(marks, 38)?.index).toBe(0)
    expect(hitTestDiffOverviewMark(marks, 80)).toBeNull()

    expect(computeScrollOffsetForMark(marks[0], 2000, 500)).toBe(300)
    expect(computeScrollOffsetForMark({ contentTop: 20, contentHeight: 40 }, 2000, 500)).toBe(0)

    expect(computeScrollOffsetForRulerY(0, 200, 2000, 500)).toBe(0)
    expect(computeScrollOffsetForRulerY(100, 200, 2000, 500)).toBe(750)
    expect(computeScrollOffsetForRulerY(200, 200, 2000, 500)).toBe(1500)
  })

  it('steps sequentially through adjacent hunks, wraps around, and respects manual scrolling', () => {
    const marks = computeDiffOverviewMarks(
      [
        { index: 0, top: 800, height: 80 },
        { index: 1, top: 2000, height: 100 },
        { index: 2, top: 3400, height: 120 }
      ],
      [
        { index: 0, oldLines: 0, newLines: 4 },
        { index: 1, oldLines: 2, newLines: 3 },
        { index: 2, oldLines: 6, newLines: 0 }
      ],
      4000,
      400,
      3
    )

    // 首次位于文件顶部时，第一个差异块在视口下方，点击“下一个”直接定位到第 1 处而不跳过。
    expect(resolveAdjacentDiffMark(marks, null, 0, 500, 'next')?.index).toBe(0)
    expect(resolveAdjacentDiffMark(marks, 0, 700, 500, 'next')?.index).toBe(1)
    expect(resolveAdjacentDiffMark(marks, 2, 3300, 500, 'next')?.index).toBe(0)
    expect(resolveAdjacentDiffMark(marks, 0, 700, 500, 'previous')?.index).toBe(2)

    // 用户手动滚到中间空白区（离开上次 active=0）后，按视口锚点定位紧邻的上下差异块。
    expect(resolveAdjacentDiffMark(marks, 0, 2400, 500, 'next')?.index).toBe(2)
    expect(resolveAdjacentDiffMark(marks, 0, 2400, 500, 'previous')?.index).toBe(1)

    expect(resolveCurrentDiffMarkOrdinal(marks, null, 0, 500)).toBe(1)
    expect(resolveCurrentDiffMarkOrdinal(marks, 1, 1900, 500)).toBe(2)
    expect(resolveCurrentDiffMarkOrdinal(marks, 0, 2400, 500)).toBe(2)
  })
})
