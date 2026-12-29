import { describe, expect, it } from 'bun:test'

import {
  EMPTY_COMMIT_MESSAGE_DRAFT,
  reconcileCommitMessageDrafts,
  updateCommitMessageDraft,
  type CommitMessageDraftStore
} from './commitMessageDrafts'

describe('commitMessageDrafts', () => {
  it('keeps separate drafts per open repository and drops closed repositories', () => {
    let store: CommitMessageDraftStore = new Map()
    store = updateCommitMessageDraft(store, 'repo-a', false, { message: 'fix camera zoom', overridden: true })
    store = updateCommitMessageDraft(store, 'repo-b', false, { message: 'update docs', overridden: true })

    const unchanged = reconcileCommitMessageDrafts(store, [
      { repositoryKey: 'repo-a', conflictActive: false },
      { repositoryKey: 'repo-b', conflictActive: false }
    ])
    expect(unchanged).toBe(store)
    expect(unchanged.get('repo-a')?.draft).toEqual({ message: 'fix camera zoom', overridden: true })
    expect(unchanged.get('repo-b')?.draft).toEqual({ message: 'update docs', overridden: true })

    const pruned = reconcileCommitMessageDrafts(unchanged, [{ repositoryKey: 'repo-a', conflictActive: false }])
    expect(pruned.get('repo-a')?.draft).toEqual({ message: 'fix camera zoom', overridden: true })
    expect(pruned.get('repo-b')).toBeUndefined()
  })

  it('resets overridden when a conflict starts and clears the draft when the conflict ends', () => {
    let store: CommitMessageDraftStore = new Map()
    store = updateCommitMessageDraft(store, 'repo-a', false, { message: '', overridden: true })

    const conflictStarted = reconcileCommitMessageDrafts(store, [{ repositoryKey: 'repo-a', conflictActive: true }])
    expect(conflictStarted.get('repo-a')).toEqual({
      draft: { message: '', overridden: false },
      conflictActive: true
    })

    const editedConflict = updateCommitMessageDraft(conflictStarted, 'repo-a', true, {
      message: 'custom merge message',
      overridden: true
    })
    const stillInConflict = reconcileCommitMessageDrafts(editedConflict, [
      { repositoryKey: 'repo-a', conflictActive: true }
    ])
    expect(stillInConflict).toBe(editedConflict)
    expect(stillInConflict.get('repo-a')?.draft).toEqual({ message: 'custom merge message', overridden: true })

    const conflictEnded = reconcileCommitMessageDrafts(stillInConflict, [
      { repositoryKey: 'repo-a', conflictActive: false }
    ])
    expect(conflictEnded.get('repo-a')).toBeUndefined()
  })

  it('removes empty non-conflict entries when cleared after commit', () => {
    let store: CommitMessageDraftStore = new Map()
    store = updateCommitMessageDraft(store, 'repo-a', false, { message: 'draft text', overridden: true })
    expect(store.get('repo-a')).toBeDefined()

    const cleared = updateCommitMessageDraft(store, 'repo-a', false, EMPTY_COMMIT_MESSAGE_DRAFT)
    expect(cleared.get('repo-a')).toBeUndefined()
  })
})
