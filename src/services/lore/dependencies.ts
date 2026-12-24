/** 文件依赖关系的增删查，以及依赖图的收集与加载。 */
import type {
  OperationContext,
  LoreDependencyGraphQuery,
  LoreDependencyQuery,
  LoreDependencySelection,
  LoreOperationResult
} from '../../types'
import { createOperationContext, withOperationRequest } from '../operationRequests'
import { runOperation } from './core'
import { collectFileDependencyGraph, parseFileDependencies } from './dependencyProjection'
export { collectFileDependencyGraph, parseFileDependencies } from './dependencyProjection'

/** 为文件增加一条依赖边，默认由 Lore 执行循环检测。 */
export async function addFileDependency(
  repositoryPath: string,
  sourcePath: string,
  dependencyPath: string,
  tags: string[],
  force = false,
  operationContext?: OperationContext
): Promise<LoreOperationResult> {
  return runOperation(
    'lore_file_dependency_add',
    {
      repositoryPath,
      sourcePath,
      dependencyPath,
      tags,
      force
    },
    operationContext
  )
}

/** 移除一条精确依赖边；传入的标签决定移除范围。 */
export async function removeFileDependency(
  repositoryPath: string,
  sourcePath: string,
  dependencyPath: string,
  tags: string[],
  operationContext?: OperationContext
): Promise<LoreOperationResult> {
  return runOperation(
    'lore_file_dependency_remove',
    {
      repositoryPath,
      sourcePath,
      dependencyPath,
      tags
    },
    operationContext
  )
}

/** 查询当前或指定不可变 Revision 的依赖关系。 */
export async function listFileDependencies(
  repositoryPath: string,
  paths: string[],
  options: LoreDependencySelection,
  reverse = false,
  revision?: string,
  operationContext?: OperationContext
): Promise<LoreDependencyQuery> {
  const result = await runOperation(
    'lore_file_dependency_list',
    {
      repositoryPath,
      paths,
      revision: revision?.trim() || null,
      recursive: options.recursive,
      reverse,
      tags: options.tags,
      depthLimit: options.depthLimit
    },
    operationContext
  )
  return parseFileDependencies(result.events, reverse, options.recursive, options.depthLimit)
}

/**
 * 在同一不可变 Revision 上加载可视化所需的精确边。
 *
 * 该函数复用现有 Tauri List 命令；每个 BFS 层只发起一次批量读取，不把人类可读
 * CLI 输出当作数据源。图节点达到上限后停止扩张并返回 truncated 标记。
 */
export async function loadFileDependencyGraph(
  repositoryPath: string,
  rootPaths: string[],
  options: LoreDependencySelection,
  reverse = false,
  revision = '',
  operationContext?: OperationContext
): Promise<LoreDependencyGraphQuery> {
  return withOperationRequest(operationContext ?? createOperationContext(repositoryPath), async (requestContext) => {
    return collectFileDependencyGraph(rootPaths, options, reverse, revision, (paths) =>
      listFileDependencies(
        repositoryPath,
        paths,
        {
          rootFiles: paths,
          tags: options.tags,
          recursive: false,
          // 非递归查询不会消费深度，但显式传 1 可以准确表达“只读直连边”的意图。
          depthLimit: 1
        },
        reverse,
        revision,
        requestContext
      )
    )
  })
}
