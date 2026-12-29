import { useCallback, useState } from 'react'

/** 单个仓库的提交说明草稿与是否已由用户主动编辑（含清空）的标记。 */
export interface CommitMessageDraft {
  message: string
  overridden: boolean
}

export const EMPTY_COMMIT_MESSAGE_DRAFT: CommitMessageDraft = {
  message: '',
  overridden: false
}

/** 从仓库快照投影出的最小草稿生命周期输入，供主壳层按仓库独立维护。 */
export interface RepositoryCommitDraftSource {
  repositoryKey: string
  conflictActive: boolean
}

interface RepositoryCommitDraftEntry {
  draft: CommitMessageDraft
  conflictActive: boolean
}

export type CommitMessageDraftStore = ReadonlyMap<string, RepositoryCommitDraftEntry>

/**
 * 按当前打开的仓库列表同步草稿存储，并处理冲突会话起止时的草稿规则。
 *
 * 1. 新冲突会话开始时复位 `overridden`，使默认冲突提交说明重新作为建议值生效。
 * 2. 冲突会话结束（完成提交或中止）时清空冲突草稿，避免污染下一次普通提交。
 * 3. 已关闭的仓库标签从存储中移除，避免会话内积累无用草稿。
 * 4. 若全部打开仓库的状态与上一轮完全一致，返回原 Map 引用避免多余渲染。
 */
export function reconcileCommitMessageDrafts(
  stored: CommitMessageDraftStore,
  repositories: readonly RepositoryCommitDraftSource[]
): CommitMessageDraftStore {
  let changed = false
  const next = new Map<string, RepositoryCommitDraftEntry>()

  for (const { repositoryKey, conflictActive } of repositories) {
    const previous = stored.get(repositoryKey)
    if (!previous) {
      if (conflictActive) {
        next.set(repositoryKey, { draft: EMPTY_COMMIT_MESSAGE_DRAFT, conflictActive: true })
        changed = true
      }
      continue
    }

    if (!previous.conflictActive && conflictActive) {
      const draft = previous.draft.overridden ? { ...previous.draft, overridden: false } : previous.draft
      next.set(repositoryKey, { draft, conflictActive: true })
      changed = true
      continue
    }

    if (previous.conflictActive && !conflictActive) {
      // 避免冲突收尾或中止后的草稿污染下一次普通提交。
      changed = true
      continue
    }

    next.set(repositoryKey, previous)
  }

  return changed || next.size !== stored.size ? next : stored
}

/**
 * 更新单个仓库的提交说明草稿。
 * 空草稿且无活动冲突时移除条目以保持存储精简。
 */
export function updateCommitMessageDraft(
  stored: CommitMessageDraftStore,
  repositoryKey: string,
  conflictActive: boolean,
  draft: CommitMessageDraft
): CommitMessageDraftStore {
  if (!repositoryKey) return stored
  const previous = stored.get(repositoryKey)
  if (
    previous &&
    previous.conflictActive === conflictActive &&
    previous.draft.message === draft.message &&
    previous.draft.overridden === draft.overridden
  ) {
    return stored
  }

  if (!conflictActive && draft.message === '' && !draft.overridden) {
    if (!previous) return stored
    const next = new Map(stored)
    next.delete(repositoryKey)
    return next
  }

  const next = new Map(stored)
  next.set(repositoryKey, { draft, conflictActive })
  return next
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
