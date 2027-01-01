import {
  List,
  Scroll,
  Text,
  View,
  computed,
  signal,
  token,
  effect,
  cleanup,
  type ListRef,
  type ScrollRef,
  type ViewRef
} from 'nsh'
import { TextView, type TextViewRange, type TextViewRef } from 'nsh/base'

import { failure, type MenuAnchor, type PreviewFindHandle } from '../app/desk'
import { Split, Reveal } from '../app/Workspace'
import {
  collectDirectoriesWithChanges,
  createDirectoryProjection,
  indexTrackedPaths,
  indexWorkspaceChanges,
  isMarkdownFilePath,
  matchingWorkspacePaths,
  resolveWorkspaceTrackingState,
  type WorkspaceFileNode,
  type WorkspaceTrackedIndex
} from '../features/workspace-files/workspaceFilesModel'
import {
  SupersededTaskError,
  binaryPreviewKind,
  findTextRangesResult,
  formatBytes,
  stepSearchIndex
} from '../shared/portable'
import type { ChangeFile, NativeReaderFile, WorkspaceDirectoryEntry } from '../types'
import { FindBar } from '../ui/FindBar'
import { Icon, Tool, Filter, Badge, LockBadge, type Glyph, type Tone } from '../ui/Surface'
import { Action, Hint, Note, type UI } from '../ui/ui'
import { CodeView } from './CodeView'
import { AssetComparison, assetPairEquals, loadAssetPair, useRead, type AssetPairSnapshot } from './Preview'

/** 按文件后缀区分 5 类图标，与 Tauri WorkspaceFilesPanel 保持一致。 */
function fileIconForPath(path: string): Glyph {
  const lower = path.toLowerCase()
  if (/\.(png|jpe?g|gif|webp|bmp|ico|svg|tga|tiff?|dds|exr|ktx2)$/.test(lower)) return 'image'
  if (/\.(json|jsonc|ya?ml|toml|xml|ini|cfg|conf|env|loreignore|view)$/.test(lower)) return 'settings'
  if (
    /\.(ts|tsx|js|jsx|mjs|cjs|rs|c|cc|cpp|h|hpp|cs|py|go|java|kt|swift|lua|sh|ps1|css|scss|html|hlsl|glsl|usf|ush)$/.test(
      lower
    )
  )
    return 'file-code'
  if (/\.(zip|pak|7z|tar|gz)$/.test(lower)) return 'archive'
  return 'file'
}

type Row = WorkspaceFileNode & { depth: number }

function sameDirectoryMap(
  prev: Map<string, WorkspaceDirectoryEntry[]>,
  next: Map<string, WorkspaceDirectoryEntry[]>
): boolean {
  if (prev.size !== next.size) return false
  for (const [key, entries] of next) {
    const old = prev.get(key)
    if (!old || old.length !== entries.length) return false
    for (let i = 0; i < entries.length; i += 1) {
      const a = old[i]
      const b = entries[i]
      if (a.path !== b.path || a.name !== b.name || a.kind !== b.kind || a.size !== b.size) return false
    }
  }
  return true
}

/** 可搜索的 Markdown 渲染预览，复用 NSH `TextView.parse` / `plainText` / `searchMatches` / `revealRange`。 */
function MarkdownPreview(p: {
  ui: UI
  filePath: string
  content: string
  onScrollRef: (ref: ScrollRef | null) => void
}) {
  const textViewRef = signal<TextViewRef | null>(null)
  const findOpen = signal(false)
  const query = signal('')
  const caseSensitive = signal(false)
  const matchIdx = signal(-1)
  const focusToken = signal(0)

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
      queueMicrotask(() => {
        if (p.filePath === nextPath) matchIdx.set(0)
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
    const handle: PreviewFindHandle = {
      open: () => {
        findOpen.set(true)
        focusToken.update((n) => n + 1)
      },
      close: () => findOpen.set(false),
      isOpen: () => findOpen(),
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
            id="markdown-find"
            query={query()}
            setQuery={applyQuery}
            current={activeIdx()}
            total={matches().length}
            truncated={searchResult().truncated}
            caseSensitive={caseSensitive()}
            setCaseSensitive={applyCase}
            previous={() => step('previous')}
            next={() => step('next')}
            close={() => findOpen.set(false)}
            focusToken={focusToken()}
          />
        </View>
      </If>
      <Scroll
        ref={(node) => p.onScrollRef(node)}
        style={{ flex: 1, backgroundColor: token('panel') }}
        contentStyle={{ paddingHorizontal: 24, paddingVertical: 18 }}
      >
        {/* 切换 Markdown 文件时重建 TextView，避免 NSH 仅按 ranges 引用相等跳过文档缓存刷新。 */}
        <Each of={[p.filePath]} key={(path) => path}>
          {() => (
            <TextView
              ref={(node) => textViewRef.set(node)}
              testID="markdown-preview"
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

/** 原生文件树只在展开时读取一层。磁盘已删除的路径来自当前 Status，同名的真实目录优先。
 * 展开、筛选、选择分别保存；折叠目录不会关闭右侧预览，刷新时旧请求不能写进新快照。
 */
export function BrowserView(p: { ui: UI }) {
  const { ui } = p
  const { desk, t, word, gateway, command } = ui
  const filter = signal(''),
    debouncedFilter = signal(''),
    selectedPath = signal(''),
    focused = signal('')
  let filterTimer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => {
    if (filterTimer !== undefined) clearTimeout(filterTimer)
  })
  const expanded = signal(new Set<string>())
  const directories = signal(new Map<string, WorkspaceDirectoryEntry[]>())
  // 基于已加载目录的未筛选条目总数决定是否防抖，避免窄筛选结果下关闭防抖导致输入抖动。
  const totalLoadedEntries = computed(() => {
    let total = 0
    for (const entries of directories().values()) total += entries.length
    return total
  })
  function setFilter(value: string) {
    filter.set(value)
    if (filterTimer !== undefined) {
      clearTimeout(filterTimer)
      filterTimer = undefined
    }
    if (totalLoadedEntries() <= 300 || !value.trim()) {
      debouncedFilter.set(value)
      return
    }
    filterTimer = setTimeout(() => {
      filterTimer = undefined
      debouncedFilter.set(value)
    }, 90)
  }
  const errors = signal(new Set<string>())
  const loading = signal(new Set<string>())
  const list = signal<ListRef | null>(null)
  const changes = computed(() => desk.status()?.changes ?? [])
  const index = computed(() => indexWorkspaceChanges(changes()))
  const marked = computed(() => collectDirectoriesWithChanges(changes()))
  const project = computed(() => createDirectoryProjection(index()))
  const headRevision = computed(() => desk.status()?.head ?? ui.state().workspace?.head ?? '')
  // 按 (root, head) 读取当前 HEAD 的不可变文件树，用于区分“与 Lore 一致”和“纯本地/已忽略”文件。
  const trackedQuery = useRead(
    () => {
      const root = desk.root()
      return root ? JSON.stringify([root, headRevision()]) : null
    },
    async (): Promise<WorkspaceTrackedIndex> => {
      const head = headRevision()
      if (!head) return indexTrackedPaths([])
      const res = await gateway.call('lore_revision_files', { repositoryPath: desk.root(), revision: head })
      const files = Array.isArray(res.value) ? (res.value as NativeReaderFile[]) : []
      return indexTrackedPaths(files.map((item) => item.path))
    }
  )
  const trackedIndex = computed(() => trackedQuery.value() ?? null)
  const changeStatusLabel = (change: ChangeFile) =>
    t(
      change.status === 'added'
        ? 'nativeAdded'
        : change.status === 'deleted'
          ? 'nativeDeleted'
          : change.status === 'renamed'
            ? 'nativeMoved'
            : 'nativeModified'
    )
  const changeTone = (change?: ChangeFile): Tone => {
    if (!change) return 'foreground'
    if (change.status === 'added') return 'plusInk'
    if (change.status === 'deleted') return 'destructive'
    if (change.status === 'renamed') return 'brand'
    return 'alert'
  }
  const changeSurface = (change: ChangeFile): Tone => {
    if (change.status === 'added') return 'green'
    if (change.status === 'deleted') return 'red'
    if (change.status === 'renamed') return 'brandSurface'
    return 'orange'
  }
  const rowTracking = (node: WorkspaceFileNode) => resolveWorkspaceTrackingState(node, trackedIndex(), marked())
  const rowTooltip = (node: WorkspaceFileNode) => {
    const state = rowTracking(node)
    if (node.change) return `${node.entry.path}\n${changeStatusLabel(node.change)}`
    if (state === 'changed') return `${node.entry.path}\n${t('workspaceStateChangedHint')}`
    if (state === 'local') return `${node.entry.path}\n${t('workspaceStateLocalHint')}`
    if (state === 'tracked') return `${node.entry.path}\n${t('workspaceStateTrackedHint')}`
    return node.entry.path
  }
  const selected = computed(() => {
    const path = selectedPath()
    if (!path) return null
    const pos = path.lastIndexOf('/')
    const parent = pos < 0 ? '' : path.slice(0, pos)
    return project()(parent, directories().get(parent)).find((item) => item.entry.path === path) ?? null
  })
  let generation = 0
  cleanup(() => {
    ++generation
  })
  async function read(path: string, version = generation, publish = true): Promise<WorkspaceDirectoryEntry[] | null> {
    if (version !== generation || loading().has(path)) return null
    loading.set(new Set(loading()).add(path))
    try {
      const entries = await gateway.directory(desk.root(), path)
      if (generation !== version) return null
      // 刷新时由调用方暂存所有层级，最后一次性替换快照。这样展开目录不会
      // 在根目录、第一层和第二层返回之间连续重排可见列表。
      if (publish) directories.set(new Map(directories()).set(path, entries))
      const next = new Set(errors())
      next.delete(path)
      errors.set(next)
      return entries
    } catch {
      if (generation === version) errors.set(new Set(errors()).add(path))
      return null
    } finally {
      if (generation === version) {
        const next = new Set(loading())
        next.delete(path)
        loading.set(next)
      }
    }
  }
  effect(() => {
    desk.epoch()
    const version = ++generation
    const root = desk.root()
    if (!root) return
    void Promise.resolve().then(async () => {
      if (version !== generation) return
      // 按深度分层并发加载，已不存在的目录和收起子树不产生磁盘请求，且不逐目录抖动 loading/errors 信号。
      const openByDepth = new Map<number, string[]>()
      for (const p of expanded()) {
        const depth = p.split('/').length
        const bucket = openByDepth.get(depth) ?? []
        bucket.push(p)
        openByDepth.set(depth, bucket)
      }
      const depths = [...openByDepth.keys()].sort((a, b) => a - b)
      const old = directories()
      const nextErrors = new Set<string>()
      const readBatch = async (path: string): Promise<WorkspaceDirectoryEntry[] | null> => {
        try {
          return await gateway.directory(root, path)
        } catch {
          nextErrors.add(path)
          return null
        }
      }
      // 仅首次空目录加载时进入 loading 态；后台刷新期间保留现有目录视图与刷新按钮状态，避免按钮闪烁。
      if (old.size === 0) loading.set(new Set(['']))
      const rootEntries = await readBatch('')
      if (version !== generation) return
      if (!rootEntries || nextErrors.has('')) {
        errors.set(nextErrors)
        loading.set(new Set())
        return
      }
      const kept = new Map<string, WorkspaceDirectoryEntry[]>([['', rootEntries]])
      const collectDirPaths = (entries: WorkspaceDirectoryEntry[]) => {
        const set = new Set<string>()
        for (const child of entries) if (child.kind === 'directory') set.add(child.path)
        return set
      }
      const keptDirSets = new Map<string, Set<string>>([['', collectDirPaths(rootEntries)]])
      for (const depth of depths) {
        if (version !== generation) return
        const validPaths = (openByDepth.get(depth) ?? []).filter((path) => {
          const slash = path.lastIndexOf('/')
          const parent = slash >= 0 ? path.slice(0, slash) : ''
          return keptDirSets.get(parent)?.has(path) ?? false
        })
        if (!validPaths.length) continue
        const results = await Promise.all(validPaths.map(async (path) => [path, await readBatch(path)] as const))
        if (version !== generation) return
        for (const [path, entries] of results) {
          if (entries && !nextErrors.has(path)) {
            kept.set(path, entries)
            keptDirSets.set(path, collectDirPaths(entries))
          }
        }
      }
      // 刷新时仍被选中的文件即使位于折叠目录，也要重新获取其父目录的数据。
      const current = selectedPath()
      const parent = current.includes('/') ? current.slice(0, current.lastIndexOf('/')) : ''
      if (current && old.has(parent) && !kept.has(parent)) {
        const entries = await readBatch(parent)
        if (version !== generation) return
        if (entries && !nextErrors.has(parent)) kept.set(parent, entries)
      }
      if (version === generation) {
        // 展开请求可能发生在刷新期间，保留这次刷新开始后用户打开的新目录。
        for (const [path, entries] of directories()) if (!old.has(path) && !kept.has(path)) kept.set(path, entries)
        errors.set(nextErrors)
        loading.set(new Set())
        if (!sameDirectoryMap(directories(), kept)) directories.set(kept)
      }
    })
  })
  const matchedPaths = computed(() => {
    const term = debouncedFilter().trim()
    if (!term) return null
    return matchingWorkspacePaths(term, directories(), index())
  })
  const rows = computed(() => {
    const out: Row[] = []
    const seen = new Set<string>()
    const loaded = directories()
    const matched = matchedPaths()
    const open = expanded()
    function append(parent: string, depth: number) {
      if (seen.has(parent)) return
      seen.add(parent)
      for (const node of project()(parent, loaded.get(parent))) {
        const path = node.entry.path
        if (matched && !matched.has(path)) continue
        out.push({ ...node, depth })
        if (node.entry.kind === 'directory' && (open.has(path) || matched)) append(path, depth + 1)
      }
    }
    append('', 0)
    return out
  })
  function expand(row: Row, force?: boolean) {
    const path = row.entry.path
    const next = new Set(expanded())
    const show = force ?? !next.has(path)
    if (show) {
      next.add(path)
      if (!row.deletedOnly && (!directories().has(path) || errors().has(path))) void read(path)
    } else next.delete(path)
    expanded.set(next)
  }
  function showChange(file: WorkspaceFileNode) {
    if (file.change) {
      desk.fileFocus.set(file.change.id)
      desk.activate('changes')
    }
  }
  function openFile(file: WorkspaceFileNode) {
    if (file.deletedOnly) {
      showChange(file)
      return
    }
    void desk.execute('lore_open_workspace_file', { repositoryPath: desk.root(), relativePath: file.entry.path })
  }
  function select(row: Row, double = false) {
    focused.set(row.entry.path)
    if (row.entry.kind === 'directory') {
      expand(row)
      return
    }
    selectedPath.set(row.entry.path)
    if (double) openFile(row)
  }
  function menu(file: WorkspaceFileNode, point?: MenuAnchor, align?: 'start' | 'end') {
    if (file.entry.kind === 'directory') {
      desk.context(
        { path: file.entry.path, directory: true, deletedOnly: file.deletedOnly, source: 'workspace-files' },
        point,
        align
      )
      return
    }
    selectedPath.set(file.entry.path)
    desk.context(
      {
        path: file.entry.path,
        deletedOnly: file.deletedOnly,
        source: 'workspace-files',
        files: file.change ? [file.change] : undefined
      },
      point,
      align
    )
  }
  const fileMenuAnchor = signal<ViewRef | null>(null)
  const markdownRendered = signal(true)
  const markdownScrollRef = signal<ScrollRef | null>(null)
  function keypress(key: string) {
    const items = rows()
    const i = items.findIndex((item) => item.entry.path === focused())
    const next =
      key === 'Home'
        ? 0
        : key === 'End'
          ? items.length - 1
          : key === 'ArrowDown'
            ? i + 1
            : key === 'ArrowUp'
              ? i - 1
              : -1
    if (items[next]) {
      focused.set(items[next].entry.path)
      if (items[next].entry.kind === 'file') selectedPath.set(items[next].entry.path)
      list()?.scrollToIndex({ index: next, viewPosition: 0.48, animated: false })
    } else if (items[i]) {
      if (key === 'Enter') select(items[i], true)
      if (items[i].entry.kind === 'directory' && (key === 'ArrowLeft' || key === 'ArrowRight'))
        expand(items[i], key === 'ArrowRight')
    }
  }
  const path = () => selected()?.entry.path ?? ''
  // 工作区文件浏览器独立预览不受 Diff 的 binaryDiff 开关影响。
  type BrowserPreviewPayload =
    | { kind: 'deleted'; file: WorkspaceFileNode }
    | { kind: 'asset'; file: WorkspaceFileNode; asset: AssetPairSnapshot }
    | { kind: 'text'; file: WorkspaceFileNode; content: string }
    | { kind: 'error'; file: WorkspaceFileNode; code: string }

  const previewQuery = useRead<string, BrowserPreviewPayload>(
    () => {
      const node = selected()
      if (!node || !desk.root()) return null
      const p = node.entry.path
      const isAsset = !!binaryPreviewKind(p)
      return JSON.stringify([
        desk.root(),
        p,
        node.deletedOnly,
        node.entry.size,
        node.change?.status ?? '',
        node.change?.staged ?? false,
        isAsset,
        desk.options().binaryLimit,
        desk.epoch()
      ])
    },
    async (_, active) => {
      const node = selected()!
      const p = node.entry.path
      if (node.deletedOnly) return { kind: 'deleted', file: node }
      if (binaryPreviewKind(p)) {
        const asset = await loadAssetPair(ui, undefined, { path: p }, true, active)
        return { kind: 'asset', file: node, asset }
      }
      try {
        const content = await gateway.content(desk.root(), p)
        return { kind: 'text', file: node, content }
      } catch (err) {
        if (err instanceof SupersededTaskError) throw err
        return { kind: 'error', file: node, code: failure(err) }
      }
    },
    {
      keepPreviousKey: () => desk.root(),
      equals: (prev, next) => {
        if (prev === next) return true
        if (
          prev.kind !== next.kind ||
          prev.file.entry.path !== next.file.entry.path ||
          prev.file.entry.size !== next.file.entry.size ||
          prev.file.deletedOnly !== next.file.deletedOnly ||
          prev.file.change?.status !== next.file.change?.status ||
          prev.file.change?.staged !== next.file.change?.staged
        ) {
          return false
        }
        if (prev.kind === 'deleted' && next.kind === 'deleted') return true
        if (prev.kind === 'text' && next.kind === 'text') return prev.content === next.content
        if (prev.kind === 'error' && next.kind === 'error') return prev.code === next.code
        if (prev.kind === 'asset' && next.kind === 'asset') return assetPairEquals(prev.asset, next.asset)
        return false
      }
    }
  )
  const shownPreview = computed(() => previewQuery.value() ?? null)
  // 仅当实际呈现的 Markdown 预览切换到新文档时复位滚动条，避免异步加载新文件期间提前滚动旧文档。
  let lastMarkdownPath = ''
  effect(() => {
    const shown = shownPreview()
    const rendered = markdownRendered()
    const scroll = markdownScrollRef()
    const currentPath =
      shown?.kind === 'text' && rendered && isMarkdownFilePath(shown.file.entry.path) ? shown.file.entry.path : ''
    if (!scroll || !currentPath) {
      if (!currentPath) lastMarkdownPath = ''
      return
    }
    if (lastMarkdownPath && lastMarkdownPath !== currentPath) {
      scroll.scrollTo({ x: 0, y: 0, animated: false })
    }
    lastMarkdownPath = currentPath
  })
  return (
    <Split
      ui={ui}
      left={() => (
        <View class="flex-1">
          <View
            class="gap-2 flex-row items-center"
            style={{
              paddingHorizontal: 10,
              height: 40,
              backgroundColor: token('subtle'),
              borderBottomWidth: 1,
              borderColor: token('border')
            }}
          >
            <Filter
              id="browse-filter"
              ui={ui}
              label={t('filterLoadedWorkspaceFiles')}
              value={filter()}
              change={setFilter}
            />
            <Tool
              id="refresh-directory"
              icon="refresh-cw"
              label={t('refresh')}
              disabled={!!desk.busy() || loading().size > 0}
              outline
              onPress={() => void desk.refresh()}
            />
            <Tool
              id="collapse-directory"
              icon="chevrons-up"
              label={t('collapseAllFolders')}
              disabled={expanded().size === 0}
              outline
              onPress={() => expanded.set(new Set())}
            />
          </View>
          <If when={errors().size > 0}>
            <Note text={word('unavailable')} />
          </If>
          <If when={!rows().length && !loading().size}>
            <Note text={t(filter() ? 'noLoadedFilesMatch' : 'emptyDirectory')} />
          </If>
          <List
            testID="directory-rows"
            ref={(ref) => list.set(ref)}
            style={{ flex: 1, paddingTop: 4 }}
            each={rows()}
            estimatedItemSize={26}
            keyExtractor={(item) => item.entry.path}
            captureKeys={['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Enter']}
            focusable
            onKeyDown={(e) => keypress(e.key)}
          >
            {(row) => {
              const rowPath = () => row().entry.path
              const isSelected = computed(() => path() === rowPath())
              const isFocused = computed(() => focused() === rowPath())
              const isExpanded = computed(() => row().entry.kind === 'directory' && expanded().has(rowPath()))
              const state = () => rowTracking(row())
              const isLocal = () => state() === 'local'
              const nameTone = (): Tone => {
                if (row().deletedOnly) return 'destructive'
                if (row().change) return changeTone(row().change)
                if (isLocal()) return 'faint'
                return 'foreground'
              }
              return (
                <View
                  testID={'entry-' + rowPath()}
                  role="button"
                  focusable
                  accessibilityLabel={row().entry.name}
                  tooltip={<Hint text={rowTooltip(row())} />}
                  accessibilityState={
                    row().entry.kind === 'directory' ? { expanded: isExpanded() } : { selected: isSelected() }
                  }
                  class="gap-2 flex-row items-center"
                  style={{
                    height: 26,
                    paddingLeft: 10 + row().depth * 16,
                    paddingRight: 11,
                    opacity: isLocal() && !isSelected() ? 0.78 : 1,
                    backgroundColor: token(isSelected() ? 'chosen' : isFocused() ? 'hover' : 'background')
                  }}
                  onPress={(e) => select(row(), e.clickCount === 2)}
                  onContextMenu={(e) => menu(row(), e.pagePosition)}
                  hoverStyle={{ backgroundColor: token('hover') }}
                  focusVisibleStyle={{ backgroundColor: token('chosen') }}
                >
                  <If
                    when={row().entry.kind === 'directory'}
                    else={
                      <View style={{ paddingLeft: 18 }}>
                        <Icon
                          name={fileIconForPath(rowPath())}
                          tone={isLocal() ? 'faint' : 'muted-foreground'}
                          size={13}
                        />
                      </View>
                    }
                  >
                    <Icon
                      name={isExpanded() ? 'chevron-down' : 'chevron-right'}
                      tone={isLocal() ? 'faint' : 'muted-foreground'}
                      size={11}
                    />
                    <Icon
                      name={isExpanded() ? 'folder-open' : 'folder'}
                      tone={isLocal() ? 'faint' : 'muted-foreground'}
                    />
                  </If>
                  <Text
                    style={{
                      flex: 1,
                      fontSize: 13,
                      fontWeight: isSelected() ? '600' : '400',
                      numberOfLines: 1,
                      color: token(nameTone())
                    }}
                  >
                    {row().entry.name}
                  </Text>
                  <If when={loading().has(row().entry.path)}>
                    <Text class="text-xs text-muted-foreground">{word('loading')}</Text>
                  </If>
                  <If when={row().entry.kind === 'file' ? desk.locks().get(row().entry.path) : undefined}>
                    {(lock) => <LockBadge id={'browse-lock-' + row().entry.path} ui={ui} lock={lock()} compact />}
                  </If>
                  <If when={marked().has(row().entry.path)}>
                    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: token('alert') }} />
                  </If>
                  <If when={row().change}>{(change) => <Badge action={change().status} />}</If>
                  <If when={isLocal()}>
                    <Text
                      style={{
                        fontSize: 9,
                        paddingHorizontal: 4,
                        paddingVertical: 1,
                        borderRadius: 3,
                        backgroundColor: token('badge'),
                        color: token('badgeInk')
                      }}
                    >
                      {t('workspaceStateLocal')}
                    </Text>
                  </If>
                  <If when={row().entry.kind === 'file' && !row().deletedOnly}>
                    <Text style={{ fontSize: 10, color: token(isLocal() ? 'faint' : 'muted-foreground') }}>
                      {formatBytes(row().entry.size)}
                    </Text>
                  </If>
                </View>
              )
            }}
          </List>
        </View>
      )}
      right={() => (
        <View class="flex-1" style={{ backgroundColor: token('panel') }}>
          <If
            when={shownPreview()}
            else={
              <View class="flex-1">
                <View class="px-2 flex-row items-center justify-end" style={{ height: 34 }}>
                  <Reveal ui={ui} />
                </View>
                <View class="gap-2 p-6 flex-1 items-center justify-center">
                  <Icon name="folder-tree" size={28} tone="faint" />
                  <Text class="text-foreground text-sm font-semibold">{t('selectFileToPreview')}</Text>
                  <Text class="text-muted-foreground text-xs">{t('selectFileFromTreeHint')}</Text>
                </View>
              </View>
            }
          >
            {(current) => {
              const file = () => current().file
              const filePath = () => file().entry.path
              return (
                <View class="flex-1">
                  <View
                    class="gap-1 px-3 flex-row items-center"
                    style={{ height: 48, borderBottomWidth: 1, borderColor: token('border') }}
                  >
                    <View class="flex-1">
                      <View class="gap-1.5 flex-row items-center">
                        <Text
                          style={{
                            fontSize: 13,
                            color: token('foreground'),
                            fontWeight: '600',
                            numberOfLines: 1,
                            userSelect: 'text'
                          }}
                        >
                          {file().entry.name}
                        </Text>
                        <If when={file().change}>
                          {(change) => (
                            <Text
                              testID="preview-tracking-badge"
                              style={{
                                fontSize: 10,
                                fontWeight: '600',
                                paddingHorizontal: 5,
                                paddingVertical: 1,
                                borderRadius: 3,
                                backgroundColor: token(changeSurface(change())),
                                color: token(changeTone(change()))
                              }}
                            >
                              {changeStatusLabel(change())}
                            </Text>
                          )}
                        </If>
                        <If when={!file().change && rowTracking(file()) !== 'unknown'}>
                          <Text
                            testID="preview-tracking-badge"
                            style={{
                              fontSize: 10,
                              paddingHorizontal: 5,
                              paddingVertical: 1,
                              borderRadius: 3,
                              backgroundColor: token(rowTracking(file()) === 'tracked' ? 'secondary' : 'badge'),
                              color: token(rowTracking(file()) === 'tracked' ? 'soft' : 'badgeInk')
                            }}
                          >
                            {t(rowTracking(file()) === 'tracked' ? 'workspaceStateTracked' : 'workspaceStateLocal')}
                          </Text>
                        </If>
                        <If when={desk.locks().get(filePath())}>
                          {(lock) => <LockBadge id="preview-lock-badge" ui={ui} lock={lock()} compact />}
                        </If>
                      </View>
                      <Text
                        style={{
                          fontSize: 10,
                          color: token('muted-foreground'),
                          numberOfLines: 1,
                          textOverflow: 'ellipsis-start',
                          userSelect: 'text'
                        }}
                      >
                        {file().deletedOnly ? filePath() : `${filePath()} · ${formatBytes(file().entry.size)}`}
                      </Text>
                    </View>
                    <View class="gap-1 flex-row items-center">
                      <If when={desk.activePreviewFind()}>
                        {(finder) => (
                          <Tool
                            id="preview-find"
                            icon="search"
                            size={13}
                            width={24}
                            height={24}
                            outline
                            selected={finder().isOpen()}
                            label={t('findInPreview')}
                            onPress={() => finder().open()}
                          />
                        )}
                      </If>
                      <If when={isMarkdownFilePath(filePath()) && current().kind === 'text'}>
                        <Action
                          id="toggle-markdown-mode"
                          compact
                          glyph={markdownRendered() ? 'code' : 'eye'}
                          label={t(markdownRendered() ? 'markdownSourceMode' : 'markdownPreviewMode')}
                          hint={t(markdownRendered() ? 'switchToMarkdownSource' : 'switchToMarkdownPreview')}
                          active={markdownRendered()}
                          onPress={() => markdownRendered.set(!markdownRendered())}
                        />
                      </If>
                      <If when={file().change}>
                        <Action
                          id="show-change"
                          compact
                          glyph="file-diff"
                          label={t('viewInChanges')}
                          onPress={() => showChange(file())}
                        />
                      </If>
                      <Action
                        id="open-file"
                        compact
                        glyph="external-link"
                        label={t('open')}
                        hint={t('openWithDefaultApp')}
                        disabled={file().deletedOnly}
                        onPress={() => openFile(file())}
                      />
                      <Tool
                        id="show-folder"
                        label={command('lore_reveal_workspace_file')}
                        icon="folder-open"
                        disabled={file().deletedOnly}
                        onPress={() =>
                          void desk.execute('lore_reveal_workspace_file', {
                            repositoryPath: desk.root(),
                            relativePath: filePath()
                          })
                        }
                      />
                      <Tool
                        id="file-history"
                        label={t('fileHistory')}
                        icon="history"
                        onPress={() => desk.popup.set({ kind: 'log', path: filePath() })}
                      />
                      <Tool
                        id="file-menu"
                        label={word('actions')}
                        icon="ellipsis"
                        bind={(r) => fileMenuAnchor.set(r)}
                        onPress={() => menu(file(), fileMenuAnchor() ?? undefined, 'end')}
                      />
                    </View>
                    <Reveal ui={ui} />
                  </View>
                  <If when={current().kind === 'deleted'}>
                    <View class="gap-2 p-6 flex-1 items-center justify-center">
                      <Icon name="triangle-alert" size={24} tone="alert" />
                      <Text class="text-foreground text-sm font-semibold">{file().entry.name}</Text>
                      <Text class="text-muted-foreground text-xs">{word('removed')}</Text>
                    </View>
                  </If>
                  <If when={current().kind === 'asset'}>
                    <AssetComparison
                      ui={ui}
                      preloaded={(current() as Extract<BrowserPreviewPayload, { kind: 'asset' }>).asset}
                      standalone
                    />
                  </If>
                  <If when={current().kind === 'error'}>
                    {(() => {
                      const code = () => (current() as Extract<BrowserPreviewPayload, { kind: 'error' }>).code
                      return (
                        <If
                          when={code() === 'workspace_text_too_large'}
                          else={
                            <If
                              when={code() === 'workspace_text_decode_failed'}
                              else={
                                <View class="gap-2 p-6 flex-1 items-center justify-center">
                                  <Icon name="triangle-alert" size={24} tone="alert" />
                                  <Text class="text-foreground text-sm font-semibold">
                                    {t('unableToLoadFilePreview')}
                                  </Text>
                                  <Text class="text-muted-foreground text-xs">{word('unavailable')}</Text>
                                </View>
                              }
                            >
                              <View class="gap-2 p-6 flex-1 items-center justify-center">
                                <Icon name="file" size={24} tone="muted-foreground" />
                                <Text class="text-foreground text-sm font-semibold">
                                  {t('workspacePreviewUnsupported')}
                                </Text>
                                <Text class="text-muted-foreground text-xs">{formatBytes(file().entry.size)}</Text>
                              </View>
                            </If>
                          }
                        >
                          <View class="gap-2 p-6 flex-1 items-center justify-center">
                            <Icon name="triangle-alert" size={24} tone="alert" />
                            <Text class="text-foreground text-sm font-semibold">{t('workspacePreviewTextLimit')}</Text>
                            <Text class="text-muted-foreground text-xs">{formatBytes(file().entry.size)}</Text>
                          </View>
                        </If>
                      )
                    })()}
                  </If>
                  <If when={current().kind === 'text'}>
                    <View class="flex-1">
                      <If
                        when={isMarkdownFilePath(filePath()) && markdownRendered()}
                        else={
                          <CodeView
                            ui={ui}
                            content={(current() as Extract<BrowserPreviewPayload, { kind: 'text' }>).content}
                            filePath={filePath()}
                          />
                        }
                      >
                        <MarkdownPreview
                          ui={ui}
                          filePath={filePath()}
                          content={(current() as Extract<BrowserPreviewPayload, { kind: 'text' }>).content}
                          onScrollRef={(node) => markdownScrollRef.set(node)}
                        />
                      </If>
                    </View>
                  </If>
                </View>
              )
            }}
          </If>
        </View>
      )}
    />
  )
}
