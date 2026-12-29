import { createHash } from 'crypto'

import { Image, Text, View, computed, signal, token } from 'nsh'

import { parseCommitIdentity, normalizeRevisionAuthorEmail, revisionAvatarUrl } from '../shared/portable'

const MAX_AVATAR_CACHE = 512
/** 仅在进程内存中缓存邮箱哈希与已知 404 头像，绝不持久化到偏好或磁盘。 */
const avatarUrlCache = new Map<string, string>()
const failedAvatarUrls = new Set<string>()

function cachedAvatarUrl(mail: string): string | null {
  const existing = avatarUrlCache.get(mail)
  if (existing) return failedAvatarUrls.has(existing) ? null : existing
  try {
    const built = revisionAvatarUrl(createHash('sha256').update(mail).digest('hex'), 64)
    if (avatarUrlCache.size >= MAX_AVATAR_CACHE) {
      const oldest = avatarUrlCache.keys().next().value
      if (oldest !== undefined) avatarUrlCache.delete(oldest)
    }
    avatarUrlCache.set(mail, built)
    return failedAvatarUrls.has(built) ? null : built
  } catch {
    return null
  }
}

function rememberFailedAvatar(url: string) {
  if (failedAvatarUrls.size >= MAX_AVATAR_CACHE) {
    const oldest = failedAvatarUrls.values().next().value
    if (oldest !== undefined) failedAvatarUrls.delete(oldest)
  }
  failedAvatarUrls.add(url)
}

function buildInitials(source: string): string {
  const clean = source.trim()
  if (!clean) return '?'
  const parts = clean.split(/[\s._-]+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0].slice(0, 1) + parts[1].slice(0, 1)).toUpperCase()
  return clean.slice(0, 2).toUpperCase()
}

/** 只使用历史记录或身份字段本身，不按仓库是否连接远端阻断 Gravatar（d=404 失败时自动回退中性双字母缩写）。
 *  按加载完成的 URL 呈现，避免列表回收行时把上一位作者的头像显示在新行。 */
export function Author(props: { identity: string; online?: boolean; initials?: string; detail?: boolean }) {
  const author = computed(() => parseCommitIdentity(props.identity))
  const size = () => (props.detail ? 28 : 20)
  const url = computed(() => {
    const mail = normalizeRevisionAuthorEmail(author().email || props.identity)
    if (!mail) return null
    return cachedAvatarUrl(mail)
  })
  const initials = computed(() => buildInitials(props.initials || author().name || author().email || '?'))
  const loaded = signal<string | null>(null)
  return (
    <View
      class="items-center justify-center"
      style={{
        height: size(),
        width: size(),
        borderRadius: 16,
        borderWidth: 1,
        borderColor: token('lineStrong'),
        flexShrink: 0,
        overflow: 'hidden',
        backgroundColor: token('secondary')
      }}
    >
      <Text style={{ fontSize: props.detail ? 11 : 9, fontWeight: '600', color: token('soft') }}>{initials()}</Text>
      <Each of={url() ? [url()!] : []}>
        {(key) => (
          <Image
            src={key()}
            style={{
              width: size(),
              height: size(),
              position: 'absolute',
              left: 0,
              top: 0,
              opacity: loaded() === key() ? 1 : 0
            }}
            onLoad={() => loaded.set(key())}
            onError={() => {
              rememberFailedAvatar(key())
              loaded.set(null)
            }}
          />
        )}
      </Each>
    </View>
  )
}
