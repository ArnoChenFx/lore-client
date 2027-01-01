/**
 * 原生行内三方冲突解决视图，对齐 Tauri 的 `ConflictResolutionView`。
 *
 * 复用跨宿主共享的 `parseConflictRegions` 与 `resolvePreparedConflict`，通过 NSH `Editor`
 * 的 `blocks` / `renderBlock` 在每个冲突块上方内联渲染「接受当前 / 接受传入 / 接受双方」
 * 操作条，并用 `decorations` 叠加语法高亮与冲突区域背景，点击后通过 `lore_write_conflict_resolution`
 * 执行带乐观并发校验的条件写回。
 */
import { Text, View, computed, effect, signal, token } from 'nsh'
import {
  Editor,
  type EditorBlock,
  type EditorDecoration,
  type EditorRef,
  type EditorSearch,
  type EditorSearchResult
} from 'nsh/base'

import { buildEditorStyles, spansToEditorDecorations } from '../app/colorSchemes'
import type { PreviewFindHandle } from '../app/desk'
import type { NativeHighlightOutput } from '../services/lore/nativeGateway'
import {
  normalizePatchPath,
  parseConflictRegions,
  resolvePreparedConflict,
  type ConflictRegionAction,
  type PortableConflictChoice
} from '../shared/portable'
import { FindBar } from '../ui/FindBar'
import { Action, Note, type UI } from '../ui/ui'
import { textSignature } from './Preview'

export interface ConflictResolutionPayload {
  expectedContent: string
  resolvedContent: string
}

const CHOICES: ReadonlyArray<{
  choice: PortableConflictChoice
  labelKey: 'conflictAcceptCurrentChange' | 'conflictAcceptIncomingChange' | 'conflictAcceptBothChanges'
}> = [
  { choice: 'current', labelKey: 'conflictAcceptCurrentChange' },
  { choice: 'incoming', labelKey: 'conflictAcceptIncomingChange' },
  { choice: 'both', labelKey: 'conflictAcceptBothChanges' }
]

export function ConflictView(p: {
  ui: UI
  content: string
  filePath: string
  disabled?: boolean
  onResolved: (payload: ConflictResolutionPayload) => void
}) {
  const parsed = computed(() => parseConflictRegions(p.content))
  const cleanPath = computed(() => normalizePatchPath(p.filePath))
  const editorRef = signal<EditorRef | null>(null)
  const findOpen = signal(false)
  const query = signal('')
  const caseSensitive = signal(false)
  const focusToken = signal(0)
  const searchResult = signal<EditorSearchResult>({ count: 0 })
  const search = computed<EditorSearch | null>(() =>
    findOpen() && query() ? { query: query(), caseSensitive: caseSensitive() } : null
  )
  effect(() => {
    if (parsed().status !== 'ready') return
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
  let lastResetPath = ''
  effect(() => {
    const currentPath = cleanPath()
    const ref = editorRef()
    if (!ref) return
    if (lastResetPath && lastResetPath !== currentPath) {
      ref.setScrollOffset({ x: 0, y: 0 })
    }
    lastResetPath = currentPath
  })
  const highlight = signal<{ key: string; baseKey: string; output: NativeHighlightOutput | null } | null>(null)
  const baseKey = computed(() =>
    JSON.stringify([
      p.ui.colorSchemes.activeSchemeId(),
      p.ui.colorSchemes.resolvedAppearance(),
      p.ui.colorSchemes.revision()
    ])
  )
  const hlKey = computed(() => {
    const result = parsed()
    const text = result.status === 'ready' ? result.normalized.contents : ''
    return JSON.stringify([cleanPath(), baseKey(), textSignature(text)])
  })

  let ticket = 0
  effect(() => {
    const result = parsed()
    if (result.status !== 'ready') return
    const key = hlKey()
    const currentBaseKey = baseKey()
    const text = result.normalized.contents
    const path = cleanPath()
    const schemeId = p.ui.colorSchemes.activeSchemeId()
    const appearance = p.ui.colorSchemes.resolvedAppearance()
    if (p.ui.gateway.peekHighlightCode(path, schemeId, appearance, text) !== undefined) {
      ++ticket
      return
    }
    let disposed = false
    const currentTicket = ++ticket
    void p.ui.gateway.highlightCode(path, schemeId, appearance, text).then((output) => {
      if (!disposed && currentTicket === ticket) highlight.set({ key, baseKey: currentBaseKey, output })
    })
    return () => {
      disposed = true
    }
  })

  const activeHighlight = computed(() => {
    const result = parsed()
    if (result.status === 'ready') {
      const cached = p.ui.gateway.peekHighlightCode(
        cleanPath(),
        p.ui.colorSchemes.activeSchemeId(),
        p.ui.colorSchemes.resolvedAppearance(),
        result.normalized.contents
      )
      if (cached !== undefined) return cached
    }
    const state = highlight()
    return state && state.key === hlKey() ? state.output : null
  })

  const activePalette = computed(() => {
    const exact = activeHighlight()
    if (exact) return exact.palette
    const state = highlight()
    if (state && state.baseKey === baseKey() && state.output) return state.output.palette
    return p.ui.gateway.peekThemePalette(p.ui.colorSchemes.activeSchemeId(), p.ui.colorSchemes.resolvedAppearance())
  })

  const regionMap = computed(() => {
    const result = parsed()
    const map = new Map<string, ConflictRegionAction>()
    if (result.status === 'ready') {
      for (const region of result.regions) {
        map.set(`conflict-${region.conflictIndex}`, region)
      }
    }
    return map
  })

  const blocks = computed<EditorBlock[]>(() => {
    const result = parsed()
    if (result.status !== 'ready') return []
    return result.regions.map((region) => ({
      id: `conflict-${region.conflictIndex}`,
      line: region.conflict.startLineIndex,
      placement: 'above',
      height: 30
    }))
  })

  const decorations = computed<EditorDecoration[]>(() => {
    const result = parsed()
    if (result.status !== 'ready') return []
    const base = spansToEditorDecorations(activeHighlight())
    const regionDecorations: EditorDecoration[] = []
    for (const region of result.regions) {
      const { startLineIndex, baseMarkerLineIndex, separatorLineIndex, endLineIndex } = region.conflict
      const currentEnd = baseMarkerLineIndex ?? separatorLineIndex
      // 标记行淡灰高亮
      for (const markerLine of [
        startLineIndex,
        ...(baseMarkerLineIndex !== undefined ? [baseMarkerLineIndex] : []),
        separatorLineIndex,
        endLineIndex
      ]) {
        regionDecorations.push({
          range: { start: { line: markerLine, column: 0 }, end: { line: markerLine, column: 0 } },
          lineStyle: { backgroundColor: token('strong') }
        })
      }
      // 当前更改段（绿色系）
      if (startLineIndex + 1 < currentEnd) {
        regionDecorations.push({
          range: {
            start: { line: startLineIndex + 1, column: 0 },
            end: { line: currentEnd - 1, column: 0 }
          },
          lineStyle: { backgroundColor: token('addition') }
        })
      }
      // diff3 基线段（中性柔和底）
      if (baseMarkerLineIndex !== undefined && baseMarkerLineIndex + 1 < separatorLineIndex) {
        regionDecorations.push({
          range: {
            start: { line: baseMarkerLineIndex + 1, column: 0 },
            end: { line: separatorLineIndex - 1, column: 0 }
          },
          lineStyle: { backgroundColor: token('subtle') }
        })
      }
      // 传入更改段（蓝色系）
      if (separatorLineIndex + 1 < endLineIndex) {
        regionDecorations.push({
          range: {
            start: { line: separatorLineIndex + 1, column: 0 },
            end: { line: endLineIndex - 1, column: 0 }
          },
          lineStyle: { backgroundColor: token('brandSurface') }
        })
      }
    }
    return [...regionDecorations, ...base]
  })

  const styles = computed(() => buildEditorStyles(activePalette()))

  function applyChoice(blockId: string, choice: PortableConflictChoice) {
    const result = parsed()
    if (result.status !== 'ready') return
    const action = regionMap().get(blockId)
    if (!action) return
    const resolved = resolvePreparedConflict(
      { name: p.filePath, contents: result.normalized.contents },
      action,
      choice,
      result.normalized.syntheticMarkerLineIndices
    )
    if (resolved) {
      p.onResolved({ expectedContent: p.content, resolvedContent: resolved.contents })
    }
  }

  return (
    <View class="flex-1" testID="conflict-resolution-view">
      <If
        when={parsed().status === 'ready'}
        else={
          <View class="gap-1 p-4 flex-1 items-center justify-center">
            <Text class="text-destructive text-sm font-semibold">{p.ui.t('conflictContentInvalid')}</Text>
            <Note text={p.ui.t('conflictContentInvalidHint')} />
          </View>
        }
      >
        <View class="flex-1">
          <If when={findOpen()}>
            <View style={{ borderBottomWidth: 1, borderColor: token('border'), backgroundColor: token('panel') }}>
              <FindBar
                ui={p.ui}
                id="conflict-find"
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
            value={
              parsed().status === 'ready'
                ? (parsed() as Extract<ReturnType<typeof parsed>, { status: 'ready' }>).normalized.contents
                : ''
            }
            language={cleanPath()}
            search={search()}
            onSearchChange={(e) => searchResult.set(e.result)}
            readOnly
            lineNumbers
            folding={false}
            indentGuides={false}
            activeLine={false}
            scrollBeyondLastLine={false}
            highlighting={false}
            decorations={decorations()}
            blocks={blocks()}
            renderBlock={(block) => (
              <View
                class="gap-1 px-2 flex-row items-center"
                style={{
                  height: 30,
                  backgroundColor: token('card'),
                  borderTopWidth: 1,
                  borderBottomWidth: 1,
                  borderColor: token('border')
                }}
              >
                <Each of={CHOICES} key={(item) => item.choice}>
                  {(item) => (
                    <Action
                      id={`${block.id}-${item().choice}`}
                      compact
                      disabled={!!p.disabled}
                      label={p.ui.t(item().labelKey)}
                      onPress={() => applyChoice(block.id, item().choice)}
                    />
                  )}
                </Each>
              </View>
            )}
            styles={styles()}
            fontFamily="monospace"
            fontSize={12}
            lineHeight={20}
            style={{ flex: 1 }}
          />
        </View>
      </If>
    </View>
  )
}
