import { changeFilePath, compareEnglishNames } from '../../shared/portable'
import type { ChangeFile, RepositoryFileReference, WorkspaceDirectoryEntry } from '../../types'

export interface WorkspaceFileNode {
  entry: WorkspaceDirectoryEntry
  change?: ChangeFile
  deletedOnly: boolean
}

/** 浏览视图中工作区项相对当前 HEAD 修订的 Lore 跟踪状态。 */
export type WorkspaceTrackingState = 'changed' | 'tracked' | 'local' | 'unknown'

export interface WorkspaceTrackedIndex {
  files: Set<string>
  directories: Set<string>
}

/** 从当前 HEAD 修订的不可变文件树构建精确路径与祖先目录索引。 */
export function indexTrackedPaths(paths: Iterable<string>): WorkspaceTrackedIndex {
  const files = new Set<string>()
  const directories = new Set<string>()
  for (const raw of paths) {
    const path =
      raw.includes('\\') || raw.startsWith('/') || raw.endsWith('/')
        ? raw.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
        : raw
    if (!path) continue
    files.add(path)
    // 反向沿父目录剥离并在首个已登记祖先处早停，万级文件削减约 80% 路径切片分配。
    for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
      const dir = path.slice(0, slash)
      if (directories.has(dir)) break
      directories.add(dir)
    }
  }
  return { files, directories }
}

/**
 * 区分工作区浏览项与 Lore 当前版本的关系：
 * - `changed`：存在于当前 Status 变更列表（或目录包含未提交变更）
 * - `tracked`：存在于 HEAD 不可变文件树且无本地变更（与 Lore 当前修订一致）
 * - `local`：既无变更也不在 HEAD 不可变文件树中（纯本地或已被忽略）
 * - `unknown`：HEAD 文件树仍在加载或不可用，避免误标为纯本地
 */
export function resolveWorkspaceTrackingState(
  node: WorkspaceFileNode,
  trackedIndex: WorkspaceTrackedIndex | null,
  directoriesWithChanges: ReadonlySet<string>
): WorkspaceTrackingState {
  if (node.entry.kind === 'directory') {
    if (directoriesWithChanges.has(node.entry.path)) return 'changed'
    if (!trackedIndex) return 'unknown'
    return trackedIndex.directories.has(node.entry.path) ? 'tracked' : 'local'
  }
  if (node.change) return 'changed'
  if (!trackedIndex) return 'unknown'
  return trackedIndex.files.has(node.entry.path) ? 'tracked' : 'local'
}

function compareWorkspaceEntries(left: WorkspaceDirectoryEntry, right: WorkspaceDirectoryEntry): number {
  const leftRank = left.kind === 'file' ? 1 : 0
  const rightRank = right.kind === 'file' ? 1 : 0
  if (leftRank !== rightRank) return leftRank - rightRank
  return compareEnglishNames(left.name, right.name)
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

/**
 * 一个快照只保留每个目录的最新投影。更换快照时由调用方整体丢弃索引，
 * 选择文件、接收锁状态或输入筛选词时不重新合并和排序同一份磁盘列表。
 */
export function createDirectoryProjection(index: ReturnType<typeof indexWorkspaceChanges>) {
  const cache = new Map<
    string,
    { entries: readonly WorkspaceDirectoryEntry[] | undefined; nodes: WorkspaceFileNode[] }
  >()
  return (directory: string, entries?: readonly WorkspaceDirectoryEntry[]) => {
    const hit = cache.get(directory)
    if (hit && hit.entries === entries) return hit.nodes
    const nodes = mergeDirectoryEntriesWithChanges(directory, entries ?? [], index)
    cache.set(directory, { entries, nodes })
    return nodes
  }
}

function isDirectoryEntryMap(
  entries: Record<string, WorkspaceDirectoryEntry[]> | ReadonlyMap<string, WorkspaceDirectoryEntry[]>
): entries is ReadonlyMap<string, WorkspaceDirectoryEntry[]> {
  return entries instanceof Map
}

/** 对已加载项建立匹配路径集合。向上补齐祖先后，渲染时不必对每个祖先重复递归扫描后代。 */
export function matchingWorkspacePaths(
  query: string,
  entries: Record<string, WorkspaceDirectoryEntry[]> | ReadonlyMap<string, WorkspaceDirectoryEntry[]>,
  index: ReturnType<typeof indexWorkspaceChanges>
) {
  const filter = query.trim().toLocaleLowerCase()
  if (!filter) return null
  const matched = new Set<string>()
  const include = (path: string) => {
    if (!path.toLocaleLowerCase().includes(filter)) return
    let current = path
    while (current && !matched.has(current)) {
      matched.add(current)
      const slash = current.lastIndexOf('/')
      if (slash < 0) break
      current = current.slice(0, slash)
    }
  }
  const groups = isDirectoryEntryMap(entries) ? entries.values() : Object.values(entries)
  for (const children of groups) for (const child of children) include(child.path)
  for (const [path, file] of index.changesByPath) if (file.status === 'deleted') include(path)
  return matched
}

/** 收集所有包含本地变更的祖先目录路径，让未展开的文件夹也能显示状态标记。 */
export function collectDirectoriesWithChanges(changes: readonly ChangeFile[]): Set<string> {
  const directories = new Set<string>()
  for (const change of changes) {
    const fullPath = changeFilePath(change)
    for (let slash = fullPath.lastIndexOf('/'); slash > 0; slash = fullPath.lastIndexOf('/', slash - 1)) {
      const dir = fullPath.slice(0, slash)
      if (directories.has(dir)) break
      directories.add(dir)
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

/** 判断仓库相对路径是否为 Markdown 文档，用于浏览页提供渲染预览/原文切换。 */
export function isMarkdownFilePath(path: string): boolean {
  return /\.(?:md|markdown|mdown|mkd|mdx)$/i.test(path.trim())
}
