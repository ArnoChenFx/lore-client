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
  const statusEvents = events.filter((event) => event.tagName === 'repositoryStatusFile')
  const directoriesWithChanges = new Set<string>()
  for (const event of statusEvents) {
    const path = readString(event.data.path)
    const staged = readBoolean(event.data.flagStaged)
    for (let index = path.indexOf('/'); index >= 0; index = path.indexOf('/', index + 1)) {
      directoriesWithChanges.add(`${staged}:${path.slice(0, index)}`)
    }
  }

  return statusEvents
    .filter(
      (event) =>
        readString(event.data.type).toLowerCase() !== 'directory' ||
        (readString(event.data.action).toLowerCase() === 'delete' &&
          !directoriesWithChanges.has(`${readBoolean(event.data.flagStaged)}:${readString(event.data.path)}`))
    )
    .map((event, index): ChangeFile => {
      const fullPath = readString(event.data.path, `unknown-${index}`)
      const separatorIndex = fullPath.lastIndexOf('/')
      const action = readString(event.data.action).toLowerCase()
      const status: ChangeStatus =
        action === 'add' || action === 'copy'
          ? 'added'
          : action === 'delete'
            ? 'deleted'
            : action === 'move'
              ? 'renamed'
              : 'modified'
      const contentClassification = readFileContentClassification(event.data.contentClassification, 'unavailable')

      return {
        // 路径在一次仓库快照内唯一，使用它作为稳定 ID，视图切换和刷新后仍能保留选择。
        id: fullPath,
        path: separatorIndex >= 0 ? fullPath.slice(0, separatorIndex) : '.',
        name: separatorIndex >= 0 ? fullPath.slice(separatorIndex + 1) : fullPath,
        status,
        staged: readBoolean(event.data.flagStaged),
        additions: 0,
        deletions: 0,
        contentClassification,
        size: formatBytes(readNumber(event.data.size)),
        previousPath: readString(event.data.fromPath).replaceAll('\\', '/') || undefined,
        conflict: readBoolean(event.data.flagConflict),
        conflictUnresolved: readBoolean(event.data.flagConflictUnresolved)
      }
    })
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

export function parseWorkingTreeDiffs(events: LoreEvent[]): WorkingTreeDiff[] {
  return events
    .filter((event) => event.tagName === 'fileDiff')
    .map((event): WorkingTreeDiff => {
      const patch = readString(event.data.patch)
      return {
        path: readString(event.data.path),
        patch,
        action: readString(event.data.action, 'keep').toLowerCase(),
        /*
         * 移动来源只在补丁头的 `move from <路径>` 行里，事件本身没有该字段；
         * 非移动/重命名动作没有这一行，因此 `undefined` 就是准确的“没有来源”。
         */
        previousPath: readMoveSourceFromPatch(patch),
        contentClassification: {
          kind: patch.includes('Binary files differ') ? 'binary' : 'text',
          source: 'loreDiff'
        }
      }
    })
    .filter((diff) => diff.path.length > 0)
}
