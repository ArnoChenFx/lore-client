import { changeFilePath } from '../../shared/lib'
import type { ChangeFile, RepositoryFileReference, WorkspaceDirectoryEntry } from '../../types'

export interface WorkspaceFileNode {
  entry: WorkspaceDirectoryEntry
  change?: ChangeFile
  deletedOnly: boolean
}

function compareWorkspaceEntries(left: WorkspaceDirectoryEntry, right: WorkspaceDirectoryEntry): number {
  const leftRank = left.kind === 'file' ? 1 : 0
  const rightRank = right.kind === 'file' ? 1 : 0
  if (leftRank !== rightRank) return leftRank - rightRank
  const lowerOrder = left.name.toLocaleLowerCase('en-US').localeCompare(right.name.toLocaleLowerCase('en-US'))
  if (lowerOrder !== 0) return lowerOrder
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

/**
 * 合并单层磁盘目录项与当前目录的已删除变更。
 *
 * 本地删除的文件已经不在磁盘上，但对 Perforce 风格的工作区视图来说仍需要可见，
 * 以便用户识别待提交或可恢复的删除项。
 */
export function mergeDirectoryEntriesWithChanges(
  directoryPath: string,
  diskEntries: readonly WorkspaceDirectoryEntry[],
  changes: readonly ChangeFile[]
): WorkspaceFileNode[] {
  const changesByPath = new Map<string, ChangeFile>()
  for (const change of changes) {
    changesByPath.set(changeFilePath(change), change)
  }

  const seenPaths = new Set<string>()
  const nodes: WorkspaceFileNode[] = diskEntries.map((entry) => {
    seenPaths.add(entry.path)
    return {
      entry,
      change: entry.kind === 'file' ? changesByPath.get(entry.path) : undefined,
      deletedOnly: false
    }
  })

  const normalizedParent = directoryPath
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/g, '')
  for (const change of changes) {
    if (change.status !== 'deleted') continue
    const fullPath = changeFilePath(change)
    const parent = change.path === '.' ? '' : change.path.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
    if (parent !== normalizedParent || seenPaths.has(fullPath)) continue
    seenPaths.add(fullPath)
    nodes.push({
      entry: {
        path: fullPath,
        name: change.name,
        kind: 'file',
        size: 0
      },
      change,
      deletedOnly: true
    })
  }

  nodes.sort((left, right) => compareWorkspaceEntries(left.entry, right.entry))
  return nodes
}

/** 收集所有包含本地变更的祖先目录路径，让未展开的文件夹也能显示状态标记。 */
export function collectDirectoriesWithChanges(changes: readonly ChangeFile[]): Set<string> {
  const directories = new Set<string>()
  for (const change of changes) {
    const fullPath = changeFilePath(change)
    for (let index = fullPath.indexOf('/'); index >= 0; index = fullPath.indexOf('/', index + 1)) {
      directories.add(fullPath.slice(0, index))
    }
  }
  return directories
}

/** 浏览器演示模式没有本地文件系统，用夹具文件列表按需投影单层目录内容。 */
export function buildDemoDirectoryEntries(
  directoryPath: string,
  files: readonly RepositoryFileReference[]
): WorkspaceDirectoryEntry[] {
  const normalizedParent = directoryPath
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/g, '')
  const prefix = normalizedParent ? `${normalizedParent}/` : ''
  const entries = new Map<string, WorkspaceDirectoryEntry>()

  for (const file of files) {
    const fullPath = file.path === '.' || !file.path ? file.name : `${file.path}/${file.name}`
    if (prefix && !fullPath.startsWith(prefix)) continue
    const remainder = prefix ? fullPath.slice(prefix.length) : fullPath
    if (!remainder) continue
    const slashIndex = remainder.indexOf('/')
    if (slashIndex >= 0) {
      const folderName = remainder.slice(0, slashIndex)
      const folderPath = prefix ? `${prefix}${folderName}` : folderName
      if (!entries.has(folderPath)) {
        entries.set(folderPath, {
          path: folderPath,
          name: folderName,
          kind: 'directory',
          size: 0
        })
      }
    } else if (!entries.has(fullPath)) {
      entries.set(fullPath, {
        path: fullPath,
        name: remainder,
        kind: 'file',
        size: 1024
      })
    }
  }

  return [...entries.values()].sort(compareWorkspaceEntries)
}
