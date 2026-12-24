import type { ExternalDiffTool } from '../../services/lore/nativeCalls'
import { DEFAULT_EXTERNAL_DIFF_TOOLS, DEFAULT_EXTERNAL_MERGE_TOOLS } from '../../shared/portable'
import type { AvailableExternalTool } from '../../types'

/** 只把已知预设的命令名送去 PATH 探测，避免把用户输入拆成一段 Shell 命令。 */
export const candidates: ExternalDiffTool[] = DEFAULT_EXTERNAL_DIFF_TOOLS.map(
  ({ id, name, executable, arguments: args }) => ({ id, name, executable, arguments: args })
)

export function discoveredTools(results: AvailableExternalTool[]) {
  const matched = new Map(results.map((result) => [result.toolId, result.resolvedExecutable]))
  return candidates.flatMap((tool) => {
    const path = matched.get(tool.id)
    return path ? [{ name: tool.name, path }] : []
  })
}

/** 与原桌面端共用参数顺序和占位符。手动选择可执行文件后保留其精确路径。
 * 无法识别的程序使用常规两路或四路参数，绝不推测 URL 处理器或脚本内容。
 */
export function nativeExternalTool(mode: 'diff' | 'merge', executable: string, label: string): ExternalDiffTool {
  const name = executable
    .split(/[\\/]/)
    .at(-1)
    ?.replace(/\.(exe|cmd|com|bat)$/i, '')
    .toLowerCase()
  const presets = mode === 'diff' ? DEFAULT_EXTERNAL_DIFF_TOOLS : DEFAULT_EXTERNAL_MERGE_TOOLS
  const preset = presets.find((item) => item.executable.toLowerCase() === name)
  return {
    id: preset?.id ?? mode,
    name: preset?.name ?? label,
    executable,
    arguments:
      preset?.arguments ?? (mode === 'diff' ? ['{before}', '{after}'] : ['{remote}', '{local}', '{base}', '{merged}'])
  }
}
