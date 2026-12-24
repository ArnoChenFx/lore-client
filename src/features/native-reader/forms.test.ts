import { expect, test } from 'bun:test'

import type { NativeReaderWorkspace } from '../../types'
import { formAction, publicFields } from './forms'

const workspace: NativeReaderWorkspace = {
  root: 'root',
  branch: 'current',
  head: 'head',
  anchor: 'head',
  entries: [],
  tags: [],
  branches: [],
  remoteState: 'local'
}

test('binds a specific account and refuses a partially blank account form', () => {
  const op = 'lore_auth_repository_binding_set'
  for (const partial of [{}, { authUrl: 'issuer' }, { userId: 'id' }]) {
    expect(() => formAction(op, partial, workspace)).toThrow()
  }
  const action = formAction(op, { userId: 'id', authUrl: 'issuer', repositoryPath: 'outside' }, workspace)
  expect(action.args).toEqual({ repositoryPath: 'root', userId: 'id', authUrl: 'issuer' })
})

test('keeps authentication secrets and editor buffers out of confirmation summaries', () => {
  const args = {
    path: 'source/file.txt',
    token: 'sensitive',
    expectedContent: 'source',
    content: 'target',
    patch: 'patch',
    expectedSession: {},
    tool: {}
  }
  expect(publicFields(args)).toEqual([['path', 'source/file.txt']])
})

test('keeps the exact source and previous checkouts separate on branch creation', () => {
  const form = {
    branch: 'feature',
    sourceBranch: 'topic',
    sourceRevision: 'old',
    previousBranch: 'current',
    previousRevision: 'head'
  }
  expect(formAction('lore_branch_create_from', form, workspace).args).toEqual({ ...form, repositoryPath: 'root' })
  expect(() => formAction('lore_branch_create_from', { ...form, sourceRevision: '' }, workspace)).toThrow()
})
