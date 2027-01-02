import { Scroll, Text, View, computed, effect, signal, token, type ScrollRef } from 'nsh'
import { Button, TextView, type TextViewRange, type TextViewRef } from 'nsh/base'

import type { PreviewFindHandle } from '../app/desk'
import { findTextRangesResult, stepSearchIndex } from '../shared/portable'
import { FindBar } from '../ui/FindBar'
import type { UI } from '../ui/ui'

export interface MarkdownFindControl {
  open: () => boolean
  close: () => void
  focusToken: () => number
  sideLabel?: string
  onFocus?: () => void
  testID: string
  compact?: boolean
  registerNav?: (nav: { next: () => void; previous: () => void } | null) => void
}

/** 快速 32 位 FNV-1a 内容指纹，避免与 Preview.tsx 循环依赖并确保同路径正文热更新时重建 TextView。 */
function contentHash(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`
}

/**
 * 可搜索的 Markdown 渲染预览，复用 NSH `TextView.parse` / `plainText` / `searchMatches` / `revealRange`。
 * 独立使用时自行管理查找栏并注册 `PreviewFindHandle`；双栏对比时通过 `find` prop 由外层统一编排。
 */
export function MarkdownPreview(p: {
  ui: UI
  filePath: string
  content: string
  testID?: string
  onScrollRef?: (ref: ScrollRef | null) => void
  find?: MarkdownFindControl
}) {
  const scrollRef = signal<ScrollRef | null>(null)
  const textViewRef = signal<TextViewRef | null>(null)
  const localFindOpen = signal(false)
  const localFocusToken = signal(0)
  const query = signal('')
  const caseSensitive = signal(false)
  const matchIdx = signal(-1)

  const findOpen = () => (p.find ? p.find.open() : localFindOpen())
  const focusToken = () => (p.find ? p.find.focusToken() : localFocusToken())
  const closeFind = () => (p.find ? p.find.close() : localFindOpen.set(false))

  const contentKey = computed(() => `${p.filePath}:${contentHash(p.content)}`)
  const parsedDoc = computed(() => TextView.parse(p.content))
  const plainText = computed(() => (findOpen() ? TextView.plainText(parsedDoc()) : ''))
  const searchResult = computed(() =>
    findOpen() && query()
      ? findTextRangesResult(plainText(), query(), { caseSensitive: caseSensitive() })
      : { ranges: [] as TextViewRange[], truncated: false }
  )
  const matches = computed<TextViewRange[]>(() => searchResult().ranges)
  const activeIdx = computed(() => {
    const total = matches().length
    if (total === 0) return -1
    const idx = matchIdx()
    return idx >= 0 && idx < total ? idx : 0
  })

  let lastFilePath = p.filePath
  effect(() => {
    const nextPath = p.filePath
    if (nextPath !== lastFilePath) {
      lastFilePath = nextPath
      scrollRef()?.scrollTo({ x: 0, y: 0, animated: false })
      queueMicrotask(() => {
        if (p.filePath !== nextPath) return
        const total = matches().length
        matchIdx.set(total > 0 ? 0 : -1)
        if (total > 0) reveal(0)
      })
    }
  })

  function reveal(index: number) {
    const ref = textViewRef()
    const range = matches()[index]
    if (!ref || !range) return
    ref.revealRange(range)
  }
  function step(direction: 'next' | 'previous') {
    const total = matches().length
    if (total === 0) return
    const nextIdx = stepSearchIndex(activeIdx(), total, direction)
    matchIdx.set(nextIdx)
    reveal(nextIdx)
  }
  function applyQuery(next: string) {
    query.set(next)
    const total = matches().length
    matchIdx.set(next && total > 0 ? 0 : -1)
    if (next && total > 0) reveal(0)
  }
  function applyCase(next: boolean) {
    caseSensitive.set(next)
    const total = matches().length
    matchIdx.set(total > 0 ? 0 : -1)
    if (total > 0) reveal(0)
  }

  effect(() => {
    if (p.find) {
      const register = p.find.registerNav
      if (!register) return
      const nav = {
        next: () => step('next'),
        previous: () => step('previous')
      }
      register(nav)
      return () => register(null)
    }
    const handle: PreviewFindHandle = {
      open: () => {
        localFindOpen.set(true)
        localFocusToken.update((n) => n + 1)
      },
      close: () => localFindOpen.set(false),
      isOpen: () => localFindOpen(),
      findNext: () => step('next'),
      findPrevious: () => step('previous')
    }
    const unregister = p.ui.desk.registerPreviewFind(handle)
    return () => unregister()
  })

  return (
    <View class="flex-1">
      <If when={findOpen()}>
        <View style={{ borderBottomWidth: 1, borderColor: token('border'), backgroundColor: token('panel') }}>
          <FindBar
            ui={p.ui}
            id={p.find?.testID ?? 'markdown-find'}
            sideLabel={p.find?.sideLabel}
            compact={p.find?.compact}
            query={query()}
            setQuery={applyQuery}
            current={activeIdx()}
            total={matches().length}
            truncated={searchResult().truncated}
            caseSensitive={caseSensitive()}
            setCaseSensitive={applyCase}
            previous={() => step('previous')}
            next={() => step('next')}
            close={closeFind}
            focusToken={focusToken()}
            onFocus={() => p.find?.onFocus?.()}
          />
        </View>
      </If>
      <Scroll
        ref={(node) => {
          scrollRef.set(node)
          p.onScrollRef?.(node)
        }}
        style={{ flex: 1, backgroundColor: token('panel') }}
        contentStyle={{ paddingHorizontal: 24, paddingVertical: 18 }}
      >
        {/* 切换文件或同路径正文更新时重建 TextView，避免 NSH 仅按 ranges 引用相等跳过文档缓存刷新。 */}
        <Each of={[contentKey()]} key={(k) => k}>
          {() => (
            <TextView
              ref={(node) => textViewRef.set(node)}
              testID={p.testID ?? 'markdown-preview'}
              document={parsedDoc()}
              searchMatches={matches()}
              currentSearchMatch={activeIdx() >= 0 ? activeIdx() : null}
              selectable
              links="report"
              renderImage={(img) => (
                <Text style={{ fontSize: 12, color: token('muted-foreground') }}>{img.alt ? `[${img.alt}]` : ''}</Text>
              )}
              styles={{
                root: { fontSize: 13, lineHeight: 22, color: token('foreground') },
                paragraph: { fontSize: 13, lineHeight: 22, color: token('soft') },
                heading: { color: token('foreground'), fontWeight: '600' },
                code: {
                  fontFamily: 'monospace',
                  fontSize: 12,
                  backgroundColor: token('subtle')
                },
                codeBlock: {
                  backgroundColor: token('subtle'),
                  borderColor: token('border')
                },
                codeBlockCode: { fontFamily: 'monospace', fontSize: 12 },
                link: { color: token('brand') },
                blockquote: { borderColor: token('lineStrong') }
              }}
            />
          )}
        </Each>
      </Scroll>
    </View>
  )
}

/**
 * Diff 视图中的 Markdown 渲染模式：
 * - 新增/删除文件直接单栏渲染对应一侧正文；
 * - 修改文件在双栏模式下并排渲染旧/新两侧并支持独立 Ctrl+F，单栏模式下提供“旧/新”切换默认显示新版本。
 */
export function MarkdownDiffPreview(p: {
  ui: UI
  filePath: string
  oldText: string
  newText: string
  layout: 'split' | 'unified'
  diffAction?: 'added' | 'deleted'
}) {
  const activeUnifiedSide = signal<'before' | 'after'>('after')
  const findOpen = signal(false)
  const focusSide = signal<'old' | 'new'>('new')
  const oldFocusToken = signal(0)
  const newFocusToken = signal(0)
  let oldNav: { next: () => void; previous: () => void } | null = null
  let newNav: { next: () => void; previous: () => void } | null = null

  const isSplitModified = computed(() => !p.diffAction && p.layout === 'split')

  let lastDiffPath = p.filePath
  effect(() => {
    const nextPath = p.filePath
    if (nextPath !== lastDiffPath) {
      lastDiffPath = nextPath
      queueMicrotask(() => {
        if (p.filePath === nextPath) activeUnifiedSide.set('after')
      })
    }
  })

  effect(() => {
    if (!isSplitModified()) {
      queueMicrotask(() => {
        if (!isSplitModified() && findOpen()) findOpen.set(false)
      })
      return
    }
    const handle: PreviewFindHandle = {
      open: (target) => {
        findOpen.set(true)
        const side = target ?? focusSide()
        focusSide.set(side)
        if (side === 'old') oldFocusToken.update((n) => n + 1)
        else newFocusToken.update((n) => n + 1)
      },
      close: () => findOpen.set(false),
      isOpen: () => findOpen(),
      findNext: () => (focusSide() === 'old' ? oldNav?.next() : newNav?.next()),
      findPrevious: () => (focusSide() === 'old' ? oldNav?.previous() : newNav?.previous())
    }
    const unregister = p.ui.desk.registerPreviewFind(handle)
    return () => unregister()
  })

  const oldFindControl: MarkdownFindControl = {
    open: () => findOpen(),
    close: () => findOpen.set(false),
    focusToken: () => oldFocusToken(),
    get sideLabel() {
      return p.ui.t('findSideBefore')
    },
    compact: true,
    onFocus: () => focusSide.set('old'),
    testID: 'markdown-find-old',
    registerNav: (nav) => {
      oldNav = nav
    }
  }
  const newFindControl: MarkdownFindControl = {
    open: () => findOpen(),
    close: () => findOpen.set(false),
    focusToken: () => newFocusToken(),
    get sideLabel() {
      return p.ui.t('findSideAfter')
    },
    compact: true,
    onFocus: () => focusSide.set('new'),
    testID: 'markdown-find-new',
    registerNav: (nav) => {
      newNav = nav
    }
  }

  return (
    <View class="flex-1" testID="markdown-diff-preview">
      <If when={p.diffAction === 'added'}>
        <MarkdownPreview ui={p.ui} filePath={`${p.filePath}:new`} content={p.newText} />
      </If>
      <If when={p.diffAction === 'deleted'}>
        <View class="flex-1">
          <View
            class="bg-card px-2.5 flex-row items-center"
            style={{ height: 30, borderBottomWidth: 1, borderColor: token('border') }}
          >
            <Text class="text-muted-foreground text-[11px] font-medium">{p.ui.word('before')}</Text>
          </View>
          <MarkdownPreview ui={p.ui} filePath={`${p.filePath}:old`} content={p.oldText} />
        </View>
      </If>
      <If when={!p.diffAction}>
        <If
          when={p.layout === 'split'}
          else={
            <View class="flex-1">
              <View
                class="bg-card gap-1 px-2.5 flex-row items-center"
                style={{ height: 32, borderBottomWidth: 1, borderColor: token('border') }}
              >
                <Each of={['before', 'after'] as const} key={(side) => side}>
                  {(side) => {
                    const active = computed(() => activeUnifiedSide() === side())
                    return (
                      <Button
                        testID={`markdown-diff-side-${side()}`}
                        accessibilityLabel={p.ui.word(side())}
                        accessibilityState={{ selected: active() }}
                        selected={active()}
                        onPress={() => activeUnifiedSide.set(side())}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 2,
                          borderRadius: 3,
                          borderWidth: 1,
                          borderColor: token(active() ? 'brandBorder' : 'border'),
                          backgroundColor: token(active() ? 'brandSurface' : 'secondary')
                        }}
                        hoverStyle={{ backgroundColor: token(active() ? 'brandSurface' : 'hover') }}
                        focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: active() ? '600' : '500',
                            color: token(active() ? 'brand' : 'soft')
                          }}
                        >
                          {p.ui.word(side())}
                        </Text>
                      </Button>
                    )
                  }}
                </Each>
              </View>
              <MarkdownPreview
                ui={p.ui}
                filePath={`${p.filePath}:${activeUnifiedSide()}`}
                content={activeUnifiedSide() === 'before' ? p.oldText : p.newText}
              />
            </View>
          }
        >
          <View class="flex-1 flex-row">
            <View class="border-border flex-1 border-r" style={{ minWidth: 0 }}>
              <View
                class="bg-card px-2.5 flex-row items-center"
                style={{ height: 30, borderBottomWidth: 1, borderColor: token('border') }}
              >
                <Text class="text-muted-foreground text-[11px] font-medium">{p.ui.word('before')}</Text>
              </View>
              <MarkdownPreview
                ui={p.ui}
                filePath={`${p.filePath}:old`}
                content={p.oldText}
                testID="markdown-preview-old"
                find={oldFindControl}
              />
            </View>
            <View class="flex-1" style={{ minWidth: 0 }}>
              <View
                class="bg-card px-2.5 flex-row items-center"
                style={{ height: 30, borderBottomWidth: 1, borderColor: token('border') }}
              >
                <Text class="text-muted-foreground text-[11px] font-medium">{p.ui.word('after')}</Text>
              </View>
              <MarkdownPreview
                ui={p.ui}
                filePath={`${p.filePath}:new`}
                content={p.newText}
                testID="markdown-preview-new"
                find={newFindControl}
              />
            </View>
          </View>
        </If>
      </If>
    </View>
  )
}
