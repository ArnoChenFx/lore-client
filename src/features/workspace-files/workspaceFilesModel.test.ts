import { describe, expect, it } from 'bun:test'

import type { ChangeFile, RepositoryFileReference, WorkspaceDirectoryEntry } from '../../types'
import {
  buildDemoDirectoryEntries,
  createDirectoryProjection,
  indexTrackedPaths,
  isMarkdownFilePath,
  matchingWorkspacePaths,
  collectDirectoriesWithChanges,
  mergeDirectoryEntriesWithChanges,
  indexWorkspaceChanges,
  resolveWorkspaceTrackingState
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

    const merged = mergeDirectoryEntriesWithChanges('', diskEntries, indexWorkspaceChanges(changes))
    expect(
      merged.map((node) => ({ path: node.entry.path, status: node.change?.status, deletedOnly: node.deletedOnly }))
    ).toEqual([
      { path: 'Source', status: undefined, deletedOnly: false },
      { path: 'README.md', status: 'modified', deletedOnly: false },
      { path: 'Removed.txt', status: 'deleted', deletedOnly: true }
    ])
  })

  it('reconstructs removed parents and never merges a whitespace-prefixed directory with its sibling', () => {
    const deleted = [' A/B', 'A/B'].map((path, index): ChangeFile => ({
      id: String(index),
      path,
      name: 'lost.txt',
      status: 'deleted',
      staged: true,
      additions: 0,
      deletions: 1,
      contentClassification: deferredText
    }))
    const root = mergeDirectoryEntriesWithChanges('', [], indexWorkspaceChanges(deleted))
    expect(root.map((node) => node.entry.path).sort()).toEqual([' A', 'A'])
    expect(root.every((node) => node.deletedOnly && node.entry.kind === 'directory' && !node.change)).toBe(true)
    expect(mergeDirectoryEntriesWithChanges(' A', [], indexWorkspaceChanges(deleted))[0].entry.path).toBe(' A/B')
    expect(mergeDirectoryEntriesWithChanges(' A/B', [], indexWorkspaceChanges(deleted))[0].change?.id).toBe('0')
    expect(mergeDirectoryEntriesWithChanges('A/B', [], indexWorkspaceChanges(deleted))[0].change?.id).toBe('1')
    expect(buildDemoDirectoryEntries(' A/B', deleted)[0].path).toBe(' A/B/lost.txt')
  })

  it('reuses sorted entries until their directory changes and finds loaded descendants once', () => {
    const index = indexWorkspaceChanges([])
    const project = createDirectoryProjection(index)
    const entries: WorkspaceDirectoryEntry[] = [{ path: 'Root/Lib/App.ts', name: 'App.ts', kind: 'file', size: 13 }]
    expect(project('Root/Lib', entries)).toBe(project('Root/Lib', entries))
    expect(project('Root/Lib', [{ ...entries[0], size: 28 }])[0].entry.size).toBe(28)
    expect(matchingWorkspacePaths('app.ts', { 'Root/Lib': entries }, index)).toEqual(
      new Set(['Root', 'Root/Lib', 'Root/Lib/App.ts'])
    )
    expect(matchingWorkspacePaths('  ', {}, index)).toBeNull()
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

  it('classifies changed, tracked, local-only, and unknown workspace nodes accurately', () => {
    const tracked = indexTrackedPaths(['src/main.zig', 'docs/readme.md'])
    const change: ChangeFile = {
      id: 'src/main.zig',
      path: 'src',
      name: 'main.zig',
      status: 'modified',
      staged: false,
      additions: 2,
      deletions: 1,
      contentClassification: deferredText
    }
    const dirtyDirs = collectDirectoriesWithChanges([change])

    const modifiedFile = {
      entry: { path: 'src/main.zig', name: 'main.zig', kind: 'file' as const, size: 10 },
      change,
      deletedOnly: false
    }
    const trackedFile = {
      entry: { path: 'docs/readme.md', name: 'readme.md', kind: 'file' as const, size: 20 },
      deletedOnly: false
    }
    const localFile = {
      entry: { path: '.vscode/extensions.json', name: 'extensions.json', kind: 'file' as const, size: 30 },
      deletedOnly: false
    }
    const dirtyDir = { entry: { path: 'src', name: 'src', kind: 'directory' as const, size: 0 }, deletedOnly: false }
    const trackedDir = {
      entry: { path: 'docs', name: 'docs', kind: 'directory' as const, size: 0 },
      deletedOnly: false
    }
    const localDir = {
      entry: { path: '.godot', name: '.godot', kind: 'directory' as const, size: 0 },
      deletedOnly: false
    }

    expect(resolveWorkspaceTrackingState(modifiedFile, tracked, dirtyDirs)).toBe('changed')
    expect(resolveWorkspaceTrackingState(trackedFile, tracked, dirtyDirs)).toBe('tracked')
    expect(resolveWorkspaceTrackingState(localFile, tracked, dirtyDirs)).toBe('local')
    expect(resolveWorkspaceTrackingState(dirtyDir, tracked, dirtyDirs)).toBe('changed')
    expect(resolveWorkspaceTrackingState(trackedDir, tracked, dirtyDirs)).toBe('tracked')
    expect(resolveWorkspaceTrackingState(localDir, tracked, dirtyDirs)).toBe('local')
    // HEAD 文件树未加载完成时保持 unknown，避免误将受跟踪文件标为仅本地。
    expect(resolveWorkspaceTrackingState(trackedFile, null, dirtyDirs)).toBe('unknown')
    expect(resolveWorkspaceTrackingState(modifiedFile, null, dirtyDirs)).toBe('changed')
  })

  it('detects Markdown file extensions case-insensitively', () => {
    expect(isMarkdownFilePath('README.md')).toBe(true)
    expect(isMarkdownFilePath('docs/zh-CN/04-guide.MD')).toBe(true)
    expect(isMarkdownFilePath('notes/design.markdown')).toBe(true)
    expect(isMarkdownFilePath('docs/component.mdx')).toBe(true)
    expect(isMarkdownFilePath('src/main.zig')).toBe(false)
    expect(isMarkdownFilePath('shaders/water.gdshader')).toBe(false)
  })
})
