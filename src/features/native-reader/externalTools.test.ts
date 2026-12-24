import { expect, test } from 'bun:test'

import { nativeExternalTool, discoveredTools } from './externalTools'

test('uses the configured command path and the same editor flags in either shell', () => {
  const path = 'C:\\Editors\\Visual Studio Code\\Code.exe'
  expect(nativeExternalTool('diff', path, 'editor')).toMatchObject({
    executable: path,
    arguments: ['--wait', '--diff', '{before}', '{after}']
  })
  expect(nativeExternalTool('merge', 'code.cmd', 'editor').arguments).toEqual([
    '--wait',
    '--merge',
    '{remote}',
    '{local}',
    '{base}',
    '{merged}'
  ])
  expect(nativeExternalTool('merge', '/opt/p4merge', 'editor').arguments).toEqual([
    '{base}',
    '{remote}',
    '{local}',
    '{merged}'
  ])
  expect(nativeExternalTool('diff', '/tmp/endcode', 'editor').arguments).toEqual(['{before}', '{after}'])
})
test('shows only tools actually resolved by the native host', () => {
  expect(
    discoveredTools([
      { toolId: 'diff-vscode', resolvedExecutable: 'code.cmd' },
      { toolId: 'other', resolvedExecutable: 'unused' }
    ])
  ).toEqual([{ name: 'Visual Studio Code', path: 'code.cmd' }])
})
