import type {
  Branch,
  LoreRevisionHistoryEntry,
  NativeReaderBranch,
  Repository,
  Revision,
  RevisionBranchPointer
} from '../../types'
import { parseCommitIdentity } from './identity'

/** 应用历史事实到当前界面的作者与指针投影，不再读取 Lore 原始事件。 */
export function projectRevisionHistory(
  entries: readonly LoreRevisionHistoryEntry[],
  repository: Pick<Repository, 'revision'>,
  branches: readonly (Branch | NativeReaderBranch)[] = []
): Revision[] {
  // 两个宿主都以批量历史为输入。只索引一次活动指针，避免为每条修订再遍历全部分支。
  const byRevision = new Map<string, (Branch | NativeReaderBranch)[]>()
  for (const branch of branches) {
    if (branch.archived || !branch.latest) continue
    const values = byRevision.get(branch.latest) ?? []
    values.push(branch)
    byRevision.set(branch.latest, values)
  }
  return entries.map((entry): Revision => {
    const id = entry.revision
    // 作者身份只来自该历史条目，不能使用当前仓库的提交身份回填。
    const historicalIdentity = entry.authorIdentity
    const { name, email } = parseCommitIdentity(historicalIdentity)
    const author = name || email
    const parentIds = entry.parentIds
    const parentCount = parentIds.length

    /*
     * Branch 是会移动的指针，不是 Revision 的历史归属。只把 `latest` 与当前
     * Revision 精确相等的活动 Branch 附着到这一行；同名的本地/远端 Branch
     * 依靠稳定 ID 与 kind 区分，不能从名称或图谱 lane 反推。
     */
    const branchPointers: RevisionBranchPointer[] = (byRevision.get(id) ?? [])
      .sort((left, right) => {
        if (Boolean(left.current) !== Boolean(right.current)) {
          return left.current ? -1 : 1
        }
        if (Boolean(left.remote) !== Boolean(right.remote)) {
          return left.remote ? 1 : -1
        }
        return left.name.localeCompare(right.name)
      })
      .map((branch) => ({
        id: branch.id,
        name: branch.name,
        kind: branch.remote ? ('remote' as const) : ('local' as const)
      }))

    /*
     * HEAD 表示当前 Instance 的真实 Revision 锚点，不是历史首行，也不是 Branch
     * latest 的别名。历史可以从 Branch tip 开始，而 HEAD 精确停在更早的任意行。
     */
    if (id === repository.revision) {
      branchPointers.push({
        id: 'head',
        name: 'HEAD',
        kind: 'head'
      })
    }

    return {
      id,
      shortId: id.slice(0, 8),
      title: entry.message,
      revisionNumber: entry.revisionNumber,
      committedAt: entry.committedAt,
      author,
      authorIdentity: historicalIdentity,
      authorEmail: email || undefined,
      initials: author.slice(0, 1).toLocaleUpperCase(),
      branchPointers,
      parentCount,
      parentIds,
      filesChanged: 0,
      additions: 0,
      deletions: 0
    }
  })
}
