/**
 * 只读代码文件查看器，对齐 Tauri 的 `TextCodeView`。
 *
 * 使用 NSH 原生虚拟化 `Editor` 组件提供行号、代码折叠、缩进线和跨行文本复制，
 * 并通过 Rust 侧 TextMate 引擎实时应用当前暗/浅配色方案（16 套内置 + 自定义 JSON）。
 */
import { View, computed, effect, signal, token } from 'nsh'
import { Editor, type EditorDecoration, type EditorRef, type EditorSearch, type EditorSearchResult } from 'nsh/base'

import { buildEditorStyles, spansToEditorDecorations } from '../app/colorSchemes'
import type { PreviewFindHandle } from '../app/desk'
import type { NativeHighlightOutput } from '../services/lore/nativeGateway'
import { normalizePatchPath } from '../shared/portable'
import { FindBar } from '../ui/FindBar'
import type { UI } from '../ui/ui'
import { textSignature } from './Preview'

export function CodeView(p: { ui: UI; content: string; filePath: string; testID?: string }) {
  const editorRef = signal<EditorRef | null>(null)
  const highlight = signal<{ key: string; baseKey: string; output: NativeHighlightOutput | null } | null>(null)
  const findOpen = signal(false)
  const query = signal('')
  const caseSensitive = signal(false)
  const focusToken = signal(0)
  const searchResult = signal<EditorSearchResult>({ count: 0 })

  const cleanPath = computed(() => normalizePatchPath(p.filePath))
  // 配色面板身份与具体文件路径解耦，在非默认主题下切换文件时不闪回默认背景色。
  const baseKey = computed(() => {
    const store = p.ui.colorSchemes
    return JSON.stringify([store.activeSchemeId(), store.resolvedAppearance(), store.revision()])
  })
  const schemeKey = computed(() => JSON.stringify([cleanPath(), baseKey(), textSignature(p.content)]))
  const search = computed<EditorSearch | null>(() =>
    findOpen() && query() ? { query: query(), caseSensitive: caseSensitive() } : null
  )

  effect(() => {
    const handle: PreviewFindHandle = {
      open: () => {
        findOpen.set(true)
        focusToken.update((n) => n + 1)
      },
      close: () => findOpen.set(false),
      isOpen: () => findOpen(),
      findNext: () => editorRef()?.run('findNext'),
      findPrevious: () => editorRef()?.run('findPrevious')
    }
    const unregister = p.ui.desk.registerPreviewFind(handle)
    return () => unregister()
  })

  // 切换到不同文件时重置滚动位置与代码折叠，同文件刷新则保留当前阅读位置。
  let lastResetPath = ''
  effect(() => {
    const path = cleanPath()
    const ref = editorRef()
    if (!ref) return
    if (lastResetPath && lastResetPath !== path) {
      ref.setFolds([])
      ref.setScrollOffset({ x: 0, y: 0 })
    }
    lastResetPath = path
  })

  let ticket = 0
  effect(() => {
    // 依赖 schemeKey 和 p.content，确保换文件、换配色方案或重载自定义 JSON 后立即清掉旧文件高亮。
    const key = schemeKey()
    const currentBaseKey = baseKey()
    const content = p.content
    const path = cleanPath()
    const schemeId = p.ui.colorSchemes.activeSchemeId()
    const appearance = p.ui.colorSchemes.resolvedAppearance()
    if (p.ui.gateway.peekHighlightCode(path, schemeId, appearance, content) !== undefined) {
      ++ticket
      return
    }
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
    const cached = p.ui.gateway.peekHighlightCode(
      cleanPath(),
      p.ui.colorSchemes.activeSchemeId(),
      p.ui.colorSchemes.resolvedAppearance(),
      p.content
    )
    if (cached !== undefined) return cached
    const state = highlight()
    return state && state.key === schemeKey() ? state.output : null
  })
  // 切文件或同文件正文刚刷新、异步高亮尚在计算时沿用同配色面板，避免编辑器背景色瞬间闪回默认主题。
  const activePalette = computed(() => {
    const exact = currentHighlight()
    if (exact) return exact.palette
    const state = highlight()
    if (state && state.baseKey === baseKey() && state.output) return state.output.palette
    return p.ui.gateway.peekThemePalette(p.ui.colorSchemes.activeSchemeId(), p.ui.colorSchemes.resolvedAppearance())
  })
  const decorations = computed<EditorDecoration[]>(() => spansToEditorDecorations(currentHighlight()))
  const styles = computed(() => buildEditorStyles(activePalette()))

  return (
    <View class="flex-1" testID={p.testID ?? 'code-view'}>
      <If when={findOpen()}>
        <View style={{ borderBottomWidth: 1, borderColor: token('border'), backgroundColor: token('panel') }}>
          <FindBar
            ui={p.ui}
            id="code-find"
            query={query()}
            setQuery={(next) => query.set(next)}
            current={searchResult().current ?? -1}
            total={searchResult().count}
            caseSensitive={caseSensitive()}
            setCaseSensitive={(next) => caseSensitive.set(next)}
            previous={() => editorRef()?.run('findPrevious')}
            next={() => editorRef()?.run('findNext')}
            close={() => findOpen.set(false)}
            focusToken={focusToken()}
          />
        </View>
      </If>
      <Editor
        ref={(ref) => editorRef.set(ref)}
        value={p.content}
        language={cleanPath()}
        search={search()}
        onSearchChange={(e) => searchResult.set(e.result)}
        readOnly
        lineNumbers
        folding
        indentGuides
        activeLine={false}
        scrollBeyondLastLine={false}
        highlighting={false}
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
