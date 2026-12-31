/** Tauri 和原生窗口共用的状态与补丁投影。保留目录删除、移动来源和真实冲突标记。 */
import { readMoveSourceFromPatch } from '../../shared/portable'
import type { LoreEvent, ChangeFile, ChangeStatus, FileHistoryEntry, WorkingTreeDiff } from '../../types'
import { formatBytes, readBoolean, readNumber, readString, readFileContentClassification } from './utils'

/**
 * 目录事件只在整目录删除且其下没有同一分区的变更时成行。
 *
 * Stage 整目录删除后 Lore 只报告目录本身，丢弃它会让待提交的删除在暂存区不可见。
 */
export function parseChanges(events: LoreEvent[]): ChangeFile[] {
  const statusEvents: LoreEvent[] = []
  const stagedDirs = new Set<string>()
  const unstagedDirs = new Set<string>()

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    if (event.tagName !== 'repositoryStatusFile') continue
    statusEvents.push(event)
    const path = readString(event.data.path)
    const dirSet = readBoolean(event.data.flagStaged) ? stagedDirs : unstagedDirs
    // 反向按目录层级登记并在已命中祖先处早停，避免大仓每轮轮询分配数万模板串与切片。
    for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
      const dir = path.slice(0, slash)
      if (dirSet.has(dir)) break
      dirSet.add(dir)
    }
  }

  const result: ChangeFile[] = []
  for (let i = 0; i < statusEvents.length; i += 1) {
    const event = statusEvents[i]
    const data = event.data
    const staged = readBoolean(data.flagStaged)
    const action = readString(data.action).toLowerCase()
    const rawPath = readString(data.path)
    if (readString(data.type).toLowerCase() === 'directory') {
      const dirSet = staged ? stagedDirs : unstagedDirs
      if (action !== 'delete' || dirSet.has(rawPath)) continue
    }
    const fullPath = rawPath || `unknown-${result.length}`
    const separatorIndex = fullPath.lastIndexOf('/')
    const status: ChangeStatus =
      action === 'add' || action === 'copy'
        ? 'added'
        : action === 'delete'
          ? 'deleted'
          : action === 'move'
            ? 'renamed'
            : 'modified'
    const fromPath = readString(data.fromPath)

    result.push({
      // 路径在一次仓库快照内唯一，使用它作为稳定 ID，视图切换和刷新后仍能保留选择。
      id: fullPath,
      path: separatorIndex >= 0 ? fullPath.slice(0, separatorIndex) : '.',
      name: separatorIndex >= 0 ? fullPath.slice(separatorIndex + 1) : fullPath,
      status,
      staged,
      additions: 0,
      deletions: 0,
      contentClassification: readFileContentClassification(data.contentClassification, 'unavailable'),
      size: formatBytes(readNumber(data.size)),
      previousPath: fromPath ? (fromPath.includes('\\') ? fromPath.replaceAll('\\', '/') : fromPath) : undefined,
      conflict: readBoolean(data.flagConflict),
      conflictUnresolved: readBoolean(data.flagConflictUnresolved)
    })
  }
  return result
}

export function parseFileHistory(events: LoreEvent[]): FileHistoryEntry[] {
  return events
    .filter((event) => event.tagName === 'fileHistory')
    .map((event): FileHistoryEntry => ({
      path: readString(event.data.path),
      /*
       * `fileHistory` 是 0.10.0 真正新增 `fromPath` 的事件（上游
       * `LoreFileHistoryEventData`），移动/重命名时给出真实来源路径，
       * 新增/修改/删除为空。空值不得回退成 `path`，否则会把普通修改伪装成移动。
       */
      fromPath: readString(event.data.fromPath),
      revision: readString(event.data.revision),
      revisionNumber: readNumber(event.data.revisionNumber),
      parent: Array.isArray(event.data.parent)
        ? event.data.parent.filter((value): value is string => typeof value === 'string')
        : [],
      size: readNumber(event.data.size),
      action: readString(event.data.action, 'keep').toLowerCase()
    }))
    .filter((entry) => entry.path.length > 0 && entry.revision.length > 0)
}

/** 仅在首个 hunk 头部之前检测 `Binary files differ`，避免扫完整份多 MB 补丁正文或把代码字面量误判为二进制。 */
function patchHeaderIndicatesBinary(patch: string): boolean {
  if (!patch) return false
  let cursor = 0
  const length = patch.length
  while (cursor <= length) {
    const end = patch.indexOf('\n', cursor)
    const lineEnd = end === -1 ? length : end
    if (patch.startsWith('@@', cursor)) return false
    if (patch.slice(cursor, lineEnd).includes('Binary files differ')) return true
    if (end === -1) break
    cursor = end + 1
  }
  return false
}

export function parseWorkingTreeDiffs(events: LoreEvent[]): WorkingTreeDiff[] {
  const result: WorkingTreeDiff[] = []
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    if (event.tagName !== 'fileDiff') continue
    const path = readString(event.data.path)
    if (!path) continue
    const patch = readString(event.data.patch)
    const action = readString(event.data.action, 'keep').toLowerCase()
    result.push({
      path,
      patch,
      action,
      /*
       * 移动来源只在补丁头的 `move from <路径>` 行里，事件本身没有该字段；
       * 仅在移动/重命名动作上读取，避免对非移动补丁做多余头部解析。
       */
      previousPath: action === 'move' ? readMoveSourceFromPatch(patch) : undefined,
      contentClassification: {
        kind: patchHeaderIndicatesBinary(patch) ? 'binary' : 'text',
        source: 'loreDiff'
      }
    })
  }
  return result
}
