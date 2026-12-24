import type { NativeReaderBranch, LoreRevisionHistoryEntry } from '../../types'

/**
 * 历史页可能只加载了一部分父节点。优先当前活动分支，只走第一父链并包含最近的
 * 分支点。遇到缺页、循环、远端或归档记录时都不能把未知来源默认为当前分支。
 */
export function branchFor(
  entry: Pick<LoreRevisionHistoryEntry, 'revision'>,
  branches: NativeReaderBranch[],
  entries: Pick<LoreRevisionHistoryEntry, 'revision' | 'parentIds'>[]
) {
  const byId = new Map(entries.map((e) => [e.revision, e]))
  const candidates = branches
    .filter((b) => !b.archived && !b.remote && b.latest)
    .sort((a, b) => Number(b.current) - Number(a.current))
  for (const branch of candidates) {
    const seen = new Set<string>()
    let id = branch.latest
    while (id && !seen.has(id)) {
      if (id === entry.revision) return branch.name
      if (id === branch.branchPoint) break
      seen.add(id)
      id = byId.get(id)?.parentIds[0] ?? null
    }
  }
  return ''
}

/** 拖放和键盘共用同一排序。拖动期间关闭的标签不得被旧事件重新插回会话。 */
export function reorderProjects(roots: string[], source: unknown, target: string, after: boolean): string[] {
  if (typeof source !== 'string' || source === target || !roots.includes(source) || !roots.includes(target))
    return roots
  const next = roots.filter((path) => path !== source)
  next.splice(next.indexOf(target) + Number(after), 0, source)
  return next.every((path, index) => path === roots[index]) ? roots : next
}
