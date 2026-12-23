/** 工作区的暂存、差异、丢弃、提交、同步与打开操作。 */
import { readMoveSourceFromPatch } from '../../shared/lib'
import type {
  OperationContext,
  LoreDependencySelection,
  LoreEvent,
  LoreFileUnmergeableDecision,
  LoreFileUnmergeableEntry,
  LoreFileUnmergeableSource,
  LoreOperationResult,
  WorkingTreeDiff,
  WorkspaceDirectoryEntry
} from '../../types'
import { invokeLogged } from '../logging'
import { invokeCommand, runOperation } from './core'
import { readBoolean, readString } from './utils'

export async function stagePaths(
  repositoryPath: string,
  paths: string[],
  operationContext?: OperationContext
): Promise<LoreOperationResult> {
  return runOperation('lore_stage', { repositoryPath, paths }, operationContext)
}

/** 使用 Lore 原生移动语义原子暂存来源删除与目标新增。 */
export async function stageMove(
  repositoryPath: string,
  sourcePath: string,
  targetPath: string,
  operationContext?: OperationContext
): Promise<LoreOperationResult> {
  return runOperation('lore_stage_move', { repositoryPath, sourcePath, targetPath }, operationContext)
}

export async function unstagePaths(
  repositoryPath: string,
  paths: string[],
  operationContext?: OperationContext
): Promise<LoreOperationResult> {
  return runOperation('lore_unstage', { repositoryPath, paths }, operationContext)
}

/** 读取当前锚点 Revision 与工作区文件系统之间的真实 unified diff。 */
export async function loadWorkingTreeDiff(
  repositoryPath: string,
  paths: string[],
  options: {
    contextLines: number
    ignoreWhitespaceEol: boolean
    ignoreWhitespaceInline: boolean
  } = { contextLines: 3, ignoreWhitespaceEol: false, ignoreWhitespaceInline: false },
  operationContext?: OperationContext
): Promise<WorkingTreeDiff[]> {
  const result = await runOperation(
    'lore_workspace_diff',
    {
      repositoryPath,
      paths,
      contextLines: options.contextLines,
      ignoreWhitespaceEol: options.ignoreWhitespaceEol,
      ignoreWhitespaceInline: options.ignoreWhitespaceInline
    },
    operationContext
  )
  return parseWorkingTreeDiffs(result.events)
}

/** 丢弃明确选择的工作区文件变化；新增文件也由 Lore 在限定路径内清理。 */
export async function discardWorkspaceFiles(
  repositoryPath: string,
  paths: string[],
  revision: string,
  operationContext?: OperationContext
): Promise<LoreOperationResult> {
  return runOperation(
    'lore_discard_workspace_files',
    {
      repositoryPath,
      paths,
      revision
    },
    operationContext
  )
}

/** 将指定仓库相对路径恢复到目标 Revision，并保留 Lore 的完整事件结果。 */
export async function resetFilesToRevision(
  repositoryPath: string,
  paths: string[],
  revision: string,
  operationContext?: OperationContext
): Promise<LoreOperationResult> {
  return runOperation(
    'lore_file_reset',
    {
      repositoryPath,
      paths,
      revision
    },
    operationContext
  )
}

const FILE_UNMERGEABLE_SOURCES = new Set<LoreFileUnmergeableSource>([
  'neither',
  'file',
  'extensionList',
  'listUnavailable'
])

/** 从 `fileUnmergeable` 事件解析单文件不可合并状态及来源。 */
export function parseFileUnmergeableEntries(events: LoreEvent[]): LoreFileUnmergeableEntry[] {
  return events
    .filter((event) => event.tagName === 'fileUnmergeable')
    .map((event) => {
      const rawSource = readString(event.data.source)
      const source: LoreFileUnmergeableSource = FILE_UNMERGEABLE_SOURCES.has(rawSource as LoreFileUnmergeableSource)
        ? (rawSource as LoreFileUnmergeableSource)
        : 'unknown'
      return {
        path: readString(event.data.path),
        unmergeable: readBoolean(event.data.unmergeable),
        source
      }
    })
}

/** 读取指定路径在暂存修订中的不可合并状态及判定来源。 */
export async function showFileUnmergeable(
  repositoryPath: string,
  paths: string[],
  operationContext?: OperationContext
): Promise<LoreFileUnmergeableEntry[]> {
  const result = await runOperation('lore_file_unmergeable_show', { repositoryPath, paths }, operationContext)
  return parseFileUnmergeableEntries(result.events)
}

/** 为指定路径设置独立的不可合并决策并暂存到下次提交。 */
export async function setFileUnmergeable(
  repositoryPath: string,
  paths: string[],
  decision: LoreFileUnmergeableDecision,
  operationContext?: OperationContext
): Promise<LoreFileUnmergeableEntry[]> {
  const result = await runOperation('lore_file_unmergeable_set', { repositoryPath, paths, decision }, operationContext)
  return parseFileUnmergeableEntries(result.events)
}

export async function commitRevision(
  repositoryPath: string,
  message: string,
  defaultIdentity?: string,
  operationContext?: OperationContext
): Promise<LoreOperationResult> {
  return runOperation(
    'lore_commit',
    {
      repositoryPath,
      message,
      defaultIdentity: defaultIdentity?.trim() || null
    },
    operationContext
  )
}

export async function syncRepository(
  repositoryPath: string,
  dependency: LoreDependencySelection = { rootFiles: [], tags: [], recursive: false, depthLimit: 0 },
  operationContext?: OperationContext
): Promise<LoreOperationResult> {
  return runOperation(
    'lore_sync',
    {
      repositoryPath,
      dependencyRootFiles: dependency.rootFiles,
      dependencyTags: dependency.tags,
      dependencyRecursive: dependency.recursive,
      dependencyDepthLimit: dependency.depthLimit
    },
    operationContext
  )
}

export async function pushBranch(
  repositoryPath: string,
  branch?: string,
  operationContext?: OperationContext
): Promise<LoreOperationResult> {
  return runOperation(
    'lore_push',
    {
      repositoryPath,
      branch: branch || null
    },
    operationContext
  )
}

/** 按需读取仓库内单个目录的直接子项，避免大型工作区一次性扫描全盘。 */
export async function loadWorkspaceDirectoryEntries(
  repositoryPath: string,
  relativePath = '',
  operationContext?: OperationContext
): Promise<WorkspaceDirectoryEntry[]> {
  return invokeCommand<WorkspaceDirectoryEntry[]>(
    'lore_workspace_directory_entries',
    {
      repositoryPath,
      relativePath
    },
    operationContext
  )
}

/** 使用系统文件管理器定位当前 Lore 工作区。 */
export async function openWorkspace(repositoryPath: string, operationContext?: OperationContext): Promise<void> {
  await invokeLogged('lore_open_workspace', { repositoryPath }, operationContext)
}

/** 使用系统文件管理器选中仓库内文件；删除文件会由原生层退回到所在目录。 */
export async function revealWorkspaceFile(
  repositoryPath: string,
  relativePath: string,
  operationContext?: OperationContext
): Promise<void> {
  await invokeLogged(
    'lore_reveal_workspace_file',
    {
      repositoryPath,
      relativePath
    },
    operationContext
  )
}

/** 使用系统关联应用打开仓库内的现有文件。 */
export async function openWorkspaceFile(
  repositoryPath: string,
  relativePath: string,
  operationContext?: OperationContext
): Promise<void> {
  await invokeCommand<void>(
    'lore_open_workspace_file',
    {
      repositoryPath,
      relativePath
    },
    operationContext
  )
}

/**
 * 将选中路径或其扩展名安全追加到 `.loreignore`。
 *
 * `instanceOnly` 改为写入当前 Instance 自己的忽略文件（`<Lore 目录>/ignore`，Lore v0.14.0 起读取）：
 * 只对这个工作副本生效，从不提交，语法与 `.loreignore` 相同但只能排除。参数放在最后，保持既有调用不变。
 */
export async function ignoreWorkspacePaths(
  repositoryPath: string,
  paths: string[],
  byExtension: boolean,
  operationContext?: OperationContext,
  instanceOnly = false
): Promise<string[]> {
  return invokeCommand<string[]>(
    'lore_ignore_paths',
    {
      repositoryPath,
      paths,
      byExtension,
      instanceOnly
    },
    operationContext
  )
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
