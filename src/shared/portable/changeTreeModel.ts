import type { ChangeFile, RepositoryFileReference } from '../../types'

export type ChangeViewMode = 'flat' | 'tree'
export type ChangeTreeScope = 'unstaged' | 'staged' | 'revision'

interface ChangeTreeRowBase {
  id: string
  name: string
  path: string
  depth: number
  descendantIds: string[]
}

export type ChangeTreeRow = ChangeTreeRowBase &
  (
    | { kind: 'directory'; expanded: boolean; descendantFiles: ChangeFile[]; file?: undefined }
    | { kind: 'file'; file: ChangeFile; expanded?: undefined }
  )

export interface ChangeSelectionResult {
  selectedIds: string[]
  anchorId: string
}

export interface ChangeContextSelectionResult extends ChangeSelectionResult {
  primaryId: string
}

/** 文件路径发生变化时供各变更视图共享的精确展示语义。 */
export interface ChangePathTransition {
  sourcePath: string
  targetPath: string
  /** 同目录只改文件名属于重命名；父目录变化则属于移动。 */
  kind: 'moved' | 'renamed'
}

interface MutableDirectory {
  name: string
  path: string
  directories: Map<string, MutableDirectory>
  files: ChangeFile[]
  descendantFiles: ChangeFile[]
}

const pathCollator = new Intl.Collator('zh-CN', {
  numeric: true,
  sensitivity: 'base'
})

/**
 * 模块加载时用同一个 `zh-CN` Collator 为可见 ASCII（32..126）一次性构建主序秩表，
 * 使快路径与 `pathCollator` 在标点/数字/字母间保持严格一致的全序关系（满足传递性）。
 */
const ASCII_PATH_RANK = (() => {
  const table = new Uint8Array(128)
  const chars = Array.from({ length: 95 }, (_, index) => index + 32)
  chars.sort((a, b) => pathCollator.compare(String.fromCharCode(a), String.fromCharCode(b)))
  let rank = 1
  for (let i = 0; i < chars.length; i += 1) {
    if (i > 0 && pathCollator.compare(String.fromCharCode(chars[i - 1]), String.fromCharCode(chars[i])) !== 0) {
      rank += 1
    }
    table[chars[i]] = rank
  }
  return table
})()

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

/** 仅当路径含连续或首尾斜杠时才规范化，避免对万级规范相对路径反复 `split/filter/join`。 */
function normalizeTreeDirectoryPath(raw: string): string {
  if (!raw || raw === '.') return ''
  const len = raw.length
  if (raw.charCodeAt(0) !== 47 && raw.charCodeAt(len - 1) !== 47 && !raw.includes('//')) {
    return raw
  }
  return raw.split('/').filter(Boolean).join('/')
}

/**
 * 纯可见 ASCII 文件名走与 `zh-CN` numeric Collator 严格等价的零 ICU 快路径；
 * 遇到控制字符或非 ASCII 码点立即回退 `pathCollator`，保证全序与传递性一致。
 */
function comparePathSegmentNames(left: string, right: string): number {
  if (left === right) return 0
  let i = 0
  let j = 0
  const leftLen = left.length
  const rightLen = right.length
  while (i < leftLen && j < rightLen) {
    const a = left.charCodeAt(i)
    const b = right.charCodeAt(j)
    if (a < 32 || a > 126 || b < 32 || b > 126) {
      return pathCollator.compare(left, right)
    }
    if (isAsciiDigit(a) && isAsciiDigit(b)) {
      let iEnd = i + 1
      while (iEnd < leftLen && isAsciiDigit(left.charCodeAt(iEnd))) iEnd += 1
      let jEnd = j + 1
      while (jEnd < rightLen && isAsciiDigit(right.charCodeAt(jEnd))) jEnd += 1

      let iStart = i
      while (iStart < iEnd && left.charCodeAt(iStart) === 48) iStart += 1
      let jStart = j
      while (jStart < jEnd && right.charCodeAt(jStart) === 48) jStart += 1

      const leftDigits = iEnd - iStart
      const rightDigits = jEnd - jStart
      if (leftDigits !== rightDigits) return leftDigits - rightDigits
      for (let k = 0; k < leftDigits; k += 1) {
        const diff = left.charCodeAt(iStart + k) - right.charCodeAt(jStart + k)
        if (diff !== 0) return diff
      }
      i = iEnd
      j = jEnd
      continue
    }
    const ra = ASCII_PATH_RANK[a]
    const rb = ASCII_PATH_RANK[b]
    if (ra !== rb) return ra - rb
    i += 1
    j += 1
  }
  const leftRest = leftLen - i
  const rightRest = rightLen - j
  if (leftRest === 0 && rightRest === 0) return 0
  if (leftRest > 0) {
    const tail = left.charCodeAt(i)
    if (tail < 32 || tail > 126) return pathCollator.compare(left, right)
    return 1
  }
  const tail = right.charCodeAt(j)
  if (tail < 32 || tail > 126) return pathCollator.compare(left, right)
  return -1
}

/** 返回 Lore 使用的正斜杠仓库相对路径。 */
export function changeFilePath(file: RepositoryFileReference): string {
  return file.path === '.' ? file.name : `${file.path}/${file.name}`
}

/** 返回仓库相对路径的父目录；根目录文件统一使用 `.`。 */
export function repositoryPathDirectory(path: string): string {
  const separatorIndex = path.lastIndexOf('/')
  return separatorIndex >= 0 ? path.slice(0, separatorIndex) || '.' : '.'
}

/**
 * 将 Lore 已确认的 Move 来源转换为稳定的移动/重命名展示模型。
 *
 * 这里刻意要求 `renamed` 状态和非空 `previousPath` 同时存在。新增、删除或来源缺失
 * 时不能根据文件名、大小或内容相似度猜测，否则同内容资产会被错误合并成一次移动。
 */
export function changeFilePathTransition(file: ChangeFile): ChangePathTransition | null {
  const sourcePath = file.previousPath?.replaceAll('\\', '/')
  if (file.status !== 'renamed' || !sourcePath) return null

  const targetPath = changeFilePath(file)
  if (sourcePath === targetPath) return null

  return {
    sourcePath,
    targetPath,
    kind: repositoryPathDirectory(sourcePath) === repositoryPathDirectory(targetPath) ? 'renamed' : 'moved'
  }
}

/**
 * 展开文件写操作必须覆盖的全部仓库相对路径。
 *
 * 普通变更只包含当前路径；已经由 Lore 确认来源的移动/重命名同时包含旧、新路径，
 * 保证 Stage/Unstage 不会把一次原子路径变化拆成“删除尚未暂存、添加已经暂存”。
 */
export function changeFileOperationPaths(files: readonly ChangeFile[]): string[] {
  const paths = new Set<string>()
  for (const file of files) {
    const transition = changeFilePathTransition(file)
    if (transition) paths.add(transition.sourcePath)
    paths.add(changeFilePath(file))
  }
  return [...paths]
}

/** 文件和目录必须使用不同命名空间，才能保存彼此独立的视觉选区。 */
export function changeFileObjectId(fileId: string): string {
  return `file:${fileId}`
}

/** Stage 分区属于目录身份的一部分，避免同名路径在上下分区中互相高亮。 */
export function changeDirectoryObjectId(scope: ChangeTreeScope, path: string): string {
  return `directory:${scope}:${path}`
}

export function isChangeDirectoryObjectId(id: string): boolean {
  return id.startsWith('directory:')
}

/** 仅用于目录主选择的说明文案；路径自身即使包含冒号也会完整保留。 */
export function changeDirectoryPathFromObjectId(id: string): string | null {
  const match = id.match(/^directory:(?:unstaged|staged|revision):(.*)$/)
  return match?.[1] || null
}

/**
 * 把同一暂存分区的文件投影为可折叠树行。
 *
 * 折叠集合只影响目录子行是否输出，不改变文件 DTO 和选择集合，因此平铺/树视图
 * 切换、目录折叠或搜索变化都不会隐式丢失选择。
 */
export function buildChangeTreeRows(
  files: ChangeFile[],
  collapsedDirectories: ReadonlySet<string>,
  scope: ChangeTreeScope = 'unstaged'
): ChangeTreeRow[] {
  const root: MutableDirectory = {
    name: '',
    path: '',
    directories: new Map(),
    files: [],
    descendantFiles: []
  }

  for (const file of files) {
    let current = root
    let stoppedAtCollapsed = false
    const rawPath = file.path
    if (rawPath && rawPath !== '.') {
      let start = 0
      const len = rawPath.length
      while (start < len) {
        while (start < len && rawPath.charCodeAt(start) === 47) start += 1
        if (start >= len) break
        let end = rawPath.indexOf('/', start)
        if (end < 0) end = len
        const segment = rawPath.slice(start, end)
        start = end + 1

        const path = current.path ? `${current.path}/${segment}` : segment
        let child = current.directories.get(segment)
        if (!child) {
          child = {
            name: segment,
            path,
            directories: new Map(),
            files: [],
            descendantFiles: []
          }
          current.directories.set(segment, child)
        }
        // 每个祖先只追加一次，保留输入快照的顺序供目录动作直接使用。
        child.descendantFiles.push(file)
        // 已折叠目录的子树不会渲染为可见行，在此立即停止向下拆分，避免为上万隐藏文件构造数千嵌套目录节点。
        if (collapsedDirectories.has(path)) {
          stoppedAtCollapsed = true
          break
        }
        current = child
      }
    }
    if (!stoppedAtCollapsed) {
      current.files.push(file)
    }
  }

  const rows: ChangeTreeRow[] = []
  const visit = (directory: MutableDirectory, depth: number) => {
    const directories = [...directory.directories.values()].sort((left, right) =>
      comparePathSegmentNames(left.name, right.name)
    )
    for (const child of directories) {
      const expanded = !collapsedDirectories.has(child.path)
      rows.push({
        id: changeDirectoryObjectId(scope, child.path),
        kind: 'directory',
        name: child.name,
        path: child.path,
        depth,
        expanded,
        descendantIds: child.descendantFiles.map((file) => file.id),
        descendantFiles: child.descendantFiles
      })
      if (expanded) {
        visit(child, depth + 1)
      }
    }

    if (directory.files.length > 1) {
      directory.files.sort((left, right) => comparePathSegmentNames(left.name, right.name))
    }
    for (const file of directory.files) {
      rows.push({
        id: changeFileObjectId(file.id),
        kind: 'file',
        name: file.name,
        path: changeFilePath(file),
        depth,
        file,
        descendantIds: [file.id]
      })
    }
  }

  visit(root, 0)
  return rows
}

/**
 * 收集一组变更文件中出现的全部目录相对路径，供“全部收起”直接复用，
 * 无需构造完整展开的树行模型或执行排序。
 */
export function collectChangeDirectoryPaths(files: readonly ChangeFile[]): Set<string> {
  const directories = new Set<string>()
  for (const file of files) {
    let path = normalizeTreeDirectoryPath(file.path)
    while (path) {
      if (directories.has(path)) break
      directories.add(path)
      const separator = path.lastIndexOf('/')
      path = separator < 0 ? '' : path.slice(0, separator)
    }
  }
  return directories
}

/**
 * 不构造完整展开树行，直接从同一分区的文件列表中解析独立对象选区对应的真实文件集合。
 *
 * 保持与 `resolveSelectedChangeFiles` 完全一致的语义与输入文件顺序，避免上万个折叠变更
 * 为了响应一次点击或暂存动作而全量展开并排序整棵树。
 */
export function resolveSelectedChangeFilesDirect(
  selectedObjectIds: readonly string[],
  files: readonly ChangeFile[],
  scope: ChangeTreeScope
): ChangeFile[] {
  if (!selectedObjectIds.length || !files.length) return []
  const fileIds = new Set<string>()
  const dirPrefix = `directory:${scope}:`
  const directoryPaths: string[] = []
  for (const id of selectedObjectIds) {
    if (id.startsWith('file:')) {
      fileIds.add(id.slice(5))
    } else if (id.startsWith(dirPrefix)) {
      const dir = id.slice(dirPrefix.length)
      if (dir) directoryPaths.push(dir)
    }
  }
  if (!fileIds.size && !directoryPaths.length) return []
  const dirPathSet = directoryPaths.length ? new Set(directoryPaths) : null
  const matched: ChangeFile[] = []
  for (const file of files) {
    if (fileIds.has(file.id)) {
      matched.push(file)
      continue
    }
    if (!dirPathSet || !file.path || file.path === '.') continue
    let current = normalizeTreeDirectoryPath(file.path)
    while (current) {
      if (dirPathSet.has(current)) {
        matched.push(file)
        break
      }
      const separator = current.lastIndexOf('/')
      current = separator < 0 ? '' : current.slice(0, separator)
    }
  }
  return matched
}

/**
 * 返回一次仓库快照中仍然有效的全部选择对象。
 *
 * App 用它在刷新后清理已经消失或跨 Stage 移动的对象，避免留下不可见选区。
 */
export function collectChangeObjectIds(files: ChangeFile[]): Set<string> {
  // 选区校验只关心对象身份，无须排序、生成渲染行，或复制每一级目录的后代文件。
  const available = new Set<string>()
  for (const file of files) {
    available.add(changeFileObjectId(file.id))
    let path = normalizeTreeDirectoryPath(file.path)
    if (!path) continue
    const scope = file.staged ? 'staged' : 'unstaged'
    // 已登记的目录必然已登记所有祖先。相邻文件共享目录时到这里即可结束。
    while (path) {
      const id = changeDirectoryObjectId(scope, path)
      if (available.has(id)) break
      available.add(id)
      const separator = path.lastIndexOf('/')
      path = separator < 0 ? '' : path.slice(0, separator)
    }
  }
  return available
}

/**
 * 把独立对象选区解析为 Lore 可以处理的真实文件集合。
 *
 * 文件对象直接加入结果，目录对象只在这里展开后代；最终按原文件顺序去重，
 * 因此同时选择父目录、子目录和零散文件也不会重复执行写操作。
 */
export function resolveSelectedChangeFiles(
  selectedObjectIds: readonly string[],
  files: ChangeFile[],
  allTreeRows: readonly ChangeTreeRow[]
): ChangeFile[] {
  const selected = new Set(selectedObjectIds)
  const resolvedFileIds = new Set<string>()
  for (const row of allTreeRows) {
    if (!selected.has(row.id)) continue
    if (row.kind === 'file' && row.file) {
      resolvedFileIds.add(row.file.id)
    } else {
      for (const descendantId of row.descendantIds) {
        resolvedFileIds.add(descendantId)
      }
    }
  }
  return files.filter((file) => resolvedFileIds.has(file.id))
}

/**
 * 限制 Stage 分割比例，使上下列表都保留最小高度。
 *
 * 容器低于两个最小高度之和时回退到 50%，避免计算出互相冲突的边界。
 */
export function clampStageSplitRatio(ratio: number, availableHeight: number, minimumPanelHeight = 96): number {
  if (!Number.isFinite(ratio) || !Number.isFinite(availableHeight) || availableHeight <= minimumPanelHeight * 2) {
    return 0.5
  }
  const minimumRatio = minimumPanelHeight / availableHeight
  return Math.min(1 - minimumRatio, Math.max(minimumRatio, ratio))
}

/**
 * 计算桌面式文件选择。
 *
 * 普通点击替换选区，Ctrl/Cmd 点击增减单项，Shift 点击从锚点建立连续范围。
 * 返回独立数组，调用方可以安全写入 React 状态而不修改原集合。
 */
export function selectChangeFile(
  orderedIds: string[],
  selectedIds: readonly string[],
  clickedId: string,
  anchorId: string | null,
  options: { toggle: boolean; range: boolean }
): ChangeSelectionResult {
  if (options.range && anchorId) {
    const anchorIndex = orderedIds.indexOf(anchorId)
    const clickedIndex = orderedIds.indexOf(clickedId)
    if (anchorIndex >= 0 && clickedIndex >= 0) {
      const [start, end] = anchorIndex <= clickedIndex ? [anchorIndex, clickedIndex] : [clickedIndex, anchorIndex]
      const rangeIds = orderedIds.slice(start, end + 1)
      return {
        selectedIds: options.toggle ? [...new Set([...selectedIds, ...rangeIds])] : rangeIds,
        anchorId
      }
    }
  }

  if (options.toggle) {
    const next = new Set(selectedIds)
    if (next.has(clickedId)) {
      next.delete(clickedId)
    } else {
      next.add(clickedId)
    }
    return { selectedIds: [...next], anchorId: clickedId }
  }

  return { selectedIds: [clickedId], anchorId: clickedId }
}

/**
 * 计算右击对象后的上下文选区。
 *
 * 右击现有多选中的对象需要保留整组批量上下文，但右击对象本身必须成为主要项和
 * 后续 Shift 选择的锚点。若对象原本不在选区中，则按桌面列表语义改为单选该对象。
 */
export function selectChangeContext(selectedIds: readonly string[], contextId: string): ChangeContextSelectionResult {
  return {
    selectedIds: selectedIds.includes(contextId) ? [...selectedIds] : [contextId],
    primaryId: contextId,
    anchorId: contextId
  }
}
