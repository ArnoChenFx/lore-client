import { describe, expect, it } from 'bun:test'

import type { RepositorySnapshot } from '../../types'
import { classifyRepositoryMutationOutcome, hasConflict } from './repositoryMutationOutcome'

function createSnapshot(conflict: boolean): RepositorySnapshot {
  return {
    repository: {
      id: 'repository-id',
      name: 'demo',
      branch: 'main',
      revision: 'current-revision',
      path: 'E:\\Repositories\\demo',
      ahead: 0,
      behind: 0,
      online: true,
      remoteState: 'online',
      color: '#78a4ff',
      conflictCount: conflict ? 1 : 0,
      unresolvedConflictCount: conflict ? 1 : 0
    },
    branches: [],
    revisions: [],
    changes: conflict
      ? [
          {
            id: 'Content/Conflict.txt',
            path: 'Content',
            name: 'Conflict.txt',
            status: 'modified',
            staged: true,
            additions: 0,
            deletions: 0,
            contentClassification: { kind: 'text', source: 'utf8' },
            conflict: true,
            conflictUnresolved: true
          }
        ]
      : [],
    tags: [],
    conflictSession: conflict
      ? {
          kind: 'merge',
          currentRevision: 'current-revision',
          stagedRevision: 'staged-revision',
          incomingRevision: 'incoming-revision'
        }
      : null,
    loadedAt: '2026-07-25T00:00:00.000Z'
  }
}

describe('repository mutation outcome classification', () => {
  it('blocks ordinary file mutations throughout conflict resolution, including link-only sessions', () => {
    const snapshot = createSnapshot(false)
    expect(hasConflict(snapshot)).toBe(false)
    expect(hasConflict({ ...snapshot, changes: createSnapshot(true).changes })).toBe(true)
    const session = createSnapshot(true).conflictSession!
    expect(hasConflict({ ...snapshot, conflictSession: session })).toBe(true)
    const pin = { revision: 'r', branch: 'main', sourcePath: 'Content', flags: 0 }
    expect(
      hasConflict({
        ...snapshot,
        conflictSession: { ...session, linkConflicts: [{ linkPath: 'Art', mine: pin, theirs: pin }] }
      })
    ).toBe(true)
    expect(hasConflict({ ...snapshot, repository: { ...snapshot.repository, conflictCount: 1 } })).toBe(true)
  })
  it('reports a newly started merge conflict and routes to local changes', () => {
    const outcome = classifyRepositoryMutationOutcome(createSnapshot(false), createSnapshot(true), 'history')

    expect(outcome).toEqual({
      kind: 'conflictStarted',
      tone: 'warning',
      nextView: 'changes'
    })
  })

  it('preserves the caller view and completion semantics while the same conflict session remains active', () => {
    const outcome = classifyRepositoryMutationOutcome(createSnapshot(true), createSnapshot(true), 'changes')

    expect(outcome).toEqual({
      kind: 'completed',
      tone: 'success',
      nextView: 'changes'
    })
  })
})
