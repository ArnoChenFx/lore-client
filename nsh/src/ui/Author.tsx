import { createHash } from 'crypto'

import { Image, Text, View, computed, signal, token } from 'nsh'

import { parseCommitIdentity, normalizeRevisionAuthorEmail, revisionAvatarUrl } from '../../../src/shared/portable'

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
    try {
      return revisionAvatarUrl(createHash('sha256').update(mail).digest('hex'), 64)
    } catch {
      return null
    }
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
            onError={() => loaded.set(null)}
          />
        )}
      </Each>
    </View>
  )
}
