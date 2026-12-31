import { createHash } from 'crypto'

import { Image, Text, View, computed, signal, token } from 'nsh'

import { parseCommitIdentity, normalizeRevisionAuthorEmail, revisionAvatarUrl } from '../shared/portable'

const MAX_AVATAR_CACHE = 512
/** 仅在进程内存中缓存邮箱哈希、已知成功/404 头像，绝不持久化到偏好或磁盘。 */
const avatarUrlCache = new Map<string, string>()
const loadedAvatarUrls = new Set<string>()
const failedAvatarUrls = new Set<string>()
const failedAvatarVersion = signal(0)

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

function rememberLoadedAvatar(url: string) {
  if (loadedAvatarUrls.has(url)) return
  if (loadedAvatarUrls.size >= MAX_AVATAR_CACHE) {
    const oldest = loadedAvatarUrls.values().next().value
    if (oldest !== undefined) loadedAvatarUrls.delete(oldest)
  }
  loadedAvatarUrls.add(url)
}

function rememberFailedAvatar(url: string) {
  loadedAvatarUrls.delete(url)
  if (failedAvatarUrls.has(url)) return
  if (failedAvatarUrls.size >= MAX_AVATAR_CACHE) {
    const oldest = failedAvatarUrls.values().next().value
    if (oldest !== undefined) failedAvatarUrls.delete(oldest)
  }
  failedAvatarUrls.add(url)
  failedAvatarVersion.update((v) => v + 1)
}

function buildInitials(source: string): string {
  const clean = source.trim()
  if (!clean) return '?'
  const parts = clean.split(/[\s._-]+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0].slice(0, 1) + parts[1].slice(0, 1)).toUpperCase()
  return clean.slice(0, 2).toUpperCase()
}

/** 只使用历史记录或身份字段本身，不按仓库是否连接远端阻断 Gravatar（d=404 失败时自动回退中性双字母缩写）。
 *  按 URL 精确 keyed 挂载并配合 `fadeDuration={0}` 与内存已加载表，既杜绝列表复用单元格时的旧头像闪现
 *  或错标失败，又让命中缓存的作者头像零延迟瞬显。 */
export function Author(props: { identity: string; online?: boolean; initials?: string; detail?: boolean }) {
  const author = computed(() => parseCommitIdentity(props.identity))
  const size = () => (props.detail ? 28 : 20)
  const url = computed(() => {
    void failedAvatarVersion()
    const mail = normalizeRevisionAuthorEmail(author().email || props.identity)
    if (!mail) return null
    return cachedAvatarUrl(mail)
  })
  const initials = computed(() => buildInitials(props.initials || author().name || author().email || '?'))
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
      <Each of={url() ? [url()!] : []} key={(target) => target}>
        {(src) => {
          const target = src()
          const ready = signal(loadedAvatarUrls.has(target))
          return (
            <Image
              src={target}
              fadeDuration={0}
              style={{
                width: size(),
                height: size(),
                position: 'absolute',
                left: 0,
                top: 0,
                opacity: ready() ? 1 : 0
              }}
              onLoad={() => {
                rememberLoadedAvatar(target)
                ready.set(true)
              }}
              onError={() => {
                rememberFailedAvatar(target)
                ready.set(false)
              }}
            />
          )
        }}
      </Each>
    </View>
  )
}
