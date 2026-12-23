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

/** 将变更按直接父目录建立索引，避免展开或筛选每个目录时反复扫描全仓变更。 */
export function indexWorkspaceChanges(changes: readonly ChangeFile[]) {
  const changesByPath = new Map<string, ChangeFile>()
  const removedChildren = new Map<string, Map<string, WorkspaceFileNode>>()
  for (const change of changes) {
    const fullPath = changeFilePath(change)
    changesByPath.set(fullPath, change)
    if (change.status !== 'deleted') continue
    // 删除整棵目录后，磁盘枚举不再返回它。按每级路径段补齐可展开的只读祖先，
    // 只有最终叶子绑定真实变更，避免把一个文件的写动作套到整棵树。
    let parent = ''
    for (const name of fullPath.split('/')) {
      if (!name) break
      const path = parent ? parent + '/' + name : name
      const directory = path !== fullPath
      const siblings = removedChildren.get(parent) ?? new Map<string, WorkspaceFileNode>()
      if (!siblings.has(path))
        siblings.set(path, {
          entry: { path, name, kind: directory ? 'directory' : 'file', size: 0 },
          change: directory ? undefined : change,
          deletedOnly: true
        })
      removedChildren.set(parent, siblings)
      parent = path
    }
  }
  return { changesByPath, removedChildren }
}

export function mergeDirectoryEntriesWithChanges(
  directoryPath: string,
  diskEntries: readonly WorkspaceDirectoryEntry[],
  index: ReturnType<typeof indexWorkspaceChanges>
): WorkspaceFileNode[] {
  const { changesByPath, removedChildren } = index
  const seenPaths = new Set<string>()
  const nodes: WorkspaceFileNode[] = diskEntries.map((entry) => {
    seenPaths.add(entry.path)
    return {
      entry,
      change: entry.kind === 'file' ? changesByPath.get(entry.path) : undefined,
      deletedOnly: false
    }
  })

  for (const child of removedChildren.get(directoryPath)?.values() ?? []) {
    if (!seenPaths.has(child.entry.path)) nodes.push(child)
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
  const normalizedParent = directoryPath.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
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
