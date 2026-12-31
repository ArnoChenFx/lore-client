import { describe, expect, it } from 'bun:test'

import i18next from 'i18next'

import enUS from '../../i18n/locales/en-US'
import zhCN from '../../i18n/locales/zh-CN'
import type { OperationProgress } from '../../types'
import {
  PROGRESS_STALL_MS,
  advanceOperationProgress,
  deriveProgressView,
  describeOperationProgress,
  formatElapsed,
  nextProgressBytesRate,
  nextProgressRate,
  parseOperationProgress
} from './operationProgress'

const translator = i18next.createInstance()
await translator.init({
  lng: 'zh-CN',
  fallbackLng: 'en-US',
  resources: {
    'zh-CN': { translation: zhCN },
    'en-US': { translation: enUS }
  },
  interpolation: { escapeValue: false }
})

const makeFmt = (lng: 'zh-CN' | 'en-US') => (key: string, params?: Record<string, unknown>) =>
  String(translator.t(key, params ? { lng, ...params } : { lng }))

function progress(overrides: Partial<OperationProgress> = {}): OperationProgress {
  return { unit: 'files', current: 0, totalFinal: false, elapsedMs: 0, ...overrides }
}

describe('operation progress parsing and formatting', () => {
  it('parses normalized Rust progress payloads and rejects unknown shapes', () => {
    expect(
      parseOperationProgress({
        unit: 'fragments',
        current: 0,
        total: 12,
        totalFinal: true,
        bytes: 220_197_993,
        stepIndex: 1,
        stepCount: 1,
        elapsedMs: 10_698,
        extra: 'ignored'
      })
    ).toEqual({
      unit: 'fragments',
      current: 0,
      total: 12,
      totalFinal: true,
      files: undefined,
      filesTotal: undefined,
      bytes: 220_197_993,
      bytesTotal: undefined,
      stepIndex: 1,
      stepCount: 1,
      elapsedMs: 10_698
    })

    expect(parseOperationProgress(undefined)).toBeUndefined()
    expect(parseOperationProgress({ current: 4, total: 10 })).toBeUndefined()
    expect(parseOperationProgress({ unit: 'bytes', current: Number.NaN })).toBeUndefined()
    expect(parseOperationProgress({ unit: 'bytes', current: -1 })).toBeUndefined()
    expect(parseOperationProgress({ unit: 'lines', current: 1 })).toBeUndefined()
  })

  it('formats fragment push progress with human-readable uploaded size instead of raw numbers', () => {
    const first = advanceOperationProgress(
      null,
      'branchPushFragmentProgress',
      {
        unit: 'fragments',
        current: 0,
        total: 12,
        totalFinal: true,
        bytes: 100_000_000,
        stepIndex: 1,
        stepCount: 1,
        elapsedMs: 5_000
      },
      10_000
    )
    const second = advanceOperationProgress(
      first,
      'branchPushFragmentProgress',
      {
        unit: 'fragments',
        current: 0,
        total: 12,
        totalFinal: true,
        bytes: 220_197_993,
        stepIndex: 1,
        stepCount: 1,
        elapsedMs: 10_698
      },
      15_698
    )
    const view = deriveProgressView(second, 15_698)!
    expect(view.fraction).toBe(0)
    expect(view.stalled).toBe(false)

    const zh = describeOperationProgress(second!.tagName, second!.progress, view, makeFmt('zh-CN'))
    expect(zh.summary).toBe('0% · 已上传 210.0 MB · 00:10')
    expect(zh.detail).toContain('0 / 12 个片段')
    expect(zh.detail).toContain('已上传 210.0 MB')
    expect(zh.detail).toContain('/秒')
    expect(zh.summary).not.toContain('220197993')

    const en = describeOperationProgress(second!.tagName, second!.progress, view, makeFmt('en-US'))
    expect(en.summary).toBe('0% · 210.0 MB uploaded · 00:10')
    expect(en.detail).toContain('0 / 12 fragments')
    expect(en.detail).toContain('210.0 MB uploaded')
  })

  it('formats push preparation, staging counts, growing totals, and finalized byte transfers cleanly', () => {
    const pushPrep = {
      tagName: 'branchPushFragmentProgress',
      progress: progress({
        unit: 'fragments',
        current: 0,
        totalFinal: false,
        stepIndex: 1,
        stepCount: 3,
        elapsedMs: 9_000
      }),
      progressAt: 0
    }
    const pushPrepView = deriveProgressView(pushPrep, 0)!
    expect(pushPrepView.fraction).toBeNull()
    expect(describeOperationProgress(pushPrep.tagName, pushPrep.progress, pushPrepView, makeFmt('zh-CN')).summary).toBe(
      '版本 1/3 · 正在准备… · 00:09'
    )

    const stage = {
      tagName: 'fileStageProgress',
      progress: progress({ unit: 'files', current: 1_203, totalFinal: false, elapsedMs: 4_000 }),
      progressAt: 0
    }
    const stageView = deriveProgressView(stage, 0)!
    expect(stageView.fraction).toBeNull()
    expect(describeOperationProgress(stage.tagName, stage.progress, stageView, makeFmt('zh-CN')).summary).toBe(
      '已暂存 1,203 个文件 · 00:04'
    )
    expect(describeOperationProgress(stage.tagName, stage.progress, stageView, makeFmt('en-US')).summary).toBe(
      '1,203 files staged · 00:04'
    )

    const growing = {
      tagName: 'revisionCommitProgress',
      progress: progress({ unit: 'files', current: 4_953, total: 15_877, totalFinal: false, elapsedMs: 3_000 }),
      progressAt: 0
    }
    const growingView = deriveProgressView(growing, 0)!
    expect(growingView.fraction).toBeNull()
    expect(growingView.approximate).toBe(true)
    expect(describeOperationProgress(growing.tagName, growing.progress, growingView, makeFmt('zh-CN')).summary).toBe(
      '4,953 / 15,877+ 个文件 · 00:03'
    )

    const bytesTransfer = {
      tagName: 'repositoryCloneProgress',
      progress: progress({
        unit: 'bytes',
        current: 84_885_372,
        total: 169_770_744,
        totalFinal: true,
        files: 18_462,
        filesTotal: 100_003,
        elapsedMs: 12_000
      }),
      progressAt: 0,
      rate: 10_485_760
    }
    const bytesView = deriveProgressView(bytesTransfer, 0)!
    expect(bytesView.fraction).toBeCloseTo(0.5)
    const bytesText = describeOperationProgress(
      bytesTransfer.tagName,
      bytesTransfer.progress,
      bytesView,
      makeFmt('zh-CN')
    )
    expect(bytesText.summary).toBe('50% · 81.0 MB / 161.9 MB · 00:12')
    expect(bytesText.detail).toContain('18,462 / 100,003 个文件')
    expect(bytesText.detail).toContain('10.0 MB/秒')
  })

  it('tracks elapsed time, stall warnings, rate smoothing, and ignores malformed frames', () => {
    const first = progress({ unit: 'bytes', current: 0, elapsedMs: 0 })
    const second = progress({ unit: 'bytes', current: 1_000, elapsedMs: 1_000 })
    const third = progress({ unit: 'bytes', current: 3_000, elapsedMs: 2_000 })
    const r1 = nextProgressRate(first, undefined, second)
    expect(r1).toBe(1_000)
    expect(nextProgressRate(second, r1, third)).toBeCloseTo(1_000 + 0.3 * (2_000 - 1_000))

    const p1 = progress({ unit: 'fragments', current: 0, bytes: 1_000, elapsedMs: 1_000 })
    const p2 = progress({ unit: 'fragments', current: 1, bytes: 5_000, elapsedMs: 3_000 })
    expect(nextProgressBytesRate(p1, undefined, p2)).toBe(2_000)

    const active = advanceOperationProgress(
      null,
      'branchPushFragmentProgress',
      { unit: 'fragments', current: 250, total: 1_000, totalFinal: true, elapsedMs: 30_000 },
      5_000
    )!
    // 非法帧不能冲掉已有结构化进度。
    expect(advanceOperationProgress(active, 'otherEvent', { foo: 123 }, 6_000)).toBe(active)

    const stalledView = deriveProgressView(active, 5_000 + PROGRESS_STALL_MS)!
    expect(stalledView.stalled).toBe(true)
    expect(stalledView.elapsedMs).toBe(30_000 + PROGRESS_STALL_MS)
    const text = describeOperationProgress(active.tagName, active.progress, stalledView, makeFmt('zh-CN'))
    expect(text.summary).toContain('已 15 秒无进展')
    expect(text.summary).toContain('00:45')
    expect(formatElapsed(3_661_000)).toBe('1:01:01')
  })
})
