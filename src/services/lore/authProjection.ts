import type { LoreAuthIdentity, LoreEvent } from '../../types'
import { readNumber, readString } from './utils'

/** Auth 服务之间的 userId 不保证全局唯一，显示名缓存必须同时包含认证端点。 */
function authIdentityKey(authUrl: string, userId: string): string {
  return `${authUrl}\u0000${userId}`
}

export function parseAuthIdentities(events: LoreEvent[]): LoreAuthIdentity[] {
  return events
    .filter((event) => event.tagName === 'authIdentity')
    .map((event) => {
      const userId = readString(event.data.userId)
      const expires = readNumber(event.data.expires)
      return {
        authUrl: readString(event.data.authUrl),
        resource: readString(event.data.resource),
        userId,
        authorizedDomains: readString(event.data.authorizedDomains)
          .split(',')
          .map((domain) => domain.trim())
          .filter(Boolean),
        expiresAt: expires > 0 ? expires : undefined,
        displayName: undefined
      }
    })
    .filter((identity) => identity.authUrl.length > 0 && identity.userId.length > 0)
}

/** 两个宿主都只在认证端点内批量读取本地显示名。名称查询失败不阻塞其余端点，
 * 也不能把当前提交者名称当成服务端身份。永远不把事件的其他字段透传给 UI。
 */
export async function resolveAuthIdentities(
  events: LoreEvent[],
  names: (authUrl: string, userIds: string[]) => Promise<LoreEvent[]>
) {
  const identities = parseAuthIdentities(events)
  const groups = new Map<string, Set<string>>()
  for (const identity of identities) {
    const bucket = groups.get(identity.authUrl) ?? new Set<string>()
    bucket.add(identity.userId)
    groups.set(identity.authUrl, bucket)
  }
  const values = new Map<string, string>()
  await Promise.all(
    [...groups].map(async ([authUrl, ids]) => {
      try {
        for (const event of await names(authUrl, [...ids])) {
          if (event.tagName !== 'authUserInfo') continue
          const id = readString(event.data.id)
          const label = readString(event.data.name)
          if (ids.has(id) && label && label !== id) values.set(authIdentityKey(authUrl, id), label)
        }
      } catch {
        /* 账户本身仍可显示、解绑和退出，保留不可变用户 ID。 */
      }
    })
  )
  return identities.map((row) => ({ ...row, displayName: values.get(authIdentityKey(row.authUrl, row.userId)) }))
}
