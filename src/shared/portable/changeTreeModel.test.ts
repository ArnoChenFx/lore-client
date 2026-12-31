import { describe, expect, it } from 'bun:test'

import type { ChangeFile } from '../../types'
import {
  buildChangeTreeRows,
  collectChangeDirectoryPaths,
  collectChangeObjectIds,
  clampStageSplitRatio,
  changeDirectoryObjectId,
  changeFileOperationPaths,
  changeFilePath,
  changeFilePathTransition,
  changeFileObjectId,
  resolveSelectedChangeFiles,
  resolveSelectedChangeFilesDirect,
  selectChangeContext,
  selectChangeFile
} from './changeTreeModel'

const files: ChangeFile[] = [
  {
    contentClassification: { kind: 'unknown', source: 'deferred' },
    id: 'content-a',
    path: 'Content/World',
    name: 'A.txt',
    status: 'modified',
    staged: false,
    additions: 1,
    deletions: 0
  },
  {
    contentClassification: { kind: 'unknown', source: 'deferred' },
    id: 'content-b',
    path: 'Content/World/Sub',
    name: 'B.txt',
    status: 'added',
    staged: false,
    additions: 2,
    deletions: 0
  },
  {
    contentClassification: { kind: 'unknown', source: 'deferred' },
    id: 'root',
    path: '.',
    name: 'README.md',
    status: 'modified',
    staged: false,
    additions: 1,
    deletions: 1
  }
]

describe('change object membership', () => {
  it('matches rendered object identities without sorting or materializing duplicate trees', () => {
    const snapshot = [...files, { ...files[0], id: 'staged', staged: true }, { ...files[0], id: 'root', path: '.' }]
    const rows = [
      ...buildChangeTreeRows(
        snapshot.filter((f) => !f.staged),
        new Set(),
        'unstaged'
      ),
      ...buildChangeTreeRows(
        snapshot.filter((f) => f.staged),
        new Set(),
        'staged'
      )
    ]
    expect(collectChangeObjectIds(snapshot)).toEqual(new Set(rows.map((row) => row.id)))
    for (const row of rows) {
      if (row.kind === 'directory')
        expect(row.descendantFiles).toEqual(snapshot.filter((file) => row.descendantIds.includes(file.id)))
    }
  })
})

describe('local changes tree projection', () => {
  it('builds directory levels and hides collapsed descendants while preserving their IDs', () => {
    const expanded = buildChangeTreeRows(files, new Set())
    expect(expanded.map((row) => row.path)).toEqual([
      'Content',
      'Content/World',
      'Content/World/Sub',
      'Content/World/Sub/B.txt',
      'Content/World/A.txt',
      'README.md'
    ])

    const collapsed = buildChangeTreeRows(files, new Set(['Content/World']))
    const world = collapsed.find((row) => row.path === 'Content/World')
    expect(world?.descendantIds.sort()).toEqual(['content-a', 'content-b'])
    expect(collapsed.some((row) => row.path.endsWith('A.txt'))).toBe(false)
  })

  it('preserves input order and file identity for directory actions across nested and collapsed rows', () => {
    const input = [files[1], files[2], files[0], { ...files[0], id: 'sibling', path: 'Other', name: 'Sibling.txt' }]
    const rows = buildChangeTreeRows(input, new Set(['Content/World']), 'unstaged')
    for (const row of rows) {
      if (row.kind !== 'directory') continue
      const expected = input.filter((file) => file.path === row.path || file.path.startsWith(`${row.path}/`))
      expect(row.descendantFiles).toEqual(expected)
      expect(row.descendantIds).toEqual(expected.map((file) => file.id))
      row.descendantFiles.forEach((file, index) => expect(file).toBe(expected[index]))
    }
    const world = rows.find((row) => row.path === 'Content/World')
    expect(world?.descendantIds).toEqual(['content-b', 'content-a'])
    expect(rows.some((row) => row.path === 'Content/World/Sub')).toBe(false)
    expect(input.map((file) => file.id)).toEqual(['content-b', 'root', 'content-a', 'sibling'])
  })

  it('does not prefix root file paths with an extra dot', () => {
    expect(changeFilePath(files[2])).toBe('README.md')
  })

  it('distinguishes an exact rename from a cross-directory move', () => {
    expect(
      changeFilePathTransition({
        ...files[0],
        id: 'renamed-file',
        path: 'Content/World',
        name: 'WorldSettings.txt',
        status: 'renamed',
        previousPath: 'Content/World/A.txt'
      })
    ).toEqual({
      sourcePath: 'Content/World/A.txt',
      targetPath: 'Content/World/WorldSettings.txt',
      kind: 'renamed'
    })

    expect(
      changeFilePathTransition({
        ...files[0],
        id: 'moved-file',
        path: 'Content/Config',
        name: 'A.txt',
        status: 'renamed',
        previousPath: 'Content/World/A.txt'
      })
    ).toEqual({
      sourcePath: 'Content/World/A.txt',
      targetPath: 'Content/Config/A.txt',
      kind: 'moved'
    })
  })

  it('does not infer a path transition without an exact source path', () => {
    expect(
      changeFilePathTransition({
        ...files[0],
        id: 'source-missing',
        status: 'renamed'
      })
    ).toBeNull()
    expect(
      changeFilePathTransition({
        ...files[0],
        id: 'ordinary-add',
        status: 'added',
        previousPath: 'Content/World/Old.txt'
      })
    ).toBeNull()
  })

  it('stages both exact identities when a rename only changes filename whitespace', () => {
    for (const source of ['asset ', ' asset', ' ']) {
      const file = { ...files[0], path: '.', name: 'asset', status: 'renamed' as const, previousPath: source }
      expect(changeFilePathTransition(file)).toEqual({ sourcePath: source, targetPath: 'asset', kind: 'renamed' })
      expect(changeFileOperationPaths([file])).toEqual([source, 'asset'])
    }
  })

  it('expands both sides of a move for stage operations', () => {
    expect(
      changeFileOperationPaths([
        {
          ...files[0],
          id: 'moved-file',
          path: 'Content/Config',
          name: 'A.txt',
          status: 'renamed',
          previousPath: 'Content/World/A.txt'
        },
        files[2]
      ])
    ).toEqual(['Content/World/A.txt', 'Content/Config/A.txt', 'README.md'])
  })
})

describe('local changes multi-selection', () => {
  const order = ['a', 'b', 'c', 'd']

  it('supports ordinary clicks and Ctrl-based addition or removal', () => {
    expect(
      selectChangeFile(order, ['a'], 'b', 'a', {
        toggle: false,
        range: false
      }).selectedIds
    ).toEqual(['b'])
    expect(
      selectChangeFile(order, ['a'], 'b', 'a', {
        toggle: true,
        range: false
      }).selectedIds
    ).toEqual(['a', 'b'])
    expect(
      selectChangeFile(order, ['a', 'b'], 'b', 'a', {
        toggle: true,
        range: false
      }).selectedIds
    ).toEqual(['a'])
  })

  it('supports contiguous Shift ranges from an anchor', () => {
    expect(
      selectChangeFile(order, ['b'], 'd', 'b', {
        toggle: false,
        range: true
      }).selectedIds
    ).toEqual(['b', 'c', 'd'])
  })

  it('promotes a right-clicked non-primary item while preserving the existing multi-selection', () => {
    expect(selectChangeContext(['a', 'b', 'c'], 'a')).toEqual({
      selectedIds: ['a', 'b', 'c'],
      primaryId: 'a',
      anchorId: 'a'
    })
    expect(selectChangeContext(['a', 'b', 'c'], 'd')).toEqual({
      selectedIds: ['d'],
      primaryId: 'd',
      anchorId: 'd'
    })
  })

  it('uses independent IDs for folders and files without deriving parent or child highlights', () => {
    const rows = buildChangeTreeRows(files, new Set(), 'unstaged')
    const objectOrder = rows.map((row) => row.id)
    const contentDirectory = changeDirectoryObjectId('unstaged', 'Content')
    const childFile = changeFileObjectId('content-a')

    const directorySelection = selectChangeFile(objectOrder, [], contentDirectory, null, {
      toggle: false,
      range: false
    })
    expect(directorySelection.selectedIds).toEqual([contentDirectory])
    expect(directorySelection.selectedIds).not.toContain(childFile)

    const fileSelection = selectChangeFile(objectOrder, [], childFile, null, { toggle: false, range: false })
    expect(fileSelection.selectedIds).toEqual([childFile])
    expect(fileSelection.selectedIds).not.toContain(contentDirectory)
  })

  it('uses a separate folder namespace for revision trees and workspace selections', () => {
    const revisionRows = buildChangeTreeRows(files, new Set(), 'revision')
    expect(revisionRows[0]?.id).toBe('directory:revision:Content')
    expect(revisionRows.map((row) => row.id)).not.toContain('directory:unstaged:Content')
  })

  it('keeps multiple folders independently selected and expands descendants only for actions', () => {
    const rows = buildChangeTreeRows(files, new Set(), 'unstaged')
    const objectOrder = rows.map((row) => row.id)
    const contentDirectory = changeDirectoryObjectId('unstaged', 'Content')
    const worldDirectory = changeDirectoryObjectId('unstaged', 'Content/World')
    const first = selectChangeFile(objectOrder, [], contentDirectory, null, { toggle: false, range: false })
    const multiple = selectChangeFile(objectOrder, first.selectedIds, worldDirectory, contentDirectory, {
      toggle: true,
      range: false
    })

    expect(multiple.selectedIds).toEqual([contentDirectory, worldDirectory])
    expect(resolveSelectedChangeFiles(multiple.selectedIds, files, rows).map((file) => file.id)).toEqual([
      'content-a',
      'content-b'
    ])
  })

  it('clamps the staging split ratio to preserve a usable height for both lists', () => {
    expect(clampStageSplitRatio(0.95, 400, 100)).toBe(0.75)
    expect(clampStageSplitRatio(0.05, 400, 100)).toBe(0.25)
    expect(clampStageSplitRatio(0.58, 400, 100)).toBe(0.58)
  })

  it('collects ancestor directories and resolves selections directly without materializing full trees', () => {
    expect(collectChangeDirectoryPaths(files)).toEqual(new Set(['Content', 'Content/World', 'Content/World/Sub']))
    const rows = buildChangeTreeRows(files, new Set(), 'unstaged')
    const selections = [
      [changeFileObjectId('content-a')],
      [changeDirectoryObjectId('unstaged', 'Content')],
      [changeDirectoryObjectId('unstaged', 'Content/World'), changeFileObjectId('root')],
      [changeDirectoryObjectId('unstaged', 'Content'), changeDirectoryObjectId('unstaged', 'Content/World/Sub')],
      [changeDirectoryObjectId('staged', 'Content')]
    ]
    for (const ids of selections) {
      expect(resolveSelectedChangeFilesDirect(ids, files, 'unstaged')).toEqual(
        resolveSelectedChangeFiles(ids, files, rows)
      )
    }
  })

  it('sorts ASCII numbers naturally and short-circuits deeply nested collapsed subtrees', () => {
    const nested: ChangeFile[] = [
      { ...files[0], id: 'f10', path: 'assets/a/b/c', name: 'item10.png' },
      { ...files[0], id: 'f2', path: 'assets/a/b/d', name: 'item2.png' },
      { ...files[0], id: 'r10', path: '.', name: 'note10.txt' },
      { ...files[0], id: 'r2', path: '.', name: 'note2.txt' },
      { ...files[0], id: 'cn', path: '.', name: '说明.txt' }
    ]
    const collapsed = buildChangeTreeRows(nested, new Set(['assets']), 'unstaged')
    expect(collapsed.map((row) => row.path)).toEqual(['assets', '说明.txt', 'note2.txt', 'note10.txt'])
    const assetsRow = collapsed[0]
    expect(assetsRow?.kind).toBe('directory')
    if (assetsRow?.kind === 'directory') {
      expect(assetsRow.descendantIds).toEqual(['f10', 'f2'])
      expect(assetsRow.descendantFiles.map((file) => file.id)).toEqual(['f10', 'f2'])
    }

    const expanded = buildChangeTreeRows(nested, new Set(), 'unstaged')
    const leafNames = expanded.filter((row) => row.kind === 'file').map((row) => row.name)
    expect(leafNames).toEqual(['item10.png', 'item2.png', '说明.txt', 'note2.txt', 'note10.txt'])
  })

  it('matches zh-CN numeric collator ordering across punctuation, leading zeros, and mixed scripts', () => {
    const names = [
      'a-1.ts',
      'a_1.ts',
      'a.1.ts',
      'a0.ts',
      'a1.ts',
      'a02.ts',
      'a10.ts',
      'a10x.ts',
      'a1x.ts',
      '中文.ts',
      'B.ts'
    ]
    const mixedFiles: ChangeFile[] = names.map((name, idx) => ({
      ...files[0],
      id: `m-${idx}`,
      path: '.',
      name
    }))
    const rows = buildChangeTreeRows(mixedFiles, new Set(), 'unstaged')
    const actual = rows.map((row) => row.name)
    const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
    const expected = [...names].sort((a, b) => collator.compare(a, b))
    expect(actual).toEqual(expected)
  })
})
