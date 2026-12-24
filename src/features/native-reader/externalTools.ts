import type { ExternalDiffTool } from '../../services/lore/nativeCalls'
import {
  DEFAULT_EXTERNAL_DIFF_TOOLS,
  DEFAULT_EXTERNAL_MERGE_TOOLS,
  createCustomExternalTool,
  externalToolPreset,
  isExternalToolConfigured,
  orderExternalTools
} from '../../shared/portable'
import type {
  AvailableExternalTool,
  ExternalDiffToolKind,
  ExternalDiffToolPreference,
  NativeDesktopOptions
} from '../../types'

/** NSH 不依赖浏览器编码器。Rust 的字符串上限以 UTF-8 字节计算，
 * 中文名称与补充平面字符都不能直接按 JS 的 UTF-16 长度提交。 */
function fits(value: string, limit: number) {
  if (value.length > limit || value.includes('\0')) return false
  if (value.length * 3 <= limit) return true
  let bytes = 0
  for (const char of value) {
    const point = char.codePointAt(0)!
    bytes += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4
    if (bytes > limit) return false
  }
  return true
}

export function toolInputError(
  patch: Partial<Pick<ExternalDiffToolPreference, 'name' | 'arguments' | 'executable'>>
): 'invalidToolName' | 'invalidToolPath' | 'invalidTemplate' | null {
  if (patch.name !== undefined && !fits(patch.name, 128)) return 'invalidToolName'
  if (patch.executable !== undefined && !fits(patch.executable, 4096)) return 'invalidToolPath'
  if (patch.arguments && (patch.arguments.length > 64 || patch.arguments.some((arg) => !fits(arg, 4096))))
    return 'invalidTemplate'
  return null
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

export type ToolMode = 'diff' | 'merge'
type Preference = ExternalDiffToolPreference

/** 仅当分组不存在时采纳旧的单路径设置。保留用户明确删除全部工具的空数组。 */
export function toolsFor(
  options: Pick<NativeDesktopOptions, 'diffTool' | 'mergeTool' | 'externalDiffTools' | 'externalMergeTools'>,
  mode: ToolMode
): Preference[] {
  const stored = mode === 'diff' ? options.externalDiffTools : options.externalMergeTools
  if (stored) return stored
  const presets = mode === 'diff' ? DEFAULT_EXTERNAL_DIFF_TOOLS : DEFAULT_EXTERNAL_MERGE_TOOLS
  const path = mode === 'diff' ? options.diffTool : options.mergeTool
  if (!path) return presets
  const old = nativeExternalTool(mode, path, path.split(/[\\/]/).at(-1) ?? path)
  const known = presets.some((item) => item.id === old.id)
  const restored = presets.map((item) =>
    item.id === old.id ? { ...item, executable: path, primary: true } : { ...item, primary: false }
  )
  return known
    ? restored
    : [
        { ...old, name: fits(old.name, 128) ? old.name : mode, id: mode + '-imported', kind: 'custom', primary: true },
        ...restored
      ]
}

export function patchTool(
  tools: Preference[],
  id: string,
  patch: Partial<Pick<Preference, 'name' | 'executable' | 'primary' | 'arguments'>>
) {
  if (!tools.some((item) => item.id === id)) return tools
  return tools.map((tool) =>
    tool.id === id ? { ...tool, ...patch } : patch.primary ? { ...tool, primary: false } : tool
  )
}

export function addTool(tools: Preference[], mode: ToolMode, kind: Exclude<ExternalDiffToolKind, 'none'>) {
  if (tools.length >= 32) return tools
  const source = kind === 'custom' ? createCustomExternalTool(mode) : externalToolPreset(mode, kind)
  let id = source.id
  for (let i = 2; tools.some((tool) => tool.id === id); i++) id = source.id + '-' + i
  return [...tools, { ...source, id, primary: !tools.length }]
}
export function removeTool(tools: Preference[], id: string) {
  const remaining = tools.filter((tool) => tool.id !== id)
  if (remaining.length && tools.find((tool) => tool.id === id)?.primary)
    remaining[0] = { ...remaining[0], primary: true }
  return remaining
}

/** IPC 只接收配置投影，不能将界面选择状态、主工具标记等额外字段传入执行器。 */
export function executableTool(tool: Preference, executable = tool.executable): ExternalDiffTool {
  return { id: tool.id, name: tool.name, executable, arguments: tool.arguments }
}
export function toolsToDetect(options: NativeDesktopOptions) {
  return (['merge', 'diff'] as const).flatMap((mode) =>
    toolsFor(options, mode)
      .filter((item) => isExternalToolConfigured(item, mode))
      .map((item) => executableTool(item))
  )
}

export function launchableTools(
  options: Parameters<typeof toolsFor>[0],
  mode: ToolMode,
  matches: AvailableExternalTool[]
) {
  const paths = new Map(matches.map((result) => [result.toolId, result.resolvedExecutable]))
  return orderExternalTools(toolsFor(options, mode))
    .filter((item) => isExternalToolConfigured(item, mode) && !!paths.get(item.id))
    .map((item) => executableTool(item, paths.get(item.id)))
}
