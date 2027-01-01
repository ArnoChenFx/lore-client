import { describe, expect, it } from 'bun:test'

import {
  buildFullFileUnifiedSearchLines,
  buildSideSearchLines,
  extractPatchHeaderPath,
  findLineMatches,
  findTextRanges,
  findTextRangesResult,
  parsePatchSearchLines,
  pickVisibleSearchIndices,
  searchCsvCells,
  searchDiffLines,
  splitSearchLines,
  stepSearchIndex,
  unquoteGitPath
} from './textSearch'

describe('textSearch', () => {
  it('splits LF and CRLF text cleanly without leaving a phantom trailing empty line', () => {
    expect(splitSearchLines('')).toEqual([])
    expect(splitSearchLines('a\nb\n')).toEqual(['a', 'b'])
    expect(splitSearchLines('a\r\nb\r\nc')).toEqual(['a', 'b', 'c'])
  })

  it('finds case-insensitive and case-sensitive matches with exact UTF-16 columns', () => {
    expect(findLineMatches('Foo bar foo FOO', 'foo', false)).toEqual([
      { startCol: 0, endCol: 3 },
      { startCol: 8, endCol: 11 },
      { startCol: 12, endCol: 15 }
    ])
    expect(findLineMatches('Foo bar foo FOO', 'foo', true)).toEqual([{ startCol: 8, endCol: 11 }])
    // emoji 占 2 个 UTF-16 码元，后续 ASCII 列号必须按 UTF-16 偏移计算。
    expect(findLineMatches('😀foo', 'foo', false)).toEqual([{ startCol: 2, endCol: 5 }])
  })

  it('falls back safely when case folding changes UTF-16 length alongside surrogate pairs', () => {
    expect(findTextRanges('İfoo', 'foo', { caseSensitive: false })).toEqual([{ start: 1, end: 4 }])
    expect(findTextRanges('😀İfoo', 'foo', { caseSensitive: false })).toEqual([{ start: 3, end: 6 }])
  })

  it('reports truncation accurately from findTextRangesResult', () => {
    expect(findTextRangesResult('a a a', 'a', { maxMatches: 3 })).toEqual({
      ranges: [
        { start: 0, end: 1 },
        { start: 2, end: 3 },
        { start: 4, end: 5 }
      ],
      truncated: false
    })
    expect(findTextRangesResult('a a a', 'a', { maxMatches: 2 })).toEqual({
      ranges: [
        { start: 0, end: 1 },
        { start: 2, end: 3 }
      ],
      truncated: true
    })
  })

  it('unquotes git C-escaped UTF-8 paths and extracts patch header paths with mnemonic prefixes', () => {
    expect(unquoteGitPath('"a/\\346\\226\\207\\344\\273\\266 \\"1\\".txt"')).toBe('a/文件 "1".txt')
    expect(
      extractPatchHeaderPath(
        [
          'diff --git "a/\\346\\226\\207.txt" "b/\\346\\226\\207.txt"',
          '--- "a/\\346\\226\\207.txt"',
          '+++ "b/\\346\\226\\207.txt"',
          '@@ -1 +1 @@'
        ].join('\n') + '\n'
      )
    ).toBe('文.txt')
    expect(extractPatchHeaderPath('--- i/src/main.rs\t2026-01-01\n+++ w/src/main.rs\t2026-01-01\n@@ -1 +1 @@\n')).toBe(
      'src/main.rs'
    )
    expect(extractPatchHeaderPath('--- src/plain.ts\n+++ src/plain.ts\n@@ -1 +1 @@\n')).toBe('src/plain.ts')
    expect(extractPatchHeaderPath('--- /dev/null\n+++ b/src/added.ts\n@@ -0,0 +1 @@\n+hi\n')).toBe('src/added.ts')
    expect(extractPatchHeaderPath('--- a/src/deleted.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n')).toBe('src/deleted.ts')
  })

  it('parses patch hunks with separate old/new lines and deduplicates unified context lines', () => {
    const patch = [
      'diff --git a/src/demo.ts b/src/demo.ts',
      '--- a/src/demo.ts',
      '+++ b/src/demo.ts',
      '@@ -10,3 +20,3 @@ function demo() {',
      ' const keep = "needle"',
      '-const oldVal = "needle"',
      '+const newVal = "needle"',
      ' return keep',
      '@@ -30,1 +40,1 @@',
      '-// removed needle',
      '+// added needle'
    ].join('\n')

    const parsed = parsePatchSearchLines(patch)
    expect(parsed.oldLines).toEqual([
      { side: 'old', line: 9, text: 'const keep = "needle"' },
      { side: 'old', line: 10, text: 'const oldVal = "needle"' },
      { side: 'old', line: 11, text: 'return keep' },
      { side: 'old', line: 29, text: '// removed needle' }
    ])
    expect(parsed.newLines).toEqual([
      { side: 'new', line: 19, text: 'const keep = "needle"' },
      { side: 'new', line: 20, text: 'const newVal = "needle"' },
      { side: 'new', line: 21, text: 'return keep' },
      { side: 'new', line: 39, text: '// added needle' }
    ])
    // 统一视图中上下文行仅归属 new 侧一次，删除行归属 old 侧。
    expect(parsed.unifiedLines).toEqual([
      { side: 'new', line: 19, text: 'const keep = "needle"' },
      { side: 'old', line: 10, text: 'const oldVal = "needle"' },
      { side: 'new', line: 20, text: 'const newVal = "needle"' },
      { side: 'new', line: 21, text: 'return keep' },
      { side: 'old', line: 29, text: '// removed needle' },
      { side: 'new', line: 39, text: '// added needle' }
    ])
    expect(searchDiffLines(parsed.unifiedLines, 'needle').matches).toHaveLength(5)
    expect(searchDiffLines(parsed.oldLines, 'needle').matches).toHaveLength(3)
    expect(searchDiffLines(parsed.newLines, 'needle').matches).toHaveLength(3)
  })

  it('keeps parsing hunks across deleted "-- " lines, added "++ " lines, and empty context lines', () => {
    const patch = [
      'diff --git a/query.sql b/query.sql',
      '--- a/query.sql',
      '+++ b/query.sql',
      '@@ -1,4 +1,3 @@',
      '--- old comment',
      '+++ new comment',
      '',
      ' SELECT 1;',
      '-SELECT needle;'
    ].join('\n')

    const parsed = parsePatchSearchLines(patch)
    expect(parsed.oldLines).toEqual([
      { side: 'old', line: 0, text: '-- old comment' },
      { side: 'old', line: 1, text: '' },
      { side: 'old', line: 2, text: 'SELECT 1;' },
      { side: 'old', line: 3, text: 'SELECT needle;' }
    ])
    expect(parsed.newLines).toEqual([
      { side: 'new', line: 0, text: '++ new comment' },
      { side: 'new', line: 1, text: '' },
      { side: 'new', line: 2, text: 'SELECT 1;' }
    ])
  })

  it('aligns full-file unified lines with Myers diff and respects ignoreWhitespace', () => {
    const oldText = ['alpha', 'beta = 1', 'gamma', 'delta'].join('\n')
    const newText = ['alpha', 'beta = 2', 'gamma', 'epsilon', 'delta'].join('\n')
    const unified = buildFullFileUnifiedSearchLines(oldText, newText)
    expect(unified).toEqual([
      { side: 'new', line: 0, text: 'alpha' },
      { side: 'old', line: 1, text: 'beta = 1' },
      { side: 'new', line: 1, text: 'beta = 2' },
      { side: 'new', line: 2, text: 'gamma' },
      { side: 'new', line: 3, text: 'epsilon' },
      { side: 'new', line: 4, text: 'delta' }
    ])
    expect(searchDiffLines(unified, 'alpha').matches).toHaveLength(1)

    const wsOld = 'a  = 1\nb = 2\n'
    const wsNew = 'a = 1\nb = 2\n'
    expect(buildFullFileUnifiedSearchLines(wsOld, wsNew, true)).toEqual([
      { side: 'new', line: 0, text: 'a = 1' },
      { side: 'new', line: 1, text: 'b = 2' }
    ])
  })

  it('searches independent side lines and marks truncated results accurately', () => {
    const side = buildSideSearchLines('new', 'x x x\nx x\n')
    const exact = searchDiffLines(side, 'x', { maxMatches: 5 })
    expect(exact.matches).toHaveLength(5)
    expect(exact.truncated).toBe(false)

    const capped = searchDiffLines(side, 'x', { maxMatches: 4 })
    expect(capped.matches).toHaveLength(4)
    expect(capped.truncated).toBe(true)
  })

  it('searches CSV headers and body cells with header row sentinel -1', () => {
    const result = searchCsvCells(
      ['Name', 'AssetPath'],
      [
        ['Hero', '/Game/Hero.uasset'],
        ['Villain', '/Game/Boss.uasset']
      ],
      'hero'
    )
    expect(result.matches).toEqual([
      { row: 0, col: 0 },
      { row: 0, col: 1 }
    ])
    const headerHit = searchCsvCells(['AssetPath'], [['/Game/A.uasset']], 'assetpath')
    expect(headerHit.matches).toEqual([{ row: -1, col: 0 }])
  })

  it('wraps search navigation indices and preserves active match inside decoration cap', () => {
    expect(stepSearchIndex(-1, 0, 'next')).toBe(-1)
    expect(stepSearchIndex(-1, 3, 'next')).toBe(0)
    expect(stepSearchIndex(-1, 3, 'previous')).toBe(2)
    expect(stepSearchIndex(2, 3, 'next')).toBe(0)
    expect(stepSearchIndex(0, 3, 'previous')).toBe(2)

    expect(pickVisibleSearchIndices(5, 2, 10)).toEqual([0, 1, 2, 3, 4])
    expect(pickVisibleSearchIndices(10, 8, 3)).toEqual([0, 1, 2, 8])
  })
})
