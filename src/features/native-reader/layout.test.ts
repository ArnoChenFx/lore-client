import { expect, test } from 'bun:test'

import { nativeTimestamp, pathName, rail, workspaceCenter } from './layout'

test('keeps the history edge aligned when pinning a sidebar on a small display', () => {
  expect(workspaceCenter(1280, 0)).toBe(739)
  expect(workspaceCenter(1280, rail.sidebar) + rail.sidebar + 1).toBe(739)
  expect(workspaceCenter(1920, rail.sidebar)).toBe(739)
  expect(workspaceCenter(1280, rail.sidebar, 450)).toBe(450)
  expect(workspaceCenter(1920, 0, 1480)).toBe(1480)
  expect(workspaceCenter(1280, rail.sidebar, 1480)).toBeLessThan(700)
  expect(workspaceCenter(1280, rail.sidebar, 1)).toBe(320)
})
test('uses the same basename on either platform and does not invent a missing timestamp', () => {
  expect(pathName('E:\\Depot\\World\\')).toBe('World')
  expect(pathName('/home/projects/World')).toBe('World')
  expect(nativeTimestamp(null)).toBe('')
  expect(nativeTimestamp(new Date(2026, 11, 2, 7, 9).getTime())).toBe('2026-12-02 07:09')
})
