import { describe, expect, it } from 'bun:test'

import { initialChanges } from '../../demo'
import { changeFileObjectId } from '../../shared/lib'
import {
  completeFileHistory,
  createChangeStagePlan,
  reconcileChangeSelection,
  selectionForSnapshot
} from './useLocalChangeActions'

describe('local change selection reconciliation', () => {
  it('keeps the primary target in the retained selection even when other files still exist', () => {
    const [first, second] = initialChanges.map((file) => changeFileObjectId(file.id))
    expect(reconcileChangeSelection(initialChanges, [first], second).primaryId).toBe(first)
  })

  it('isolates identical file IDs across workspaces and skips repeated snapshot work', () => {
    const ids = initialChanges.slice(0, 2).map((file) => changeFileObjectId(file.id))
    const a = { repositoryKey: 'A', files: initialChanges, selectedIds: ids, primaryId: ids[1] }
    expect(selectionForSnapshot('A', initialChanges, a)).toBe(a)
    expect(selectionForSnapshot('A', [...initialChanges], a).selectedIds).toEqual(ids)
    expect(selectionForSnapshot('B', initialChanges, a).selectedIds).toHaveLength(1)
    const empty = { ...a, selectedIds: [], primaryId: '' }
    expect(selectionForSnapshot('A', initialChanges, empty)).toBe(empty)
  })

  it('preserves available selections and the current primary object', () => {
    const first = changeFileObjectId(initialChanges[0].id)
    const second = changeFileObjectId(initialChanges[1].id)
    const selection = reconcileChangeSelection(initialChanges, [first, second], second)

    expect(selection).toEqual({ selectedIds: [first, second], primaryId: second })
  })

  it('falls back to an available change after a repository refresh', () => {
    const selection = reconcileChangeSelection(initialChanges, ['file:missing'], 'file:missing')

    expect(selection.selectedIds).toHaveLength(1)
    expect(selection.primaryId).toBe(selection.selectedIds[0])
  })

  it('clears the selection when the repository has no changes', () => {
    expect(reconcileChangeSelection([], ['file:missing'], 'file:missing')).toEqual({
      selectedIds: [],
      primaryId: ''
    })
  })
})

describe('file history ownership', () => {
  it('ignores late successes and errors after closing or reopening the same file', () => {
    const first = {
      owner: 'workspace',
      file: initialChanges[0],
      mode: 'history' as const,
      entries: [],
      error: null,
      loading: true
    }
    const reopened = { ...first }
    expect(completeFileHistory(null, first, [], null)).toBeNull()
    expect(completeFileHistory(reopened, first, [], 'late error')).toBe(reopened)
    expect(completeFileHistory(reopened, reopened, [], null)?.loading).toBe(false)
  })
})

describe('local change stage planning', () => {
  it('separates atomic moves from regular stage paths', () => {
    const plan = createChangeStagePlan([
      {
        id: 'move-target.txt',
        name: 'move-target.txt',
        path: 'next',
        contentClassification: { kind: 'text', source: 'utf8' },
        status: 'renamed',
        previousPath: 'old/move-source.txt',
        staged: false,
        additions: 0,
        deletions: 0
      },
      {
        id: 'regular.txt',
        name: 'regular.txt',
        path: 'docs',
        contentClassification: { kind: 'text', source: 'utf8' },
        status: 'modified',
        staged: false,
        additions: 1,
        deletions: 1
      }
    ])

    expect(plan).toEqual({
      regularPaths: ['docs/regular.txt'],
      moves: [{ sourcePath: 'old/move-source.txt', targetPath: 'next/move-target.txt' }]
    })
  })
})
