import { beforeEach, describe, expect, it } from 'bun:test'

import { renderToStaticMarkup } from 'react-dom/server'

import { DEFAULT_CLIENT_PREFERENCES, updateClientPreferences } from '../../services/preferences'
import { TextCodeView } from './TextCodeView'

describe('TextCodeView', () => {
  beforeEach(() => {
    updateClientPreferences({ diff: DEFAULT_CLIENT_PREFERENCES.diff })
  })

  it('renders a syntax-highlighted code container and reflects the active color scheme mode', () => {
    const defaultHtml = renderToStaticMarkup(
      <TextCodeView content={'const answer = 42\n'} filePath="src/example.ts" themeType="dark" />
    )
    expect(defaultHtml).toContain('text-code-view')
    expect(defaultHtml).toContain('data-lore-default-scheme="true"')

    updateClientPreferences({
      diff: { ...DEFAULT_CLIENT_PREFERENCES.diff, darkColorScheme: 'dark-plus' }
    })
    const vscHtml = renderToStaticMarkup(
      <TextCodeView content={'const answer = 42\n'} filePath="src/example.ts" themeType="dark" />
    )
    expect(vscHtml).toContain('data-lore-default-scheme="false"')
  })
})
