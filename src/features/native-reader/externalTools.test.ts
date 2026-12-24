import { expect, test } from 'bun:test'

import {
  nativeExternalTool,
  toolInputError,
  toolsFor,
  addTool,
  patchTool,
  removeTool,
  launchableTools
} from './externalTools'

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
    launchableTools({ diffTool: '', mergeTool: '' }, 'diff', [
      { toolId: 'diff-vscode', resolvedExecutable: 'code.cmd' },
      { toolId: 'other', resolvedExecutable: 'unused' }
    ])
  ).toEqual([
    {
      id: 'diff-vscode',
      name: 'Visual Studio Code',
      executable: 'code.cmd',
      arguments: ['--wait', '--diff', '{before}', '{after}']
    }
  ])
})
test('validates native tool edits against Rust UTF-8 limits before saving', () => {
  expect(toolInputError({ name: '工具'.repeat(21) + 'ab' })).toBeNull()
  expect(toolInputError({ name: '工具'.repeat(21) + '🖋' })).toBe('invalidToolName')
  expect(toolInputError({ executable: 'x\0y' })).toBe('invalidToolPath')
  expect(toolInputError({ arguments: Array(64).fill('abc') })).toBeNull()
  expect(toolInputError({ arguments: Array(65).fill('abc') })).toBe('invalidTemplate')
  expect(toolInputError({ arguments: ['文'.repeat(1366)] })).toBe('invalidTemplate')
})

test('migrates only once, preserves explicit emptiness and keeps merge and diff independent', () => {
  const old = { diffTool: 'C:/Tools/Code.exe', mergeTool: 'C:/Custom/Merge.exe' }
  const diff = toolsFor(old, 'diff'),
    merge = toolsFor(old, 'merge')
  expect(diff.filter((item) => item.primary)).toHaveLength(1)
  expect(diff.find((item) => item.primary)?.arguments).toContain('--diff')
  expect(merge[0]).toMatchObject({ executable: old.mergeTool, kind: 'custom', primary: true })
  expect(toolsFor({ ...old, externalMergeTools: [] }, 'merge')).toEqual([])
  expect(toolsFor({ ...old, externalMergeTools: [] }, 'diff')).toEqual(diff)
})
test('creates distinct presets and launches only a resolved executable with a valid template', () => {
  const empty = { diffTool: '', mergeTool: '' }
  const tools = addTool(addTool([], 'diff', 'vscode'), 'diff', 'vscode')
  expect(tools[0].id).not.toEqual(tools[1].id)
  const args = ['--left', '{before}', '--right', '{after}']
  const updated = patchTool(tools, tools[1].id, { primary: true, arguments: args })
  expect(updated.map((item) => item.primary)).toEqual([false, true])
  const options = { ...empty, externalDiffTools: updated }
  const resolved = [{ toolId: tools[1].id, resolvedExecutable: 'C:/Tools/Code.exe' }]
  expect(launchableTools(options, 'diff', resolved)).toEqual([
    { id: tools[1].id, name: 'Visual Studio Code', executable: resolved[0].resolvedExecutable, arguments: args }
  ])
  expect(
    launchableTools(
      { ...options, externalDiffTools: patchTool(updated, tools[1].id, { arguments: ['--flag'] }) },
      'diff',
      resolved
    )
  ).toEqual([])
  expect(removeTool(updated, tools[1].id)[0].primary).toBe(true)
  expect(removeTool([tools[0]], tools[0].id)).toEqual([])
})
