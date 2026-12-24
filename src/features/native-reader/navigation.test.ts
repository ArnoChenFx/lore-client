import { expect, test } from 'bun:test'

import { branchFor, reorderProjects } from './navigation'

const branch = {
  id: 'local:1',
  name: 'artist',
  latest: 'C',
  branchPoint: 'B',
  remote: false,
  archived: false,
  current: true
}
const entries = [
  { revision: 'C', parentIds: ['B', 'M'] },
  { revision: 'B', parentIds: ['A'] },
  { revision: 'A', parentIds: [] }
]
test('stops at the inclusive branch point and ignores a merge parent', () => {
  expect(branchFor({ revision: 'B' }, [branch], entries)).toBe('artist')
  for (const revision of ['A', 'M']) expect(branchFor({ revision }, [branch], entries)).toBe('')
  expect(
    branchFor(
      { revision: 'A' },
      [branch, { ...branch, current: false, name: 'main', latest: 'B', branchPoint: null }],
      entries
    )
  ).toBe('main')
})
test('does not invent a parent on partial, cyclic or archived history', () => {
  expect(branchFor({ revision: 'B' }, [branch], [])).toBe('')
  expect(branchFor({ revision: 'B' }, [branch], [{ revision: 'C', parentIds: ['C'] }])).toBe('')
  expect(
    branchFor(
      { revision: 'C' },
      [
        { ...branch, remote: true },
        { ...branch, archived: true }
      ],
      entries
    )
  ).toBe('')
})
test('reorders tabs on either side without reopening closed projects', () => {
  const roots = ['A', 'B', 'C']
  expect(reorderProjects(roots, 'B', 'C', true)).toEqual(['A', 'C', 'B'])
  expect(reorderProjects(roots, 'C', 'A', false)).toEqual(['C', 'A', 'B'])
  expect(reorderProjects(roots, 'deleted', 'A', true)).toBe(roots)
  expect(reorderProjects(roots, 'A', 'B', false)).toBe(roots)
  expect(reorderProjects(roots, 'A', 'deleted', true)).toBe(roots)
})
