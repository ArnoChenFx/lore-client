/*
 * Revision identity 是 Lore 历史元数据中的自由文本。这里只接受“整段内容就是邮箱”
 * 的形式，避免把普通作者名称中的 `@`、尖括号身份或损坏元数据误发给第三方服务。
 * 邮箱完整 RFC 语法远比头像查询需要的边界复杂；当前约束覆盖 Lore 配置中的常见邮箱，
 * 同时拒绝空白、多个 @、缺少域名后缀以及超过协议常用上限的值。
 */
const REVISION_EMAIL_PATTERN = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/u
const MAX_EMAIL_LENGTH = 254

/** Gravatar 官方要求在哈希前去除首尾空白并转为小写。 */
export function normalizeRevisionAuthorEmail(identity: string): string | null {
  const normalized = identity.trim().toLocaleLowerCase('en-US')
  if (normalized.length === 0 || normalized.length > MAX_EMAIL_LENGTH || !REVISION_EMAIL_PATTERN.test(normalized)) {
    return null
  }
  return normalized
}

/** 两种界面共用同一头像地址构造规则。只接收摘要，不请求或缓存个人资料。 */
export function revisionAvatarUrl(hash: string, pixelSize: number): string {
  const safeSize = Math.min(2048, Math.max(1, Math.round(pixelSize)))
  return `https://www.gravatar.com/avatar/${hash}?s=${safeSize}&d=404&r=g`
}
