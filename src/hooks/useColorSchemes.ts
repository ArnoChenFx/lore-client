import { useCallback, useEffect, useMemo, useState } from 'react'

import {
  deleteCustomColorScheme,
  getColorSchemesSnapshot,
  importCustomColorSchemeFromDialog,
  listColorSchemeOptions,
  openCustomColorSchemesDirectory,
  reloadCustomColorSchemes,
  resolveActiveColorSchemes,
  subscribeColorSchemes
} from '../services/colorSchemes'
import { useClientPreferences } from './useClientPreferences'

/** 订阅当前已加载的自定义配色方案，并结合偏好解析 Diffs/代码预览实际使用的主题名。 */
export function useColorSchemes() {
  const { preferences } = useClientPreferences()
  const [catalog, setCatalog] = useState(getColorSchemesSnapshot)

  useEffect(() => subscribeColorSchemes(setCatalog), [])

  const darkOptions = useMemo(() => listColorSchemeOptions('dark', catalog.customSchemes), [catalog.customSchemes])
  const lightOptions = useMemo(() => listColorSchemeOptions('light', catalog.customSchemes), [catalog.customSchemes])
  const resolved = useMemo(
    () =>
      resolveActiveColorSchemes(
        preferences.diff.darkColorScheme,
        preferences.diff.lightColorScheme,
        catalog.customSchemes
      ),
    [catalog.customSchemes, preferences.diff.darkColorScheme, preferences.diff.lightColorScheme]
  )

  const reload = useCallback(() => reloadCustomColorSchemes(), [])
  const importScheme = useCallback(() => importCustomColorSchemeFromDialog(), [])
  const removeScheme = useCallback((id: string) => deleteCustomColorScheme(id), [])
  const openDirectory = useCallback(() => openCustomColorSchemesDirectory(), [])

  return {
    ...catalog,
    darkOptions,
    lightOptions,
    resolved,
    reload,
    importScheme,
    removeScheme,
    openDirectory
  }
}
