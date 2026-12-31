/**
 * 跨宿主共享的文本冲突规范化、解析与精确切片解决逻辑。
 *
 * Tauri 与 NSH 共用此模块，确保 Lore 粘连标记恢复、diff3 基线段识别、严格行坐标校验与
 * 原始 CRLF/LF 保留在两种桌面客户端中行为完全一致。
 */

export type PortableConflictChoice = 'current' | 'incoming' | 'both'

export interface ConflictFileContents {
  name: string
  contents: string
}

/** 单个冲突块的稳定行坐标与标记行投影，与 `@pierre/diffs` 的 action 形状兼容。 */
export interface ConflictRegionAction {
  conflictIndex: number
  hunkIndex: number
  startContentIndex: number
  endContentIndex: number
  endMarkerContentIndex: number
  conflict: {
    conflictIndex: number
    startLineIndex: number
    startLineNumber: number
    baseMarkerLineIndex?: number
    baseMarkerLineNumber?: number
    separatorLineIndex: number
    separatorLineNumber: number
    endLineIndex: number
    endLineNumber: number
  }
  markerLines: {
    start: string
    base?: string
    separator: string
    end: string
  }
}

export interface NormalizedLoreConflictContent {
  /** 可交给解析器与渲染器处理、每条标记都独占一行的正文。 */
  contents: string
  /** 因 Lore 粘连标记而补入换行后，该标记所在的零基行号。 */
  syntheticMarkerLineIndices: ReadonlySet<number>
}

export type ParsedConflictRegionsResult =
  | { status: 'ready'; normalized: NormalizedLoreConflictContent; regions: ConflictRegionAction[] }
  | { status: 'invalid' }

const STUCK_MARKER_PATTERN = /([^\r\n])((?:<{7,}|>{7,}|\|{7,})(?=[\t ]|\r?\n|$)|={7,}(?=\r?\n|$))/g
const EMPTY_SYNTHETIC_LINES: ReadonlySet<number> = new Set()

/**
 * 把 Lore 在“某一侧原文没有结尾换行”时粘到正文末尾的冲突标记恢复为独立行。
 *
 * 解析器只把行首的七字符标记识别为冲突结构；Lore 当前可能生成
 * `local text||||||| original`、`base=======` 或 `incoming>>>>>>> theirs`。这里仅在
 * 保留标记前补换行，不修改普通短序列，也不改写传给 Rust 乐观并发校验的原始正文。
 */
export function normalizeLoreConflictContent(content: string): NormalizedLoreConflictContent {
  // 先用低成本 indexOf 探测是否存在任意 7 字符冲突标记，无标记大文件零正则扫描直接返回。
  if (
    !content.includes('<<<<<<<') &&
    !content.includes('>>>>>>>') &&
    !content.includes('|||||||') &&
    !content.includes('=======')
  ) {
    return { contents: content, syntheticMarkerLineIndices: EMPTY_SYNTHETIC_LINES }
  }

  STUCK_MARKER_PATTERN.lastIndex = 0
  let firstMatch = STUCK_MARKER_PATTERN.exec(content)
  if (!firstMatch) {
    return { contents: content, syntheticMarkerLineIndices: EMPTY_SYNTHETIC_LINES }
  }

  const syntheticMarkerLineIndices = new Set<number>()
  let contents = ''
  let sourceIndex = 0
  let newlineCount = 0

  /** 统一累计输出和 LF 数量；行坐标均按 LF 推进零基行号。 */
  const append = (value: string) => {
    contents += value
    for (let index = value.indexOf('\n'); index >= 0; index = value.indexOf('\n', index + 1)) {
      newlineCount += 1
    }
  }

  while (firstMatch) {
    const matchIndex = firstMatch.index
    const contentBeforeMarkerEnd = matchIndex + firstMatch[1].length
    append(content.slice(sourceIndex, contentBeforeMarkerEnd))
    append('\n')
    // 补入 LF 后，下一个行号正好等于累计 LF 数；记录它以便解决时移除合成换行。
    syntheticMarkerLineIndices.add(newlineCount)
    append(firstMatch[2])
    sourceIndex = matchIndex + firstMatch[0].length
    firstMatch = STUCK_MARKER_PATTERN.exec(content)
  }
  append(content.slice(sourceIndex))

  return { contents, syntheticMarkerLineIndices }
}

const START_MARKER = /^<{7,}(?:[\t ]|$)/
const BASE_MARKER = /^\|{7,}(?:[\t ]|$)/
const SEPARATOR_MARKER = /^={7,}$/
const END_MARKER = /^>{7,}(?:[\t ]|$)/

function stripLineEnding(line: string): string {
  return line.replace(/\r?\n$/, '')
}

/**
 * 严格解析工作区文本中的冲突块（支持普通两段与 diff3 三段格式）。
 *
 * 遇到嵌套、乱序、未闭合标记或没有任何合法冲突块时返回 `invalid`，避免在外部编辑器改坏
 * 标记后执行破坏性切片写回。
 */
export function parseConflictRegions(rawContent: string): ParsedConflictRegionsResult {
  const normalized = normalizeLoreConflictContent(rawContent)
  const lines = normalized.contents === '' ? [] : normalized.contents.split(/(?<=\n)/)
  const regions: ConflictRegionAction[] = []

  let state: 'outside' | 'current' | 'base' | 'incoming' = 'outside'
  let startLineIndex = -1
  let baseMarkerLineIndex: number | undefined
  let separatorLineIndex = -1

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const lead = line.charCodeAt(0)
    // 99.9% 的普通代码行首字符不是 `<` (60)、`|` (124)、`=` (61)、`>` (62)，跳过行尾清洗与 4 次正则。
    if (lead !== 60 && lead !== 124 && lead !== 61 && lead !== 62) continue
    const bare = stripLineEnding(line)
    const isStart = lead === 60 && START_MARKER.test(bare)
    const isBase = lead === 124 && BASE_MARKER.test(bare)
    const isSeparator = lead === 61 && SEPARATOR_MARKER.test(bare)
    const isEnd = lead === 62 && END_MARKER.test(bare)

    if (state === 'outside') {
      if (isStart) {
        state = 'current'
        startLineIndex = index
        baseMarkerLineIndex = undefined
        separatorLineIndex = -1
      } else if (isBase || isSeparator || isEnd) {
        return { status: 'invalid' }
      }
      continue
    }

    if (state === 'current') {
      if (isStart || isEnd) return { status: 'invalid' }
      if (isBase) {
        baseMarkerLineIndex = index
        state = 'base'
      } else if (isSeparator) {
        separatorLineIndex = index
        state = 'incoming'
      }
      continue
    }

    if (state === 'base') {
      if (isStart || isBase || isEnd) return { status: 'invalid' }
      if (isSeparator) {
        separatorLineIndex = index
        state = 'incoming'
      }
      continue
    }

    if (isStart || isBase || isSeparator) return { status: 'invalid' }
    if (isEnd) {
      const conflictIndex = regions.length
      const conflict: ConflictRegionAction['conflict'] = {
        conflictIndex,
        startLineIndex,
        startLineNumber: startLineIndex + 1,
        separatorLineIndex,
        separatorLineNumber: separatorLineIndex + 1,
        endLineIndex: index,
        endLineNumber: index + 1
      }
      const markerLines: ConflictRegionAction['markerLines'] = {
        start: lines[startLineIndex],
        separator: lines[separatorLineIndex],
        end: lines[index]
      }
      if (baseMarkerLineIndex !== undefined) {
        conflict.baseMarkerLineIndex = baseMarkerLineIndex
        conflict.baseMarkerLineNumber = baseMarkerLineIndex + 1
        markerLines.base = lines[baseMarkerLineIndex]
      }
      regions.push({
        conflictIndex,
        hunkIndex: conflictIndex,
        startContentIndex: startLineIndex,
        endContentIndex: index,
        endMarkerContentIndex: index,
        conflict,
        markerLines
      })
      state = 'outside'
      startLineIndex = -1
      baseMarkerLineIndex = undefined
      separatorLineIndex = -1
    }
  }

  if (state !== 'outside' || regions.length === 0) {
    return { status: 'invalid' }
  }
  return { status: 'ready', normalized, regions }
}

/**
 * 根据已解析出的冲突区域，在经过预检的真实文件上生成解决后正文。
 *
 * 严格验证索引、顺序与四类标记，任何不一致都拒绝产生结果，避免破坏性写回。
 */
export function resolvePreparedConflict<T extends ConflictFileContents>(
  file: T,
  action: ConflictRegionAction,
  resolution: PortableConflictChoice,
  syntheticMarkerLineIndices: ReadonlySet<number> = new Set()
): T | undefined {
  const lines = file.contents === '' ? [] : file.contents.split(/(?<=\n)/)
  const { startLineIndex, baseMarkerLineIndex, separatorLineIndex, endLineIndex } = action.conflict
  const currentEndLineIndex = baseMarkerLineIndex ?? separatorLineIndex

  const indicesAreValid =
    Number.isInteger(startLineIndex) &&
    Number.isInteger(separatorLineIndex) &&
    Number.isInteger(endLineIndex) &&
    startLineIndex >= 0 &&
    startLineIndex < currentEndLineIndex &&
    currentEndLineIndex <= separatorLineIndex &&
    separatorLineIndex < endLineIndex &&
    endLineIndex < lines.length &&
    (baseMarkerLineIndex === undefined ||
      (Number.isInteger(baseMarkerLineIndex) &&
        startLineIndex < baseMarkerLineIndex &&
        baseMarkerLineIndex < separatorLineIndex))
  if (!indicesAreValid) return undefined

  const markerLinesAreValid =
    lines[startLineIndex] === action.markerLines.start &&
    lines[separatorLineIndex] === action.markerLines.separator &&
    lines[endLineIndex] === action.markerLines.end &&
    (baseMarkerLineIndex === undefined
      ? action.markerLines.base === undefined
      : lines[baseMarkerLineIndex] === action.markerLines.base)
  if (!markerLinesAreValid) return undefined

  /** 只移除规范化阶段明确补入的 LF；真实 LF/CRLF 绝不能被通用 trim 改写。 */
  const removeSyntheticEnding = (sourceLines: string[], boundaryMarkerLineIndex: number): string[] => {
    if (!syntheticMarkerLineIndices.has(boundaryMarkerLineIndex) || sourceLines.length === 0) return sourceLines
    const result = [...sourceLines]
    const lastIndex = result.length - 1
    const lastLine = result[lastIndex]
    if (!lastLine.endsWith('\n')) return sourceLines
    result[lastIndex] = lastLine.slice(0, -1)
    return result
  }

  const beforeLines = removeSyntheticEnding(lines.slice(0, startLineIndex), startLineIndex)
  const currentLines = removeSyntheticEnding(lines.slice(startLineIndex + 1, currentEndLineIndex), currentEndLineIndex)
  const incomingLines = removeSyntheticEnding(lines.slice(separatorLineIndex + 1, endLineIndex), endLineIndex)
  const selectedLines =
    resolution === 'current'
      ? currentLines
      : resolution === 'incoming'
        ? incomingLines
        : [...currentLines, ...incomingLines]

  return {
    ...file,
    contents: [...beforeLines, ...selectedLines, ...lines.slice(endLineIndex + 1)].join('')
  }
}
