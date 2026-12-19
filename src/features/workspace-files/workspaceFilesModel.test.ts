import { describe, expect, it } from 'bun:test'

import type { ChangeFile, RepositoryFileReference, WorkspaceDirectoryEntry } from '../../types'
import {
  buildDemoDirectoryEntries,
  collectDirectoriesWithChanges,
  mergeDirectoryEntriesWithChanges
} from './workspaceFilesModel'

const deferredText = { kind: 'text', source: 'deferred' } as const

describe('workspaceFilesModel', () => {
  it('merges disk entries with deleted changes and preserves directories-first sorting', () => {
    const diskEntries: WorkspaceDirectoryEntry[] = [
      { path: 'Source', name: 'Source', kind: 'directory', size: 0 },
      { path: 'README.md', name: 'README.md', kind: 'file', size: 42 }
    ]
    const changes: ChangeFile[] = [
      {
        id: 'README.md',
        path: '.',
        name: 'README.md',
        status: 'modified',
        staged: false,
        additions: 1,
        deletions: 0,
        contentClassification: deferredText
      },
      {
        id: 'Removed.txt',
        path: '.',
        name: 'Removed.txt',
        status: 'deleted',
        staged: true,
        additions: 0,
        deletions: 5,
        contentClassification: deferredText
      },
      {
        id: 'Source/Other.txt',
        path: 'Source',
        name: 'Other.txt',
        status: 'deleted',
        staged: false,
        additions: 0,
        deletions: 2,
        contentClassification: deferredText
      }
    ]

    const merged = mergeDirectoryEntriesWithChanges('', diskEntries, changes)
    expect(
      merged.map((node) => ({ path: node.entry.path, status: node.change?.status, deletedOnly: node.deletedOnly }))
    ).toEqual([
      { path: 'Source', status: undefined, deletedOnly: false },
      { path: 'README.md', status: 'modified', deletedOnly: false },
      { path: 'Removed.txt', status: 'deleted', deletedOnly: true }
    ])
  })

  it('collects all ancestor directories containing local changes', () => {
    const changes: ChangeFile[] = [
      {
        id: 'Salt/Content/UI/Main.uasset',
        path: 'Salt/Content/UI',
        name: 'Main.uasset',
        status: 'modified',
        staged: false,
        additions: 0,
        deletions: 0,
        contentClassification: deferredText
      }
    ]

    expect([...collectDirectoriesWithChanges(changes)].sort()).toEqual(['Salt', 'Salt/Content', 'Salt/Content/UI'])
  })

  it('projects one directory level at a time in browser demo mode', () => {
    const files: RepositoryFileReference[] = [
      { id: '1', path: '.', name: 'README.md', contentClassification: deferredText },
      { id: '2', path: 'Source/Core', name: 'App.ts', contentClassification: deferredText },
      { id: '3', path: 'Source/UI', name: 'View.tsx', contentClassification: deferredText }
    ]

    expect(buildDemoDirectoryEntries('', files).map((entry) => `${entry.kind}:${entry.path}`)).toEqual([
      'directory:Source',
      'file:README.md'
    ])
    expect(buildDemoDirectoryEntries('Source', files).map((entry) => `${entry.kind}:${entry.path}`)).toEqual([
      'directory:Source/Core',
      'directory:Source/UI'
    ])
    expect(buildDemoDirectoryEntries('Source/Core', files).map((entry) => `${entry.kind}:${entry.path}`)).toEqual([
      'file:Source/Core/App.ts'
    ])
  })
})
