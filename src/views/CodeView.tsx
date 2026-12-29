/**
 * 只读代码文件查看器，对齐 Tauri 的 `TextCodeView`。
 *
 * 使用 NSH 原生虚拟化 `Editor` 组件提供行号、代码折叠、缩进线和跨行文本复制，
 * 并通过 Rust 侧 TextMate 引擎实时应用当前暗/浅配色方案（16 套内置 + 自定义 JSON）。
 */
import { View, computed, effect, signal } from 'nsh'
import { Editor, type EditorDecoration } from 'nsh/base'

import { buildEditorStyles, spansToEditorDecorations } from '../app/colorSchemes'
import type { NativeHighlightOutput } from '../services/lore/nativeGateway'
import { normalizePatchPath } from '../shared/portable'
import type { UI } from '../ui/ui'
import { textSignature } from './Preview'

export function CodeView(p: { ui: UI; content: string; filePath: string; testID?: string }) {
  const highlight = signal<{ key: string; baseKey: string; output: NativeHighlightOutput | null } | null>(null)
  const cleanPath = computed(() => normalizePatchPath(p.filePath))
  const baseKey = computed(() => {
    const store = p.ui.colorSchemes
    return JSON.stringify([cleanPath(), store.activeSchemeId(), store.resolvedAppearance(), store.revision()])
  })
  const schemeKey = computed(() => JSON.stringify([baseKey(), textSignature(p.content)]))

  let ticket = 0
  effect(() => {
    // 依赖 schemeKey 和 p.content，确保换文件、换配色方案或重载自定义 JSON 后立即清掉旧文件高亮。
    const key = schemeKey()
    const currentBaseKey = baseKey()
    const content = p.content
    const path = cleanPath()
    const schemeId = p.ui.colorSchemes.activeSchemeId()
    const appearance = p.ui.colorSchemes.resolvedAppearance()
    let disposed = false
    const currentTicket = ++ticket
    void p.ui.gateway.highlightCode(path, schemeId, appearance, content).then((result) => {
      if (!disposed && currentTicket === ticket) highlight.set({ key, baseKey: currentBaseKey, output: result })
    })
    return () => {
      disposed = true
    }
  })

  const currentHighlight = computed(() => {
    const state = highlight()
    return state && state.key === schemeKey() ? state.output : null
  })
  // 同文件同配色正文刚刷新时保留配色面板，避免编辑器背景色瞬间闪回默认主题。
  const activePalette = computed(() => {
    const exact = currentHighlight()
    if (exact) return exact.palette
    const state = highlight()
    if (state && state.baseKey === baseKey() && state.output) return state.output.palette
    return null
  })
  const decorations = computed<EditorDecoration[]>(() => spansToEditorDecorations(currentHighlight()))
  const styles = computed(() => buildEditorStyles(activePalette()))
  const hasNativeHighlight = computed(() => {
    if (currentHighlight() !== null) return true
    const state = highlight()
    return Boolean(state && state.baseKey === baseKey() && state.output !== null)
  })

  return (
    <View class="flex-1" testID={p.testID ?? 'code-view'}>
      <Editor
        value={p.content}
        language={cleanPath()}
        readOnly
        lineNumbers
        folding
        indentGuides
        activeLine={false}
        scrollBeyondLastLine={false}
        highlighting={!hasNativeHighlight()}
        decorations={decorations()}
        styles={styles()}
        fontFamily="monospace"
        fontSize={12}
        lineHeight={20}
        style={{ flex: 1 }}
      />
    </View>
  )
}
