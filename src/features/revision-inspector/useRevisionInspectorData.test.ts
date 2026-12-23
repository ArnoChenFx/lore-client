import { describe, expect, it } from 'bun:test'

import type { ChangeFile, Revision, RevisionFile } from '../../types'
import {
  isRevisionDiffRequestCurrent,
  projectRevisionInspector,
  revisionInspectorRetention
} from './useRevisionInspectorData'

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

const treeFile: RevisionFile = {
  id: 'tree-1',
  name: 'file.ts',
  path: 'src',
  size: '1 KB',
  contentClassification: { kind: 'text', source: 'utf8' }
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

  it('releases large resources when their inspector tab is inactive', () => {
    expect(revisionInspectorRetention('changes')).toEqual({ changes: true, files: false })
    expect(revisionInspectorRetention('tree')).toEqual({ changes: false, files: true })
  })

  it('hides stale async results from a previously selected revision', () => {
    const projection = projectRevisionInspector({
      repositoryPath: 'repo',
      revisionChangesRepositoryPath: 'repo',
      revisionFilesRepositoryPath: 'repo',
      applicationMode: 'tauri',
      selectedRevision: revision,
      demoRevisionFiles: [],
      revisionChanges: [change],
      revisionChangesRevisionId: 'revision-1',
      revisionFiles: [treeFile],
      revisionFilesRevisionId: 'revision-1'
    })

    expect(projection.visibleInspectorFiles).toEqual([])
    expect(projection.visibleRevisionFiles).toEqual([])
    expect(projection.revisionTreeReady).toBe(false)
    expect(projection.inspectorRevision).toBe(revision)
  })

  it('does not expose the previous workspace contents even for identical revision IDs', () => {
    const view = projectRevisionInspector({
      applicationMode: 'tauri',
      selectedRevision: revision,
      demoRevisionFiles: [],
      repositoryPath: 'other',
      revisionChangesRepositoryPath: 'first',
      revisionFilesRepositoryPath: 'first',
      revisionChanges: [change],
      revisionChangesRevisionId: revision.id,
      revisionFiles: [treeFile],
      revisionFilesRevisionId: revision.id
    })
    expect(view.revisionTreeReady).toBe(false)
    expect(view.visibleInspectorFiles).toEqual([])
    expect(view.visibleRevisionFiles).toEqual([])
    expect(view.inspectorRevision?.filesChanged).toBe(7)
  })

  it('updates only the loaded file count for real lightweight changes', () => {
    const projection = projectRevisionInspector({
      repositoryPath: 'repo',
      revisionChangesRepositoryPath: 'repo',
      revisionFilesRepositoryPath: 'repo',
      applicationMode: 'tauri',
      selectedRevision: revision,
      demoRevisionFiles: [],
      revisionChanges: [change],
      revisionChangesRevisionId: revision.id,
      revisionFiles: [treeFile],
      revisionFilesRevisionId: revision.id
    })

    expect(projection.inspectorRevision).toEqual({
      ...revision,
      filesChanged: 1
    })
    expect(projection.inspectorRevision?.additions).toBe(10)
    expect(projection.inspectorRevision?.deletions).toBe(4)
    expect(projection.revisionTreeReady).toBe(true)
  })

  it('derives demo summaries and immutable tree rows from fixture changes', () => {
    const projection = projectRevisionInspector({
      repositoryPath: 'repo',
      revisionChangesRepositoryPath: 'repo',
      revisionFilesRepositoryPath: 'repo',
      applicationMode: 'browser-demo',
      selectedRevision: revision,
      demoRevisionFiles: [change],
      revisionChanges: [],
      revisionChangesRevisionId: '',
      revisionFiles: [],
      revisionFilesRevisionId: ''
    })

    expect(projection.inspectorRevision).toEqual({
      ...revision,
      filesChanged: 1,
      additions: 3,
      deletions: 2
    })
    expect(projection.visibleRevisionFiles).toEqual([
      {
        id: 'revision-tree-change-1',
        name: 'file.ts',
        path: 'src',
        size: '—',
        contentClassification: { kind: 'unknown', source: 'deferred' }
      }
    ])
  })
})
