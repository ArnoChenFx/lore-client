/**
 * Diffs 与代码预览共用的内置配色方案与自定义主题注册入口。
 *
 * 1. 默认暗色/浅色方案使用基于内置 pierre 主题柔和化调整的 Lore 默认方案，与应用界面令牌保持一致；
 * 2. 同时暴露 Shiki 已内置的主流编辑器主题（VS Code Dark+/Light+、GitHub、One Dark、Monokai 等），
 *    这些主题由 @pierre/theming 按需动态加载，不增加主包启动成本；
 * 3. 用户导入的自定义 VS Code / TextMate JSON 通过带修订号后缀的注册名注册，绕开库内
 *    registerCustomTheme 禁止同名覆盖的限制，实现磁盘编辑后的即时热重载。
 */
import { registerCustomTheme, setCustomExtension } from '@pierre/diffs'
import pierreDark from '@pierre/theme/pierre-dark'
import pierreLight from '@pierre/theme/pierre-light'

import type { CustomColorScheme, ResolvedTheme } from '../../types'
import { LORE_DIFF_DARK_THEME, LORE_DIFF_LIGHT_THEME } from '../portable'

export {
  BUILTIN_DARK_COLOR_SCHEMES,
  BUILTIN_LIGHT_COLOR_SCHEMES,
  DEFAULT_DARK_COLOR_SCHEME,
  DEFAULT_LIGHT_COLOR_SCHEME,
  LORE_DIFF_DARK_THEME,
  LORE_DIFF_LIGHT_THEME,
  defaultColorSchemeFor,
  isBuiltinColorSchemeId,
  isValidColorSchemeId,
  type BuiltinColorScheme
} from '../portable'

/**
 * 本文件实际读写的 TextMate 主题子集。
 *
 * @pierre/diffs 1.6 起不再从包根转发 shiki 的 ThemeRegistration 类型；主题在
 * 运行时仍是同一份 JSON 形状（registerCustomTheme 的 textmate loader 仍按该
 * 形状接收），这里只声明克隆与改色用到的字段，避免为单个类型引入 shiki
 * 直接依赖。
 */
export interface DiffThemeRegistration {
  name: string
  type?: ResolvedTheme
  colors?: Record<string, string>
  tokenColors?: Array<{
    name?: string
    scope?: string | string[]
    settings: { foreground?: string; background?: string; fontStyle?: string }
  }>
}

/** 单个主题需要调整的颜色集合，全部为 8 位或 6 位 hex。 */
interface DiffThemeAdjustments {
  /** 正文前景：暗色柔化纯白，浅色柔化纯黑。 */
  foreground: string
  /** 新增行基色（gitDecoration.added 与 markup.inserted.diff）。 */
  added: string
  /** 删除行基色（gitDecoration.deleted 与 markup.deleted.diff）。 */
  deleted: string
  /** 修改行基色（gitDecoration.modified）。 */
  modified: string
  /** markup.changed.diff 的柔和黄色。 */
  changedToken: string
  /** diffEditor.insertedTextBackground：新增行内强调背景。 */
  insertedBackground: string
  /** diffEditor.deletedTextBackground：删除行内强调背景。 */
  deletedBackground: string
}

const DARK_ADJUSTMENTS: DiffThemeAdjustments = {
  foreground: '#d4d4d4',
  added: '#76bd90',
  deleted: '#df7b73',
  modified: '#78a4ff',
  changedToken: '#d9b36a',
  insertedBackground: '#76bd901a',
  deletedBackground: '#df7b731a'
}

const LIGHT_ADJUSTMENTS: DiffThemeAdjustments = {
  foreground: '#3a3a36',
  added: '#267b46',
  deleted: '#b74338',
  modified: '#315fae',
  changedToken: '#8b5c09',
  insertedBackground: '#267b4626',
  deletedBackground: '#b7433826'
}

/** scope 可能是字符串或数组，统一按精确匹配判断。 */
function scopeMatches(scope: string | string[] | undefined, target: string): boolean {
  if (!scope) return false
  return (Array.isArray(scope) ? scope : [scope]).includes(target)
}

/**
 * 基于内置 pierre 主题克隆并调整正文与变更色。
 *
 * 内置主题对象在运行时被 Object.freeze，这里用 JSON 深克隆解除只读后修改；
 * 主题是纯 JSON 数据，克隆开销只在注册解析时发生一次。返回对象必须保留
 * 库校验要求的 name === 注册名。base 接受任意可 JSON 序列化的主题对象。
 */
export function createLoreDiffTheme(
  base: unknown,
  themeName: string,
  adjustments: DiffThemeAdjustments
): DiffThemeRegistration {
  const theme = JSON.parse(JSON.stringify(base)) as DiffThemeRegistration
  const colors = theme.colors ?? {}
  colors['editor.foreground'] = adjustments.foreground
  colors['foreground'] = adjustments.foreground
  colors['gitDecoration.addedResourceForeground'] = adjustments.added
  colors['gitDecoration.deletedResourceForeground'] = adjustments.deleted
  colors['gitDecoration.modifiedResourceForeground'] = adjustments.modified
  colors['diffEditor.insertedTextBackground'] = adjustments.insertedBackground
  colors['diffEditor.deletedTextBackground'] = adjustments.deletedBackground
  theme.tokenColors = (theme.tokenColors ?? []).map((token) => {
    const settings = { ...token.settings }
    if (scopeMatches(token.scope, 'markup.inserted.diff')) {
      settings.foreground = adjustments.added
    } else if (scopeMatches(token.scope, 'markup.deleted.diff')) {
      settings.foreground = adjustments.deleted
    } else if (scopeMatches(token.scope, 'markup.changed.diff')) {
      settings.foreground = adjustments.changedToken
    }
    return { ...token, settings }
  })
  return { ...theme, name: themeName }
}

const registeredCustomShikiNames = new Set<string>()

/** 为自定义方案生成包含内容修订号的 Shiki 注册名，支持重载时无冲突更新。 */
export function customSchemeShikiName(scheme: Pick<CustomColorScheme, 'id' | 'revision'>): string {
  return `lore-${scheme.id}:${scheme.revision}`
}

/**
 * 将磁盘加载的自定义 TextMate 主题注册到 Diffs 库。
 *
 * 同一 `(id, revision)` 只注册一次；文件内容改变后 revision 变化，会生成新的
 * 注册名，避开库内 DuplicateThemeError 并让视图立刻应用新配色。
 */
export function ensureCustomColorSchemeRegistered(scheme: CustomColorScheme): string {
  const shikiName = customSchemeShikiName(scheme)
  if (!registeredCustomShikiNames.has(shikiName)) {
    registeredCustomShikiNames.add(shikiName)
    registerCustomTheme(shikiName, async () => {
      const cloned = JSON.parse(JSON.stringify(scheme.themeJson)) as DiffThemeRegistration
      return {
        ...cloned,
        name: shikiName,
        type: scheme.appearance
      }
    })
  }
  return shikiName
}

let builtinThemesRegistered = false

/**
 * 把内置柔和主题与补充扩展名映射注册到 Diffs 库的全局解析器。
 *
 * 模块加载时执行一次（ESM 单例），避免重复注册触发库内错误日志。
 * `@pierre/diffs` 已内置 `.gd` → `gdscript` 与 `.gdshader` → `gdshader`，这里补充
 * Godot 4 着色器头文件 `.gdshaderinc` → `gdshader`。
 */
export function ensureDiffThemesRegistered(): void {
  if (builtinThemesRegistered) return
  builtinThemesRegistered = true
  setCustomExtension('gdshaderinc', 'gdshader')
  registerCustomTheme(LORE_DIFF_DARK_THEME, async () =>
    createLoreDiffTheme(pierreDark, LORE_DIFF_DARK_THEME, DARK_ADJUSTMENTS)
  )
  registerCustomTheme(LORE_DIFF_LIGHT_THEME, async () =>
    createLoreDiffTheme(pierreLight, LORE_DIFF_LIGHT_THEME, LIGHT_ADJUSTMENTS)
  )
}

ensureDiffThemesRegistered()
