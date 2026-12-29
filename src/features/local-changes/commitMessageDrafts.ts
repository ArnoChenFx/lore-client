import { useCallback, useState } from 'react'

import {
  EMPTY_COMMIT_MESSAGE_DRAFT,
  reconcileCommitMessageDrafts,
  updateCommitMessageDraft,
  type CommitMessageDraft,
  type CommitMessageDraftStore,
  type RepositoryCommitDraftSource
} from '../../shared/portable'

export {
  EMPTY_COMMIT_MESSAGE_DRAFT,
  reconcileCommitMessageDrafts,
  updateCommitMessageDraft,
  type CommitMessageDraft,
  type CommitMessageDraftStore,
  type RepositoryCommitDraftSource
}

/**
 * 在应用壳层按仓库维护提交说明草稿，使切换一级标签或仓库标签时不再丢失未提交文本。
 */
export function useCommitMessageDrafts(
  repositories: readonly RepositoryCommitDraftSource[],
  activeRepositoryKey: string
) {
  const [stored, setStored] = useState<CommitMessageDraftStore>(() =>
    reconcileCommitMessageDrafts(new Map(), repositories)
  )
  const current = reconcileCommitMessageDrafts(stored, repositories)
  if (current !== stored) setStored(current)

  const activeSource = repositories.find((entry) => entry.repositoryKey === activeRepositoryKey)
  const activeConflict = activeSource?.conflictActive ?? false
  const commitMessageDraft = activeRepositoryKey
    ? (current.get(activeRepositoryKey)?.draft ?? EMPTY_COMMIT_MESSAGE_DRAFT)
    : EMPTY_COMMIT_MESSAGE_DRAFT

  const setCommitMessageDraft = useCallback(
    (draft: CommitMessageDraft) => {
      setStored((previous) => updateCommitMessageDraft(previous, activeRepositoryKey, activeConflict, draft))
    },
    [activeConflict, activeRepositoryKey]
  )

  return { commitMessageDraft, setCommitMessageDraft }
}
