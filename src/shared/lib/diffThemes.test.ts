import { describe, expect, it } from 'bun:test'

import { getFiletypeFromFileName } from '@pierre/diffs'
import pierreDark from '@pierre/theme/pierre-dark'
import pierreLight from '@pierre/theme/pierre-light'

import {
  BUILTIN_DARK_COLOR_SCHEMES,
  BUILTIN_LIGHT_COLOR_SCHEMES,
  createLoreDiffTheme,
  isBuiltinColorSchemeId,
  isValidColorSchemeId,
  LORE_DIFF_DARK_THEME,
  LORE_DIFF_LIGHT_THEME
} from './diffThemes'

describe('lore diff themes', () => {
  it('softens the dark theme text and change colors', () => {
    const theme = createLoreDiffTheme(pierreDark, LORE_DIFF_DARK_THEME, {
      foreground: '#d4d4d4',
      added: '#76bd90',
      deleted: '#df7b73',
      modified: '#78a4ff',
      changedToken: '#d9b36a',
      insertedBackground: '#76bd901a',
      deletedBackground: '#df7b731a'
    })
    expect(theme.name).toBe(LORE_DIFF_DARK_THEME)
    // 正文不再接近纯白，红绿基色替换为应用功能色。
    expect(theme.colors?.['editor.foreground']).toBe('#d4d4d4')
    expect(theme.colors?.['gitDecoration.addedResourceForeground']).toBe('#76bd90')
    expect(theme.colors?.['gitDecoration.deletedResourceForeground']).toBe('#df7b73')
    expect(theme.colors?.['gitDecoration.modifiedResourceForeground']).toBe('#78a4ff')
    expect(theme.colors?.['diffEditor.insertedTextBackground']).toBe('#76bd901a')
    expect(theme.colors?.['diffEditor.deletedTextBackground']).toBe('#df7b731a')
  })

  it('softens the light theme text and change colors', () => {
    const theme = createLoreDiffTheme(pierreLight, LORE_DIFF_LIGHT_THEME, {
      foreground: '#3a3a36',
      added: '#267b46',
      deleted: '#b74338',
      modified: '#315fae',
      changedToken: '#8b5c09',
      insertedBackground: '#267b4626',
      deletedBackground: '#b7433826'
    })
    expect(theme.name).toBe(LORE_DIFF_LIGHT_THEME)
    // 正文不再接近纯黑，红绿基色替换为浅色应用功能色。
    expect(theme.colors?.['editor.foreground']).toBe('#3a3a36')
    expect(theme.colors?.['gitDecoration.addedResourceForeground']).toBe('#267b46')
    expect(theme.colors?.['gitDecoration.deletedResourceForeground']).toBe('#b74338')
    expect(theme.colors?.['gitDecoration.modifiedResourceForeground']).toBe('#315fae')
  })

  it('replaces diff token colors without touching other syntax colors', () => {
    const dark = createLoreDiffTheme(pierreDark, LORE_DIFF_DARK_THEME, {
      foreground: '#d4d4d4',
      added: '#76bd90',
      deleted: '#df7b73',
      modified: '#78a4ff',
      changedToken: '#d9b36a',
      insertedBackground: '#76bd901a',
      deletedBackground: '#df7b731a'
    })
    const byScope = new Map<string, string>()
    for (const token of dark.tokenColors ?? []) {
      const scopes = Array.isArray(token.scope) ? token.scope : [token.scope]
      for (const scope of scopes) {
        if (scope?.endsWith('.diff')) byScope.set(scope, token.settings.foreground ?? '')
      }
    }
    expect(byScope.get('markup.inserted.diff')).toBe('#76bd90')
    expect(byScope.get('markup.deleted.diff')).toBe('#df7b73')
    expect(byScope.get('markup.changed.diff')).toBe('#d9b36a')
    // 其它语法 token 保持内置主题原值，色板不被破坏。
    expect(dark.tokenColors?.length).toBe(pierreDark.tokenColors.length)
    const stringToken = dark.tokenColors?.find((token) => {
      const scopes = Array.isArray(token.scope) ? token.scope : [token.scope]
      return scopes.includes('string')
    })
    expect(stringToken?.settings.foreground).toBe('#5ecc71')
  })

  it('exposes Lore Default Dark/Light as defaults alongside VS Code and Shiki schemes', () => {
    expect(BUILTIN_DARK_COLOR_SCHEMES[0]?.id).toBe(LORE_DIFF_DARK_THEME)
    expect(BUILTIN_LIGHT_COLOR_SCHEMES[0]?.id).toBe(LORE_DIFF_LIGHT_THEME)
    expect(BUILTIN_DARK_COLOR_SCHEMES.map((scheme) => scheme.id)).toEqual(
      expect.arrayContaining([LORE_DIFF_DARK_THEME, 'dark-plus', 'github-dark-default', 'one-dark-pro'])
    )
    expect(BUILTIN_LIGHT_COLOR_SCHEMES.map((scheme) => scheme.id)).toEqual(
      expect.arrayContaining([LORE_DIFF_LIGHT_THEME, 'light-plus', 'github-light-default', 'one-light'])
    )
    expect(isBuiltinColorSchemeId('dark-plus', 'dark')).toBe(true)
    expect(isBuiltinColorSchemeId('dark-plus', 'light')).toBe(false)
    expect(isBuiltinColorSchemeId('light-plus', 'light')).toBe(true)
  })

  it('validates persisted color scheme identifiers', () => {
    expect(isValidColorSchemeId('lore-diff-dark')).toBe(true)
    expect(isValidColorSchemeId('custom:zen-dark')).toBe(true)
    expect(isValidColorSchemeId('')).toBe(false)
    expect(isValidColorSchemeId('custom:../escape')).toBe(false)
    expect(isValidColorSchemeId('bad/name')).toBe(false)
  })

  it('resolves GDScript and GDShader extensions including Godot 4 shader includes', () => {
    expect(getFiletypeFromFileName('scripts/player.gd')).toBe('gdscript')
    expect(getFiletypeFromFileName('shaders/water.gdshader')).toBe('gdshader')
    expect(getFiletypeFromFileName('shaders/common.gdshaderinc')).toBe('gdshader')
  })
})
