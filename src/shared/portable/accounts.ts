import type { LoreAuthIdentity, Repository } from '../../types'

export function authIdentityKey(identity: Pick<LoreAuthIdentity, 'authUrl' | 'userId'>): string {
  return `${encodeURIComponent(identity.authUrl)}|${encodeURIComponent(identity.userId)}`
}

/** 把 Lore 的认证条目和多个资源授权合并为一个可选择的设备账户。 */
export function consolidateAuthIdentities(identities: LoreAuthIdentity[]): LoreAuthIdentity[] {
  // 一个账户通常包含身份根记录和多个资源授权，不能按行数展示，也不能单凭 userId 合并不同服务。
  const accounts = new Map<string, LoreAuthIdentity>()
  const resources = new Map<string, Set<string>>()
  const domains = new Map<string, Set<string>>()
  for (const identity of identities) {
    if (!identity.authUrl || !identity.userId) continue
    const key = authIdentityKey(identity)
    let account = accounts.get(key)
    if (!account) {
      account = { authUrl: identity.authUrl, userId: identity.userId, resource: '', authorizedDomains: [] }
      accounts.set(key, account)
      resources.set(key, new Set())
      domains.set(key, new Set())
    }
    if (identity.resource) resources.get(key)!.add(identity.resource)
    for (const domain of identity.authorizedDomains) if (domain) domains.get(key)!.add(domain)
    if (identity.displayName && !account.displayName) account.displayName = identity.displayName
    if (identity.expiresAt && identity.expiresAt > (account.expiresAt ?? 0)) account.expiresAt = identity.expiresAt
  }
  for (const [key, account] of accounts) {
    account.resource = [...resources.get(key)!].join(', ')
    account.authorizedDomains = [...domains.get(key)!]
  }
  return [...accounts.values()].sort((left, right) =>
    (left.displayName || left.userId).localeCompare(right.displayName || right.userId)
  )
}

/**
 * 为账户绑定页生成稳定的仓库顺序。
 *
 * 仓库快照的输入顺序会随打开、刷新和异步完成时机变化，因此这里复制后排序，既不
 * 修改上层会话数组，也通过路径与 ID 为同名仓库提供确定的平局规则。
 */
export function sortRepositoriesForAccountBinding<T extends Pick<Repository, 'id' | 'name' | 'path'>>(
  repositories: readonly T[]
): T[] {
  return [...repositories].sort((left, right) => {
    const fields: Array<[string, string]> = [
      [left.name.toLocaleLowerCase('en-US'), right.name.toLocaleLowerCase('en-US')],
      [left.name, right.name],
      [left.path.toLocaleLowerCase('en-US'), right.path.toLocaleLowerCase('en-US')],
      [left.path, right.path],
      [left.id, right.id]
    ]
    for (const [leftField, rightField] of fields) {
      if (leftField !== rightField) return leftField < rightField ? -1 : 1
    }
    return 0
  })
}
