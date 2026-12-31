import { describe, expect, it } from 'bun:test'

import type { Revision } from '../../types'
import { calculateRevisionGraphLayout } from './revisionGraphLayout'
import { compareEnglishNames } from './sidebarPathTree'

function makeRevision(id: string, parentIds: string[]): Revision {
  return {
    id,
    shortId: id.slice(0, 8),
    title: id,
    revisionNumber: 1,
    committedAt: null,
    author: 'dev',
    initials: 'D',
    branchPointers: [],
    parentCount: parentIds.length,
    parentIds,
    filesChanged: 0,
    additions: 0,
    deletions: 0
  }
}

describe('revisionGraphLayout and compareEnglishNames optimizations', () => {
  it('bounds dangling lanes when pruning missing parents on filtered history', () => {
    const filtered = Array.from({ length: 40 }, (_, i) =>
      makeRevision(`merge-${i}`, [`missing-a-${i}`, `missing-b-${i}`])
    )
    const layout = calculateRevisionGraphLayout(filtered, { pruneMissingParents: true })
    expect(layout.rows).toHaveLength(40)
    expect(layout.laneCount).toBeLessThanOrEqual(2)
    // Even the last row must prune missing parents when pruneMissingParents is enabled.
    expect(layout.rows[39].lines.some((line) => line.bottomLane !== undefined)).toBe(false)
  })

  it('prunes missing parents on a single-row slice and keeps consistent node/edge color when first parent is pruned', () => {
    const single = calculateRevisionGraphLayout([makeRevision('solo', ['missing-parent'])], {
      pruneMissingParents: true
    })
    expect(single.rows[0].lines).toHaveLength(0)

    const keptSecondParent = calculateRevisionGraphLayout(
      [makeRevision('merge-top', ['missing-first', 'kept-second']), makeRevision('kept-second', [])],
      { pruneMissingParents: true }
    )
    const topRow = keptSecondParent.rows[0]
    expect(topRow.lines).toHaveLength(1)
    expect(topRow.lines[0].colorIndex).toBe(topRow.nodeColorIndex)
  })

  it('matches Intl.Collator en-US base ordering with deterministic tie-breaking across ASCII strings', () => {
    const collator = new Intl.Collator('en-US', { sensitivity: 'base' })
    const referenceCompare = (left: string, right: string) => {
      const primary = collator.compare(left, right)
      if (primary !== 0) return primary
      return left < right ? -1 : left > right ? 1 : 0
    }
    const samples = [
      'alpha',
      'Alpha',
      'ALPHA',
      'beta',
      'feature/a',
      'feature/B',
      'feature_1',
      'feature-2',
      '01-init',
      '10-final',
      'z-end',
      'A',
      'a',
      'aa',
      'aA',
      'ab',
      'a-b',
      'a_b'
    ]
    for (const left of samples) {
      for (const right of samples) {
        const fast = Math.sign(compareEnglishNames(left, right))
        const ref = Math.sign(referenceCompare(left, right))
        expect(fast).toBe(ref)
      }
    }
  })
})
