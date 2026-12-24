import { createHash } from 'crypto'

import { Image, Text, View, computed, signal, token } from 'nsh'

import { parseCommitIdentity, normalizeRevisionAuthorEmail, revisionAvatarUrl } from '../src/shared/portable'

/** 只使用历史记录自己的身份。未联网、无邮箱、摘要或图片不可用时，保留中性缩写。
 *  按加载完成的 URL 呈现，避免列表回收行时把上一位作者的头像显示在新行。 */
export function Author(props: { identity: string; online: boolean; detail?: boolean }) {
  const author = computed(() => parseCommitIdentity(props.identity))
  const size = () => (props.detail ? 32 : 21)
  const url = computed(() => {
    if (!props.online) return null
    const mail = normalizeRevisionAuthorEmail(author().email)
    if (!mail) return null
    try {
      return revisionAvatarUrl(createHash('sha256').update(mail).digest('hex'), 64)
    } catch {
      return null
    }
  })
  const loaded = signal<string | null>(null)
  return (
    <View
      class="items-center justify-center"
      style={{
        height: size(),
        width: size(),
        borderRadius: 6,
        overflow: 'hidden',
        backgroundColor: token('secondary')
      }}
    >
      <Text style={{ fontSize: props.detail ? 15 : 11, color: token('muted-foreground') }}>
        {(author().name || author().email || '?').slice(0, 1).toUpperCase()}
      </Text>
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
