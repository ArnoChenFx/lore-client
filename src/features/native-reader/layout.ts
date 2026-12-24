/** 与桌面命令条相同的分段宽度。三列公用一个起点，收起树时历史与推送按钮右边缘相接。 */
export const rail = {
  repository: 281,
  branch: 241,
  sync: 109,
  push: 108,
  sidebar: 227,
  files: 223,
  primary: 739,
  details: 620
}
export function workspaceCenter(width: number, sidebar: number, preferred?: number | null) {
  const available = width - (sidebar ? sidebar + 1 : 0) - 2
  const defaultSize = sidebar
    ? Math.min(rail.primary, Math.max(rail.primary - sidebar - 1, available - rail.details - 5))
    : rail.primary
  return Math.round(Math.max(320, Math.min(preferred ?? defaultSize, available - 355)))
}
export function pathName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
}
export function nativeTimestamp(timestamp: number | null) {
  if (timestamp === null || !Number.isFinite(timestamp)) return ''
  const d = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    d.getFullYear() +
    '-' +
    pad(d.getMonth() + 1) +
    '-' +
    pad(d.getDate()) +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes())
  )
}
