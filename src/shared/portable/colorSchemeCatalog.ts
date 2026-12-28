import type { ResolvedTheme } from '../../types'

/** TextDiffView / CodeView 的 Lore 默认柔和暗色/浅色自定义主题名。 */
export const LORE_DIFF_DARK_THEME = 'lore-diff-dark'
export const LORE_DIFF_LIGHT_THEME = 'lore-diff-light'

/** 默认暗色/浅色配色方案：保持 Lore 原生柔和主题。 */
export const DEFAULT_DARK_COLOR_SCHEME = LORE_DIFF_DARK_THEME
export const DEFAULT_LIGHT_COLOR_SCHEME = LORE_DIFF_LIGHT_THEME

/** 内置配色方案描述；`labelKey` 仅用于默认 Lore 主题的多语言展示，其余方案保持产品名。 */
export interface BuiltinColorScheme {
  id: string
  appearance: ResolvedTheme
  label: string
  labelKey?: 'colorSchemeLoreDefaultDark' | 'colorSchemeLoreDefaultLight'
}

export const BUILTIN_DARK_COLOR_SCHEMES: readonly BuiltinColorScheme[] = [
  {
    id: LORE_DIFF_DARK_THEME,
    appearance: 'dark',
    label: 'Lore Default Dark',
    labelKey: 'colorSchemeLoreDefaultDark'
  },
  { id: 'dark-plus', appearance: 'dark', label: 'VS Code Dark+' },
  { id: 'github-dark-default', appearance: 'dark', label: 'GitHub Dark' },
  { id: 'one-dark-pro', appearance: 'dark', label: 'One Dark Pro' },
  { id: 'monokai', appearance: 'dark', label: 'Monokai' },
  { id: 'dracula', appearance: 'dark', label: 'Dracula' },
  { id: 'nord', appearance: 'dark', label: 'Nord' },
  { id: 'catppuccin-mocha', appearance: 'dark', label: 'Catppuccin Mocha' },
  { id: 'tokyo-night', appearance: 'dark', label: 'Tokyo Night' },
  { id: 'solarized-dark', appearance: 'dark', label: 'Solarized Dark' }
] as const

export const BUILTIN_LIGHT_COLOR_SCHEMES: readonly BuiltinColorScheme[] = [
  {
    id: LORE_DIFF_LIGHT_THEME,
    appearance: 'light',
    label: 'Lore Default Light',
    labelKey: 'colorSchemeLoreDefaultLight'
  },
  { id: 'light-plus', appearance: 'light', label: 'VS Code Light+' },
  { id: 'github-light-default', appearance: 'light', label: 'GitHub Light' },
  { id: 'one-light', appearance: 'light', label: 'One Light' },
  { id: 'catppuccin-latte', appearance: 'light', label: 'Catppuccin Latte' },
  { id: 'solarized-light', appearance: 'light', label: 'Solarized Light' }
] as const

const BUILTIN_DARK_SCHEME_IDS = new Set(BUILTIN_DARK_COLOR_SCHEMES.map((scheme) => scheme.id))
const BUILTIN_LIGHT_SCHEME_IDS = new Set(BUILTIN_LIGHT_COLOR_SCHEMES.map((scheme) => scheme.id))

/** 校验持久化配色标识语法，与 Rust 偏好层规则一致。 */
export function isValidColorSchemeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    !value.includes('..') &&
    /^[a-zA-Z0-9._:-]+$/.test(value)
  )
}

export function isBuiltinColorSchemeId(id: string, appearance: ResolvedTheme): boolean {
  return appearance === 'dark' ? BUILTIN_DARK_SCHEME_IDS.has(id) : BUILTIN_LIGHT_SCHEME_IDS.has(id)
}

export function defaultColorSchemeFor(appearance: ResolvedTheme): string {
  return appearance === 'dark' ? DEFAULT_DARK_COLOR_SCHEME : DEFAULT_LIGHT_COLOR_SCHEME
}
