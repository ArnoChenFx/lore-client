import { describe, expect, it } from 'bun:test'

import type { ChangeFile, Revision } from '../../types'
import { isRevisionDiffRequestCurrent, projectRevisionInspector } from './useRevisionInspectorData'

const revision: Revision = {
  id: 'revision-2',
  shortId: 'revision',
  title: 'Current revision',
  revisionNumber: 1,
  author: 'Author',
  initials: 'AU',
  committedAt: Date.parse('2026-07-26T00:00:00.000Z'),
  branchPointers: [],
  parentCount: 1,
  parentIds: ['revision-1'],
  filesChanged: 7,
  additions: 10,
  deletions: 4
}

const change: ChangeFile = {
  contentClassification: { kind: 'unknown', source: 'deferred' },
  id: 'change-1',
  name: 'file.ts',
  path: 'src',
  status: 'modified',
  staged: false,
  additions: 3,
  deletions: 2
}

describe('revision inspector projection', () => {
  it('rejects a diff request retained from another repository tab', () => {
    expect(
      isRevisionDiffRequestCurrent({
        repositoryPath: 'E:\\Repos\\current',
        selectedRevisionId: 'revision-2',
        loadedRepositoryPath: 'E:\\Repos\\previous',
        loadedRevisionId: 'revision-2',
        primaryPath: 'src/file.ts',
        primaryFileSupportsTextDiff: true
      })
    ).toBe(false)
    expect(
      isRevisionDiffRequestCurrent({
        repositoryPath: 'E:\\Repos\\current',
        selectedRevisionId: 'revision-2',
        loadedRepositoryPath: 'E:\\Repos\\current',
        loadedRevisionId: 'revision-2',
        primaryPath: 'src/file.ts',
        primaryFileSupportsTextDiff: true
      })
    ).toBe(true)
    expect(
      isRevisionDiffRequestCurrent({
        repositoryPath: 'E:\\Repos\\current',
        selectedRevisionId: 'revision-2',
        loadedRepositoryPath: 'E:\\Repos\\current',
        loadedRevisionId: 'revision-2',
        primaryPath: 'Content/texture.png',
        primaryFileSupportsTextDiff: false
      })
    ).toBe(false)
  })

  it('hides stale async results from a previously selected revision', () => {
    const projection = projectRevisionInspector({
      applicationMode: 'tauri',
      selectedRevision: revision,
      demoRevisionFiles: [],
      revisionChanges: [change],
      revisionChangesRevisionId: 'revision-1'
    })

    expect(projection.visibleInspectorFiles).toEqual([])
    expect(projection.inspectorRevision).toBe(revision)
  })

  it('updates only the loaded file count for real lightweight changes', () => {
    const projection = projectRevisionInspector({
      applicationMode: 'tauri',
      selectedRevision: revision,
      demoRevisionFiles: [],
      revisionChanges: [change],
      revisionChangesRevisionId: revision.id
    })

    expect(projection.inspectorRevision).toEqual({
      ...revision,
      filesChanged: 1
    })
    expect(projection.inspectorRevision?.additions).toBe(10)
    expect(projection.inspectorRevision?.deletions).toBe(4)
  })

  it('derives demo summaries from fixture changes', () => {
    const projection = projectRevisionInspector({
      applicationMode: 'browser-demo',
      selectedRevision: revision,
      demoRevisionFiles: [change],
      revisionChanges: [],
      revisionChangesRevisionId: ''
    })

    expect(projection.inspectorRevision).toEqual({
      ...revision,
      filesChanged: 1,
      additions: 3,
      deletions: 2
    })
  })
})
