import { expect, test } from 'bun:test'

import { authIdentityKey, consolidateAuthIdentities } from '../shared/portable'
import { createGateway } from './lore/nativeGateway'

const first = 'https://first.example',
  second = 'https://second.example'
function grant(authUrl: string, userId: string, resource: string, domains: string, expires: number) {
  return {
    tagName: 'authIdentity',
    data: { authUrl, userId, resource, authorizedDomains: domains, expires, token: 'excluded' }
  }
}

test('merges duplicate account grants but never merges the same user id across issuers', async () => {
  const seen: string[][] = []
  const api = createGateway({
    execute: async (raw) => {
      const { command, args } = JSON.parse(raw).action
      if (command === 'lore_auth_list') {
        expect(args).toEqual({})
        return JSON.stringify({
          Ok: {
            status: 0,
            events: [
              grant(first, '2', '', 'alpha.example', 100),
              grant(first, '2', 'one', 'alpha.example', 250),
              grant(first, '2', 'one', 'alpha.example, beta.example', 150),
              grant(first, '2', 'two', 'gamma.example', 200),
              grant(second, '2', 'separate', 'alpha.example', 200),
              grant(first, '3', 'other', 'elsewhere', 0),
              grant('', '', 'omitted', '', 0)
            ]
          }
        })
      }
      seen.push([args.authUrl, ...args.userIds])
      if (args.authUrl === second) throw Error('Local names are unavailable')
      return JSON.stringify({
        Ok: { status: 0, events: [{ tagName: 'authUserInfo', data: { id: '2', name: 'Studio Artist' } }] }
      })
    },
    events: () => '[]',
    device: async () => '',
    modelFrame: async () => '',
    releaseModel: () => {},
    preview: async () => ''
  })
  const accounts = await api.accounts()
  expect(accounts).toHaveLength(3)
  expect(seen).toEqual([
    [first, '2', '3'],
    [second, '2']
  ])
  expect(accounts.find((item) => item.authUrl === first && item.userId === '2')).toEqual({
    authUrl: first,
    userId: '2',
    resource: 'one, two',
    authorizedDomains: ['alpha.example', 'beta.example', 'gamma.example'],
    displayName: 'Studio Artist',
    expiresAt: 250
  })
  expect(accounts.find((item) => item.authUrl === second)?.displayName).toBeUndefined()
  expect(JSON.stringify(accounts)).not.toContain('excluded')
})

test('does not group different users by display name or mutate their original lists', () => {
  const left = { authUrl: first, userId: 'a|b', resource: 'one', authorizedDomains: ['a'], displayName: 'test' }
  const right = { ...left, userId: 'b', authUrl: first + '|a' }
  expect(authIdentityKey(left)).not.toEqual(authIdentityKey(right))
  expect(consolidateAuthIdentities([left, right, { ...left, authorizedDomains: ['b'] }])).toHaveLength(2)
  expect(left.authorizedDomains).toEqual(['a'])
})
