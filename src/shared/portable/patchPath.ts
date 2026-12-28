/**
 * 把补丁头部得到的路径归一化为真实仓库路径。
 *
 * 1. 统一把 Windows 反斜杠转为 `/`，去掉首段 `a/`、`b/` 前缀；
 * 2. 剥离 Lore 统一 Diff 标签末尾的 `@<revision_number>` 后缀，避免语法高亮器误判扩展名
 *    或导致 Rust 按路径读取全文失败。
 */
export function normalizePatchPath(path: string): string {
  return path
    .replaceAll('\\', '/')
    .replace(/^[ab]\//, '')
    .replace(/@\d+$/, '')
}
