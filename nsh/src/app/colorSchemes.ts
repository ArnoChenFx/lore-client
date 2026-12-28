/**
 * Native 端代码与 Diff 配色方案状态管理与样式转换工具。
 *
 * 与 Tauri 的 `useColorSchemes` + `diffThemes` 保持一致：
 * - 支持 16 套内置预设（暗色 10 套 + 浅色 6 套）与磁盘自定义 VS Code/TextMate `.json`；
 * - 暗/浅外观独立选择配色方案，自定义方案丢失时安全回退 Lore 默认方案而不破坏持久化偏好；
 * - 仅 Lore 默认方案保持应用面板底色，其余预设与自定义方案应用主题自身背景与派生差异色。
 */
import { colorScheme, computed, signal, token, type TextStyle } from 'nsh'
import type { DiffDecoration, DiffViewStyles, EditorDecoration, EditorStyles } from 'nsh/base'

import type { Gateway, NativeHighlightOutput, NativeThemePalette } from '../../../src/services/lore/nativeGateway'
import {
  BUILTIN_DARK_COLOR_SCHEMES,
  BUILTIN_LIGHT_COLOR_SCHEMES,
  DEFAULT_DARK_COLOR_SCHEME,
  DEFAULT_LIGHT_COLOR_SCHEME,
  defaultColorSchemeFor,
  isBuiltinColorSchemeId
} from '../../../src/shared/portable'
import type { ColorSchemeLoadWarning, CustomColorScheme, NativeDesktopOptions, ResolvedTheme } from '../../../src/types'

export {
  BUILTIN_DARK_COLOR_SCHEMES,
  BUILTIN_LIGHT_COLOR_SCHEMES,
  DEFAULT_DARK_COLOR_SCHEME,
  DEFAULT_LIGHT_COLOR_SCHEME
}

const NO_COLOR_INDEX = 0xffffffff
const FLAG_ITALIC = 1
const FLAG_BOLD = 2

export function createColorSchemeStore(gateway: Gateway, options: () => NativeDesktopOptions, themePref: () => string) {
  const schemes = signal<CustomColorScheme[]>([])
  const warnings = signal<ColorSchemeLoadWarning[]>([])
  const directoryPath = signal('')
  const loaded = signal(false)
  const loading = signal(false)
  const revision = signal(0)

  const resolvedAppearance = computed<ResolvedTheme>(() => {
    const pref = themePref()
    if (pref === 'light') return 'light'
    if (pref === 'dark') return 'dark'
    return colorScheme() === 'light' ? 'light' : 'dark'
  })

  function resolveSchemeId(requested: string | undefined, appearance: ResolvedTheme): string {
    const candidate = requested || defaultColorSchemeFor(appearance)
    if (isBuiltinColorSchemeId(candidate, appearance)) return candidate
    if (candidate.startsWith('custom:') && schemes().some((s) => s.id === candidate)) return candidate
    return defaultColorSchemeFor(appearance)
  }

  const activeSchemeId = computed(() => {
    const appearance = resolvedAppearance()
    const opts = options()
    return resolveSchemeId(appearance === 'dark' ? opts.darkColorScheme : opts.lightColorScheme, appearance)
  })

  async function reload() {
    loading.set(true)
    try {
      const result = await gateway.listColorSchemes()
      schemes.set(result.schemes ?? [])
      warnings.set(result.warnings ?? [])
      directoryPath.set(result.directoryPath ?? '')
      loaded.set(true)
      revision.update((n) => n + 1)
    } catch {
      loaded.set(true)
    } finally {
      loading.set(false)
    }
  }

  async function importFile(sourcePath: string) {
    const imported = await gateway.importColorScheme(sourcePath)
    await reload()
    return imported
  }

  async function removeScheme(id: string) {
    await gateway.deleteColorScheme(id)
    await reload()
  }

  async function openDirectory() {
    await gateway.openColorSchemesDirectory()
  }

  return {
    schemes,
    warnings,
    directoryPath,
    loaded,
    loading,
    revision,
    resolvedAppearance,
    activeSchemeId,
    resolveSchemeId,
    reload,
    importFile,
    removeScheme,
    openDirectory
  }
}

export type ColorSchemeStore = ReturnType<typeof createColorSchemeStore>

export function spansToEditorDecorations(output: NativeHighlightOutput | null): EditorDecoration[] {
  if (!output || !output.spans.length) return []
  const { colors, spans } = output
  const result: EditorDecoration[] = []
  for (const [side, line, startCol, endCol, colorIdx, flags] of spans) {
    if (side !== 0) continue
    const color = colorIdx !== NO_COLOR_INDEX ? colors[colorIdx] : undefined
    const italic = (flags & FLAG_ITALIC) !== 0
    const bold = (flags & FLAG_BOLD) !== 0
    if (!color && !italic && !bold) continue
    const textStyle: TextStyle = {}
    if (color) textStyle.color = color
    if (italic) textStyle.fontStyle = 'italic'
    const entry: EditorDecoration = {
      range: { start: { line, column: startCol }, end: { line, column: endCol } },
      style: textStyle
    }
    if (bold) entry.fontWeight = 'bold'
    result.push(entry)
  }
  return result
}

export function spansToDiffDecorations(
  output: NativeHighlightOutput | null,
  patchPath?: string | null
): DiffDecoration[] {
  if (!output || !output.spans.length) return []
  const { colors, spans } = output
  const result: DiffDecoration[] = []
  for (const [side, line, startCol, endCol, colorIdx, flags] of spans) {
    const color = colorIdx !== NO_COLOR_INDEX ? colors[colorIdx] : undefined
    const italic = (flags & FLAG_ITALIC) !== 0
    const bold = (flags & FLAG_BOLD) !== 0
    if (!color && !italic && !bold) continue
    const textStyle: TextStyle = {}
    if (color) textStyle.color = color
    if (italic) textStyle.fontStyle = 'italic'
    if (bold) textStyle.fontWeight = 'bold'
    const entry: DiffDecoration = {
      side: side === 1 ? 'new' : 'old',
      range: { start: { line, column: startCol }, end: { line, column: endCol } },
      style: textStyle
    }
    if (patchPath) entry.path = patchPath
    result.push(entry)
  }
  return result
}

/** 根据解析后的主题色板生成 DiffView 样式；Lore 默认主题沿用应用令牌底色，其余方案使用主题自身底色。 */
export function buildDiffViewStyles(palette: NativeThemePalette | null): DiffViewStyles {
  const customSurface = palette && !palette.isDefault
  const bg = customSurface && palette.background ? palette.background : token('code')
  const fg = customSurface && palette.foreground ? palette.foreground : token('foreground')
  const gutterBg = customSurface && palette.gutterBackground ? palette.gutterBackground : token('subtle')
  const lineNum = customSurface && palette.lineNumber ? palette.lineNumber : token('muted-foreground')
  const lineAdded = customSurface && palette.lineAdded ? palette.lineAdded : token('addition')
  const lineDeleted = customSurface && palette.lineDeleted ? palette.lineDeleted : token('deletion')
  const wordAdded = customSurface && palette.wordAdded ? palette.wordAdded : token('success').slice(0, 7) + '38'
  const wordDeleted =
    customSurface && palette.wordDeleted ? palette.wordDeleted : token('destructive').slice(0, 7) + '38'
  const indicatorAdded = customSurface && palette.indicatorAdded ? palette.indicatorAdded : token('success')
  const indicatorDeleted = customSurface && palette.indicatorDeleted ? palette.indicatorDeleted : token('destructive')

  return {
    separator: { backgroundColor: token('subtle'), borderColor: token('lineSoft') },
    side: { backgroundColor: bg },
    content: { color: fg, paddingHorizontal: 10 },
    gutter: { backgroundColor: gutterBg },
    lineNumber: { color: lineNum, fontSize: 11 },
    lineNumberAdded: { color: customSurface && palette.indicatorAdded ? palette.indicatorAdded : token('plusInk') },
    lineNumberDeleted: {
      color: customSurface && palette.indicatorDeleted ? palette.indicatorDeleted : token('minusInk')
    },
    lineAdded: { backgroundColor: lineAdded },
    lineDeleted: { backgroundColor: lineDeleted },
    indicatorAdded: { color: indicatorAdded, backgroundColor: indicatorAdded },
    indicatorDeleted: { color: indicatorDeleted, backgroundColor: indicatorDeleted },
    wordAdded: { backgroundColor: wordAdded },
    wordDeleted: { backgroundColor: wordDeleted }
  }
}

/** 根据解析后的主题色板生成只读代码查看器样式。 */
export function buildEditorStyles(palette: NativeThemePalette | null): EditorStyles {
  const customSurface = palette && !palette.isDefault
  const bg = customSurface && palette.background ? palette.background : token('code')
  const fg = customSurface && palette.foreground ? palette.foreground : token('foreground')
  const gutterBg = customSurface && palette.gutterBackground ? palette.gutterBackground : token('subtle')
  const lineNum = customSurface && palette.lineNumber ? palette.lineNumber : token('muted-foreground')

  return {
    gutter: { backgroundColor: gutterBg },
    lineNumber: { color: lineNum, fontSize: 11 },
    activeLineNumber: { color: fg, fontSize: 11 },
    content: { backgroundColor: bg, color: fg, paddingHorizontal: 10 },
    line: { color: fg },
    activeLine: { backgroundColor: customSurface ? 'transparent' : token('hover') }
  }
}
