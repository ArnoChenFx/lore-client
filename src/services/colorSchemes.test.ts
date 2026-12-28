import { beforeEach, describe, expect, it } from 'bun:test'

import {
  DEFAULT_DARK_COLOR_SCHEME,
  DEFAULT_LIGHT_COLOR_SCHEME,
  LORE_DIFF_DARK_THEME,
  LORE_DIFF_LIGHT_THEME
} from '../shared/lib'
import type { CustomColorScheme } from '../types'
import { listColorSchemeOptions, resetColorSchemesStateForTests, resolveActiveColorSchemes } from './colorSchemes'

const SAMPLE_CUSTOM_DARK: CustomColorScheme = {
  id: 'custom:zen-dark',
  name: 'Zen Dark',
  appearance: 'dark',
  fileName: 'zen-dark.json',
  revision: 'a1b2c3d4',
  themeJson: {
    name: 'Zen Dark',
    type: 'dark',
    colors: { 'editor.background': '#1b1d21', 'editor.foreground': '#d0d3d8' },
    tokenColors: [{ scope: 'keyword', settings: { foreground: '#cc8866' } }]
  }
}

const SAMPLE_CUSTOM_LIGHT: CustomColorScheme = {
  id: 'custom:paper-light',
  name: 'Paper Light',
  appearance: 'light',
  fileName: 'paper-light.json',
  revision: 'deadbeef',
  themeJson: {
    name: 'Paper Light',
    type: 'light',
    colors: { 'editor.background': '#fafafa', 'editor.foreground': '#222222' },
    tokenColors: [{ scope: 'keyword', settings: { foreground: '#0044aa' } }]
  }
}

describe('color schemes service', () => {
  beforeEach(() => {
    resetColorSchemesStateForTests()
  })

  it('lists built-in and custom schemes separated by appearance', () => {
    const darkOptions = listColorSchemeOptions('dark', [SAMPLE_CUSTOM_DARK, SAMPLE_CUSTOM_LIGHT])
    const lightOptions = listColorSchemeOptions('light', [SAMPLE_CUSTOM_DARK, SAMPLE_CUSTOM_LIGHT])

    expect(darkOptions.some((option) => option.id === 'custom:zen-dark' && option.source === 'custom')).toBe(true)
    expect(darkOptions.some((option) => option.id === 'custom:paper-light')).toBe(false)
    expect(lightOptions.some((option) => option.id === 'custom:paper-light' && option.source === 'custom')).toBe(true)
    expect(lightOptions.some((option) => option.id === 'custom:zen-dark')).toBe(false)
  })

  it('resolves built-in, custom revision-scoped, and missing fallback theme names', () => {
    const loreDefaults = resolveActiveColorSchemes(LORE_DIFF_DARK_THEME, LORE_DIFF_LIGHT_THEME, [])
    expect(loreDefaults).toEqual({
      dark: LORE_DIFF_DARK_THEME,
      light: LORE_DIFF_LIGHT_THEME,
      isDarkDefault: true,
      isLightDefault: true
    })

    const builtin = resolveActiveColorSchemes('dark-plus', 'one-light', [])
    expect(builtin).toEqual({
      dark: 'dark-plus',
      light: 'one-light',
      isDarkDefault: false,
      isLightDefault: false
    })

    const custom = resolveActiveColorSchemes('custom:zen-dark', 'custom:missing-theme', [SAMPLE_CUSTOM_DARK])
    expect(custom).toEqual({
      dark: 'lore-custom:zen-dark:a1b2c3d4',
      light: DEFAULT_LIGHT_COLOR_SCHEME,
      isDarkDefault: false,
      isLightDefault: true
    })

    const mismatchedAppearance = resolveActiveColorSchemes('custom:paper-light', 'custom:zen-dark', [
      SAMPLE_CUSTOM_DARK,
      SAMPLE_CUSTOM_LIGHT
    ])
    expect(mismatchedAppearance).toEqual({
      dark: DEFAULT_DARK_COLOR_SCHEME,
      light: DEFAULT_LIGHT_COLOR_SCHEME,
      isDarkDefault: true,
      isLightDefault: true
    })
  })
})
