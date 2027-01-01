export const MAX_TEXT_SEARCH_MATCHES = 10_000
export const MAX_DIFF_SEARCH_DECORATIONS = 2_000

const MAX_MYERS_EDIT_DISTANCE = 1024

export interface TextSearchOptions {
  caseSensitive?: boolean
  maxMatches?: number
}

export interface LineMatchSpan {
  /** UTF-16 起始列号（从 0 开始，包含）。 */
  startCol: number
  /** UTF-16 结束列号（从 0 开始，不包含）。 */
  endCol: number
}

export interface TextMatchRange {
  /** UTF-16 起始偏移量（从 0 开始，包含）。 */
  start: number
  /** UTF-16 结束偏移量（从 0 开始，不包含）。 */
  end: number
}

export interface DiffSearchLine {
  side: 'old' | 'new'
  /** 0-based 行号：全文模式为文本行索引，补丁模式为文件行号减一。 */
  line: number
  text: string
}

export interface DiffSearchMatch extends LineMatchSpan {
  side: 'old' | 'new'
  line: number
}

export interface DiffSearchResult {
  matches: DiffSearchMatch[]
  truncated: boolean
}

export interface CsvCellMatch {
  /** 数据行索引（0-based）；表头命中为 -1。 */
  row: number
  /** 列索引（0-based）。 */
  col: number
}

export interface CsvSearchResult {
  matches: CsvCellMatch[]
  truncated: boolean
}

/** 按 `\n` 或 `\r\n` 拆分行，去掉行尾 `\r` 并忽略空输入。 */
export function splitSearchLines(text: string): string[] {
  if (!text) return []
  const raw = text.split('\n')
  if (raw[raw.length - 1] === '') raw.pop()
  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i]!
    if (line.endsWith('\r')) raw[i] = line.slice(0, -1)
  }
  return raw
}

/**
 * 在单段文本中查找所有非重叠匹配，返回精确的 UTF-16 偏移区间。
 * 大小写转换改变 UTF-16 长度（如 `İ`）时退回逐字符匹配，防止列号偏移。
 */
export function findTextRanges(text: string, query: string, options?: TextSearchOptions): TextMatchRange[] {
  const limit = options?.maxMatches ?? MAX_TEXT_SEARCH_MATCHES
  if (!text || !query || limit <= 0) return []
  const caseSensitive = Boolean(options?.caseSensitive)
  if (caseSensitive) {
    return findLiteralRanges(text, query, limit)
  }
  const loweredText = text.toLowerCase()
  const loweredQuery = query.toLowerCase()
  if (!loweredQuery) return []
  if (loweredText.length === text.length && loweredQuery.length === query.length) {
    return findLiteralRanges(loweredText, loweredQuery, limit)
  }
  return findFoldedRanges(text, loweredQuery, limit)
}

function findLiteralRanges(haystack: string, needle: string, limit: number): TextMatchRange[] {
  const matches: TextMatchRange[] = []
  let cursor = 0
  const step = needle.length
  while (cursor <= haystack.length - step && matches.length < limit) {
    const found = haystack.indexOf(needle, cursor)
    if (found < 0) break
    matches.push({ start: found, end: found + step })
    cursor = found + step
  }
  return matches
}

function findFoldedRanges(text: string, loweredQuery: string, limit: number): TextMatchRange[] {
  const matches: TextMatchRange[] = []
  const foldedChars: string[] = []
  const origStarts: number[] = []
  const origEnds: number[] = []
  let i = 0
  while (i < text.length) {
    const code = text.codePointAt(i)!
    const width = code > 0xffff ? 2 : 1
    const folded = String.fromCodePoint(code).toLowerCase()
    for (let j = 0; j < folded.length; j += 1) {
      foldedChars.push(folded[j]!)
      origStarts.push(i)
      origEnds.push(i + width)
    }
    i += width
  }
  const foldedText = foldedChars.join('')
  let cursor = 0
  const step = loweredQuery.length
  while (cursor <= foldedText.length - step && matches.length < limit) {
    const found = foldedText.indexOf(loweredQuery, cursor)
    if (found < 0) break
    const start = origStarts[found]!
    const end = origEnds[found + step - 1]!
    matches.push({ start, end })
    cursor = found + step
  }
  return matches
}

export interface TextMatchResult {
  ranges: TextMatchRange[]
  truncated: boolean
}

/** 查找文本中的所有非重叠 UTF-16 区间并准确标记是否超过上限被截断。 */
export function findTextRangesResult(text: string, query: string, options?: TextSearchOptions): TextMatchResult {
  const limit = options?.maxMatches ?? MAX_TEXT_SEARCH_MATCHES
  if (!text || !query || limit <= 0) return { ranges: [], truncated: false }
  const found = findTextRanges(text, query, { caseSensitive: options?.caseSensitive, maxMatches: limit + 1 })
  if (found.length > limit) {
    return { ranges: found.slice(0, limit), truncated: true }
  }
  return { ranges: found, truncated: false }
}

/** 在单行中查找所有匹配，返回 0-based UTF-16 列号区间。 */
export function findLineMatches(
  line: string,
  query: string,
  caseSensitive = false,
  maxMatches = MAX_TEXT_SEARCH_MATCHES
): LineMatchSpan[] {
  return findTextRanges(line, query, { caseSensitive, maxMatches }).map((range) => ({
    startCol: range.start,
    endCol: range.end
  }))
}

/**
 * 解码 Git C 风格引号转义路径（含八进制 UTF-8 字节序列如 `\346\226\207`），
 * 对齐 NSH `DiffView` 的 `unquote_name` 解析规则。
 */
export function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || raw.length < 2) return raw
  const bytes: number[] = []
  let i = 1
  while (i < raw.length) {
    const ch = raw.charCodeAt(i)
    if (ch === 34 /* '"' */) {
      if (i !== raw.length - 1) return raw
      return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes))
    }
    if (ch === 92 /* '\\' */) {
      if (i + 1 >= raw.length) return raw
      const next = raw.charCodeAt(i + 1)
      if (next >= 48 && next <= 55 /* '0'..'7' */) {
        if (i + 3 >= raw.length) return raw
        const d1 = raw.charCodeAt(i + 1) - 48
        const d2 = raw.charCodeAt(i + 2) - 48
        const d3 = raw.charCodeAt(i + 3) - 48
        if (d2 < 0 || d2 > 7 || d3 < 0 || d3 > 7) return raw
        bytes.push((d1 * 64 + d2 * 8 + d3) & 0xff)
        i += 4
        continue
      }
      i += 2
      switch (next) {
        case 97 /* 'a' */:
          bytes.push(0x07)
          break
        case 98 /* 'b' */:
          bytes.push(0x08)
          break
        case 102 /* 'f' */:
          bytes.push(0x0c)
          break
        case 110 /* 'n' */:
          bytes.push(0x0a)
          break
        case 114 /* 'r' */:
          bytes.push(0x0d)
          break
        case 116 /* 't' */:
          bytes.push(0x09)
          break
        case 118 /* 'v' */:
          bytes.push(0x0b)
          break
        case 92 /* '\\' */:
        case 34 /* '"' */:
          bytes.push(next)
          break
        default:
          return raw
      }
      continue
    }
    const code = raw.codePointAt(i)!
    const width = code > 0xffff ? 2 : 1
    const encoded = new TextEncoder().encode(String.fromCodePoint(code))
    for (let k = 0; k < encoded.length; k += 1) bytes.push(encoded[k]!)
    i += width
  }
  return raw
}

function stripPatchPrefix(path: string): string {
  const slash = path.indexOf('/')
  return slash === 1 ? path.slice(slash + 1) : path
}

function parsePatchHeaderName(raw: string): string | null {
  const tab = raw.indexOf('\t')
  const name = (tab >= 0 ? raw.slice(0, tab) : raw).trim()
  if (!name || name === '/dev/null' || name.startsWith('/dev/null ')) return null
  return stripPatchPrefix(unquoteGitPath(name))
}

/** 从单文件 unified patch 头部同步提取目标文件路径（含 C 引号转义与 mnemonic 前缀剥离）。 */
export function extractPatchHeaderPath(patch: string): string | null {
  let cursor = 0
  let lines = 0
  let fallbackFrom: string | null = null
  while (cursor < patch.length && lines < 12) {
    let end = patch.indexOf('\n', cursor)
    if (end < 0) end = patch.length
    const line = patch.slice(cursor, end > cursor && patch.charCodeAt(end - 1) === 13 ? end - 1 : end)
    if (line.startsWith('@@ ')) break
    if (line.startsWith('--- ')) {
      const source = parsePatchHeaderName(line.slice(4))
      if (source) fallbackFrom = source
    } else if (line.startsWith('+++ ')) {
      const target = parsePatchHeaderName(line.slice(4))
      if (target) return target
      if (fallbackFrom) return fallbackFrom
    }
    cursor = end + 1
    lines += 1
  }
  return fallbackFrom
}

/**
 * 解析单文件 unified patch 为旧侧、新侧与统一视图的搜索行列表。
 * 通过 hunk 行数精确判定块边界，避免正文删除 `-- ` 或新增 `++ ` 行被误认作文件头；
 * 统一视图中上下文行仅记入 `new` 侧一次，与 NSH `DiffView` 的渲染归属一致。
 */
export function parsePatchSearchLines(patch: string): {
  oldLines: DiffSearchLine[]
  newLines: DiffSearchLine[]
  unifiedLines: DiffSearchLine[]
} {
  const oldLines: DiffSearchLine[] = []
  const newLines: DiffSearchLine[] = []
  const unifiedLines: DiffSearchLine[] = []
  if (!patch) return { oldLines, newLines, unifiedLines }

  let oldLine = 0
  let newLine = 0
  let oldRemaining = 0
  let newRemaining = 0
  let inHunk = false
  for (const rawLine of splitSearchLines(patch)) {
    const hunk = rawLine.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
    if (hunk) {
      oldLine = Number(hunk[1]) - 1
      oldRemaining = hunk[2] !== undefined ? Number(hunk[2]) : 1
      newLine = Number(hunk[3]) - 1
      newRemaining = hunk[4] !== undefined ? Number(hunk[4]) : 1
      inHunk = oldRemaining > 0 || newRemaining > 0
      continue
    }
    if (!inHunk) continue
    if (rawLine.startsWith('\\')) continue
    if (rawLine.startsWith('-') && oldRemaining > 0) {
      const entry: DiffSearchLine = { side: 'old', line: oldLine, text: rawLine.slice(1) }
      oldLine += 1
      oldRemaining -= 1
      oldLines.push(entry)
      unifiedLines.push(entry)
    } else if (rawLine.startsWith('+') && newRemaining > 0) {
      const entry: DiffSearchLine = { side: 'new', line: newLine, text: rawLine.slice(1) }
      newLine += 1
      newRemaining -= 1
      newLines.push(entry)
      unifiedLines.push(entry)
    } else if ((rawLine.startsWith(' ') || rawLine === '') && oldRemaining > 0 && newRemaining > 0) {
      const content = rawLine.startsWith(' ') ? rawLine.slice(1) : ''
      oldLines.push({ side: 'old', line: oldLine, text: content })
      const newEntry: DiffSearchLine = { side: 'new', line: newLine, text: content }
      newLines.push(newEntry)
      unifiedLines.push(newEntry)
      oldLine += 1
      newLine += 1
      oldRemaining -= 1
      newRemaining -= 1
    }
    if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false
  }
  return { oldLines, newLines, unifiedLines }
}

/** 将全文文本转为某一侧的搜索行列表。 */
export function buildSideSearchLines(side: 'old' | 'new', text: string): DiffSearchLine[] {
  return splitSearchLines(text).map((line, index) => ({ side, line: index, text: line }))
}

function normalizeForCompare(line: string, ignoreWhitespace: boolean): string {
  if (!ignoreWhitespace) return line
  return line.replace(/\s+/g, '')
}

/**
 * 为全文展开模式下的 unified 视图构建去重且按展示顺序排列的搜索行列表。
 * 上下文行与新增行归属 `new` 侧，删除行归属 `old` 侧，与 NSH `DiffView` 一致。
 */
export function buildFullFileUnifiedSearchLines(
  oldText: string,
  newText: string,
  ignoreWhitespace = false
): DiffSearchLine[] {
  const oldLines = splitSearchLines(oldText)
  const newLines = splitSearchLines(newText)
  const oldKeys = ignoreWhitespace ? oldLines.map((line) => normalizeForCompare(line, true)) : oldLines
  const newKeys = ignoreWhitespace ? newLines.map((line) => normalizeForCompare(line, true)) : newLines

  let prefix = 0
  const minLen = Math.min(oldKeys.length, newKeys.length)
  while (prefix < minLen && oldKeys[prefix] === newKeys[prefix]) prefix += 1

  let suffix = 0
  const maxSuffix = minLen - prefix
  while (suffix < maxSuffix && oldKeys[oldKeys.length - 1 - suffix] === newKeys[newKeys.length - 1 - suffix]) {
    suffix += 1
  }

  const out: DiffSearchLine[] = []
  for (let i = 0; i < prefix; i += 1) {
    out.push({ side: 'new', line: i, text: newLines[i]! })
  }

  const midOldStart = prefix
  const midOldEnd = oldLines.length - suffix
  const midNewStart = prefix
  const midNewEnd = newLines.length - suffix
  const midOldKeys = oldKeys.slice(midOldStart, midOldEnd)
  const midNewKeys = newKeys.slice(midNewStart, midNewEnd)

  const ops = computeMyersDiff(midOldKeys, midNewKeys, MAX_MYERS_EDIT_DISTANCE)
  if (ops) {
    let oldCursor = midOldStart
    let newCursor = midNewStart
    for (const op of ops) {
      if (op === 'eq') {
        out.push({ side: 'new', line: newCursor, text: newLines[newCursor]! })
        oldCursor += 1
        newCursor += 1
      } else if (op === 'del') {
        out.push({ side: 'old', line: oldCursor, text: oldLines[oldCursor]! })
        oldCursor += 1
      } else {
        out.push({ side: 'new', line: newCursor, text: newLines[newCursor]! })
        newCursor += 1
      }
    }
  } else {
    // 超大差异超出 Myers 预算时按多重集过滤掉已出现在 new 中的相同行，避免上下文重复计数或阻塞 UI。
    const newCounts = new Map<string, number>()
    for (let i = midNewStart; i < midNewEnd; i += 1) {
      const key = newKeys[i]!
      newCounts.set(key, (newCounts.get(key) ?? 0) + 1)
    }
    for (let i = midOldStart; i < midOldEnd; i += 1) {
      const key = oldKeys[i]!
      const remaining = newCounts.get(key) ?? 0
      if (remaining > 0) newCounts.set(key, remaining - 1)
      else out.push({ side: 'old', line: i, text: oldLines[i]! })
    }
    for (let i = midNewStart; i < midNewEnd; i += 1) {
      out.push({ side: 'new', line: i, text: newLines[i]! })
    }
  }

  for (let i = suffix; i > 0; i -= 1) {
    const newIdx = newLines.length - i
    out.push({ side: 'new', line: newIdx, text: newLines[newIdx]! })
  }
  return out
}

type DiffOp = 'eq' | 'del' | 'ins'

function computeMyersDiff(oldLines: readonly string[], newLines: readonly string[], maxD: number): DiffOp[] | null {
  const n = oldLines.length
  const m = newLines.length
  if (n === 0 && m === 0) return []
  if (n === 0) return Array.from({ length: m }, () => 'ins' as const)
  if (m === 0) return Array.from({ length: n }, () => 'del' as const)

  const bound = Math.min(n + m, maxD)
  const offset = bound
  const trace: Int32Array[] = []
  const v = new Int32Array(2 * bound + 1)

  for (let d = 0; d <= bound; d += 1) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      const idx = offset + k
      let x: number
      if (k === -d || (k !== d && v[idx - 1]! < v[idx + 1]!)) {
        x = v[idx + 1]!
      } else {
        x = v[idx - 1]! + 1
      }
      let y = x - k
      while (x < n && y < m && oldLines[x] === newLines[y]) {
        x += 1
        y += 1
      }
      v[idx] = x
      if (x >= n && y >= m) {
        return backtrackMyers(trace, n, m, offset, d)
      }
    }
  }
  return null
}

function backtrackMyers(trace: readonly Int32Array[], n: number, m: number, offset: number, finalD: number): DiffOp[] {
  const reversed: DiffOp[] = []
  let x = n
  let y = m
  for (let d = finalD; d > 0; d -= 1) {
    const v = trace[d]!
    const k = x - y
    const idx = offset + k
    const prevK = k === -d || (k !== d && v[idx - 1]! < v[idx + 1]!) ? k + 1 : k - 1
    const prevX = v[offset + prevK]!
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      reversed.push('eq')
      x -= 1
      y -= 1
    }
    if (x === prevX) {
      reversed.push('ins')
      y -= 1
    } else {
      reversed.push('del')
      x -= 1
    }
  }
  while (x > 0 && y > 0) {
    reversed.push('eq')
    x -= 1
    y -= 1
  }
  reversed.reverse()
  return reversed
}

/** 在给定 Diff 搜索行集合中执行查找，并在达到上限时标记 `truncated`。 */
export function searchDiffLines(
  lines: readonly DiffSearchLine[],
  query: string,
  options?: TextSearchOptions
): DiffSearchResult {
  const maxMatches = options?.maxMatches ?? MAX_TEXT_SEARCH_MATCHES
  if (!query || !lines.length || maxMatches <= 0) return { matches: [], truncated: false }
  const caseSensitive = Boolean(options?.caseSensitive)
  const matches: DiffSearchMatch[] = []
  let truncated = false
  for (const entry of lines) {
    const remaining = maxMatches - matches.length
    if (remaining <= 0) {
      truncated = true
      break
    }
    // 多查 1 个以准确区分“恰好等于上限”和“存在更多匹配被截断”。
    const found = findTextRanges(entry.text, query, { caseSensitive, maxMatches: remaining + 1 })
    if (found.length > remaining) {
      truncated = true
      for (let i = 0; i < remaining; i += 1) {
        matches.push({ side: entry.side, line: entry.line, startCol: found[i]!.start, endCol: found[i]!.end })
      }
      break
    }
    for (const range of found) {
      matches.push({ side: entry.side, line: entry.line, startCol: range.start, endCol: range.end })
    }
  }
  return { matches, truncated }
}

/** 在 CSV 表头与数据单元格中查找匹配项。 */
export function searchCsvCells(
  headers: readonly string[],
  rows: readonly string[][],
  query: string,
  options?: TextSearchOptions
): CsvSearchResult {
  const maxMatches = options?.maxMatches ?? MAX_TEXT_SEARCH_MATCHES
  if (!query || maxMatches <= 0) return { matches: [], truncated: false }
  const caseSensitive = Boolean(options?.caseSensitive)
  const matches: CsvCellMatch[] = []
  const needle = caseSensitive ? query : query.toLowerCase()

  for (let col = 0; col < headers.length; col += 1) {
    const raw = headers[col] ?? ''
    const hay = caseSensitive ? raw : raw.toLowerCase()
    if (hay.includes(needle)) {
      if (matches.length >= maxMatches) return { matches, truncated: true }
      matches.push({ row: -1, col })
    }
  }
  for (let row = 0; row < rows.length; row += 1) {
    const cells = rows[row] ?? []
    for (let col = 0; col < cells.length; col += 1) {
      const raw = cells[col] ?? ''
      const hay = caseSensitive ? raw : raw.toLowerCase()
      if (hay.includes(needle)) {
        if (matches.length >= maxMatches) return { matches, truncated: true }
        matches.push({ row, col })
      }
    }
  }
  return { matches, truncated: false }
}

/** 计算循环跳转后的 0-based 匹配索引；无匹配时返回 -1。 */
export function stepSearchIndex(current: number, total: number, direction: 'next' | 'previous'): number {
  if (total <= 0) return -1
  if (current < 0 || current >= total) {
    return direction === 'next' ? 0 : total - 1
  }
  return direction === 'next' ? (current + 1) % total : (current - 1 + total) % total
}

/** 为超大量匹配限制高亮装饰数量，同时始终包含当前激活的匹配项。 */
export function pickVisibleSearchIndices(
  total: number,
  activeIndex: number,
  limit = MAX_DIFF_SEARCH_DECORATIONS
): number[] {
  if (total <= 0 || limit <= 0) return []
  const count = Math.min(total, limit)
  const indices: number[] = []
  for (let i = 0; i < count; i += 1) indices.push(i)
  if (activeIndex >= count && activeIndex < total) {
    indices.push(activeIndex)
  }
  return indices
}
