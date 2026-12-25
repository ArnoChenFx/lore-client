/**
 * 自定义代码配色方案目录管理与 Shiki 主题解析服务。
 *
 * 与 preferences 服务保持相同的轻量订阅模式：应用启动或首次订阅时在 Tauri 环境下读取
 * 配置目录中的 `.json` 主题并注册到 Diffs 库；浏览器演示模式保留内置方案，不发起原生 IPC。
 */
import { isTauri } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'

import { t } from '../i18n'
import {
  BUILTIN_DARK_COLOR_SCHEMES,
  BUILTIN_LIGHT_COLOR_SCHEMES,
  defaultColorSchemeFor,
  ensureCustomColorSchemeRegistered,
  isBuiltinColorSchemeId,
  LORE_DIFF_DARK_THEME,
  LORE_DIFF_LIGHT_THEME,
  readErrorMessage
} from '../shared/lib'
import type { ColorSchemeLoadWarning, CustomColorScheme, CustomColorSchemeListResult, ResolvedTheme } from '../types'
import { invokeLogged, logError } from './logging'

export interface ColorSchemeOption {
  id: string
  label: string
  labelKey?: 'colorSchemeLoreDefaultDark' | 'colorSchemeLoreDefaultLight'
  appearance: ResolvedTheme
  source: 'builtin' | 'custom'
  fileName?: string
}

export interface ColorSchemesSnapshot {
  directoryPath: string | null
  customSchemes: readonly CustomColorScheme[]
  warnings: readonly ColorSchemeLoadWarning[]
  loading: boolean
  error: string | null
}

export interface ResolvedActiveColorSchemes {
  dark: string
  light: string
  isDarkDefault: boolean
  isLightDefault: boolean
}

type ColorSchemesListener = (snapshot: ColorSchemesSnapshot) => void

let snapshot: ColorSchemesSnapshot = {
  directoryPath: null,
  customSchemes: [],
  warnings: [],
  loading: false,
  error: null
}
let initialized = false
let inFlightReload: Promise<ColorSchemesSnapshot> | null = null
const listeners = new Set<ColorSchemesListener>()

function notifyListeners(): void {
  for (const listener of listeners) {
    listener(snapshot)
  }
}

function applyLoadedCatalog(result: CustomColorSchemeListResult): ColorSchemesSnapshot {
  for (const scheme of result.schemes) {
    ensureCustomColorSchemeRegistered(scheme)
  }
  snapshot = {
    directoryPath: result.directoryPath,
    customSchemes: result.schemes,
    warnings: result.warnings,
    loading: false,
    error: null
  }
  notifyListeners()
  return snapshot
}

export function getColorSchemesSnapshot(): ColorSchemesSnapshot {
  return snapshot
}

export function subscribeColorSchemes(listener: ColorSchemesListener): () => void {
  listeners.add(listener)
  listener(snapshot)
  if (!initialized) {
    initialized = true
    void reloadCustomColorSchemes().catch(() => undefined)
  }
  return () => listeners.delete(listener)
}

/** 重新扫描配置目录中的自定义配色方案，并把新修订注册到 Diffs 库。 */
export async function reloadCustomColorSchemes(): Promise<ColorSchemesSnapshot> {
  if (!isTauri()) {
    snapshot = { ...snapshot, loading: false, error: null }
    notifyListeners()
    return snapshot
  }
  if (inFlightReload) return inFlightReload
  snapshot = { ...snapshot, loading: true, error: null }
  notifyListeners()
  inFlightReload = invokeLogged<CustomColorSchemeListResult>('color_schemes_list')
    .then((result) => applyLoadedCatalog(result))
    .catch((error: unknown) => {
      logError('color-schemes', error)
      snapshot = { ...snapshot, loading: false, error: readErrorMessage(error) }
      notifyListeners()
      return snapshot
    })
    .finally(() => {
      inFlightReload = null
    })
  return inFlightReload
}

/** 打开原生文件对话框选择 VS Code / TextMate `.json` 主题并导入到配置目录。 */
export async function importCustomColorSchemeFromDialog(): Promise<CustomColorScheme | null> {
  if (!isTauri()) {
    throw new Error(t('browserPreviewAccessLocalFiles_919d'))
  }
  const selection = await open({
    directory: false,
    multiple: false,
    title: t('importColorSchemeTitle'),
    filters: [{ name: t('colorSchemeJsonFilter'), extensions: ['json'] }]
  })
  if (typeof selection !== 'string' || !selection) {
    return null
  }
  const imported = await invokeLogged<CustomColorScheme>('color_schemes_import', { sourcePath: selection })
  ensureCustomColorSchemeRegistered(imported)
  await reloadCustomColorSchemes()
  return imported
}

/** 删除已导入的自定义配色方案并刷新内存目录。 */
export async function deleteCustomColorScheme(id: string): Promise<void> {
  if (!isTauri()) return
  await invokeLogged<void>('color_schemes_delete', { id })
  await reloadCustomColorSchemes()
}

/** 打开自定义配色方案目录，方便用户直接放置或编辑 `.json` 文件。 */
export async function openCustomColorSchemesDirectory(): Promise<void> {
  if (!isTauri()) return
  await invokeLogged<void>('color_schemes_open_directory')
}

/** 按暗色/浅色列出所有可选方案（先内置预设，再自定义方案）。 */
export function listColorSchemeOptions(
  appearance: ResolvedTheme,
  customSchemes: readonly CustomColorScheme[] = snapshot.customSchemes
): ColorSchemeOption[] {
  const builtins = (appearance === 'dark' ? BUILTIN_DARK_COLOR_SCHEMES : BUILTIN_LIGHT_COLOR_SCHEMES).map(
    (scheme): ColorSchemeOption => ({
      id: scheme.id,
      label: scheme.label,
      labelKey: scheme.labelKey,
      appearance: scheme.appearance,
      source: 'builtin'
    })
  )
  const customs = customSchemes
    .filter((scheme) => scheme.appearance === appearance)
    .map((scheme): ColorSchemeOption => ({
      id: scheme.id,
      label: scheme.name,
      appearance: scheme.appearance,
      source: 'custom',
      fileName: scheme.fileName
    }))
  return [...builtins, ...customs]
}

/**
 * 把偏好中的逻辑配色标识解析为 Diffs/Shiki 可直接消费的主题名。
 *
 * 当用户删除了某个已选自定义方案文件或偏好含未知标识时，平稳回退到默认 Lore 主题，
 * 不抛错也不强行改写磁盘偏好（下次恢复文件后仍自动生效）。
 */
export function resolveActiveColorSchemes(
  darkId: string,
  lightId: string,
  customSchemes: readonly CustomColorScheme[] = snapshot.customSchemes
): ResolvedActiveColorSchemes {
  const resolveOne = (id: string, appearance: ResolvedTheme): string => {
    if (isBuiltinColorSchemeId(id, appearance)) {
      return id
    }
    const custom = customSchemes.find((scheme) => scheme.id === id && scheme.appearance === appearance)
    if (custom) {
      return ensureCustomColorSchemeRegistered(custom)
    }
    return defaultColorSchemeFor(appearance)
  }

  const dark = resolveOne(darkId, 'dark')
  const light = resolveOne(lightId, 'light')
  return {
    dark,
    light,
    isDarkDefault: dark === LORE_DIFF_DARK_THEME,
    isLightDefault: light === LORE_DIFF_LIGHT_THEME
  }
}

/** 仅用于单元测试重置模块级状态，生产代码不调用。 */
export function resetColorSchemesStateForTests(next: Partial<ColorSchemesSnapshot> = {}): void {
  initialized = false
  inFlightReload = null
  snapshot = {
    directoryPath: null,
    customSchemes: [],
    warnings: [],
    loading: false,
    error: null,
    ...next
  }
  notifyListeners()
}
