import { List, cleanup, effect, type ListRef, type ViewRef, View, Scroll, Text, computed, signal, token } from 'nsh'
import { Clipboard } from 'nsh'
import { ResizablePanel, ResizablePanelGroup, TextView } from 'nsh/base'

import type { MenuAnchor } from '../app/desk'
import { Reveal } from '../app/Workspace'
import { canReadPatch, makeReaderPatchKey } from '../features/native-reader'
import { nativeTimestamp, pathName } from '../features/native-reader/layout'
import { isMarkdownFilePath } from '../features/workspace-files/workspaceFilesModel'
import { Choice } from '../settings/Shared'
import {
  SupersededTaskError,
  formatBytes,
  buildSidebarPathTree,
  selectChangeContext,
  selectChangeFile,
  type SidebarPathTreeNode,
  countUnifiedDiffPatchLines,
  parseCommitIdentity,
  shouldDisplayRevisionAuthorEmail
} from '../shared/portable'
import type { LoreRevisionHistoryEntry, NativeReaderChange, NativeReaderFile, NativeReaderPreferences } from '../types'
import { Author } from '../ui/Author'
import { DiffControls } from '../ui/controls'
import { Badge, Count, Icon, Filter, Tool } from '../ui/Surface'
import { Action, Hint, Note, reason, type UI, type Label } from '../ui/ui'
import {
  AssetComparison,
  DiffHunkNavigator,
  TextPatch,
  assetPairEquals,
  formatExpandFullFileError,
  loadAssetPair,
  textSignature,
  useRead,
  type AssetPairSnapshot,
  type FullFileDiffSource,
  type TextPatchNavigationHandle
} from './Preview'

const tabs = {
  changes: 'changes',
  files: 'fileTree'
} as const satisfies Record<NativeReaderPreferences['inspector'], Label>

/** 变更与完整文件树共用同一个虚拟列表。多选和主要路径在目录折叠、视图切换时保持独立。
 * 只有可见项参与 Shift 范围选择。进入完整文件树前记录定位目标，不在中间的空列表上做回退。
 */
function FileList(p: {
  ui: UI
  revision: LoreRevisionHistoryEntry
  compareParentIndex: number
  items: NativeReaderFile[]
  changes?: boolean
}) {
  const { desk, state, t, controller } = p.ui
  const tree = computed(() => !p.changes || state().prefs.tree)
  const revId = computed(() => p.revision.revision)
  const compareParentIndex = computed(() => p.compareParentIndex)
  const selectedChangePath = computed(() =>
    state().changesRevision?.revision === p.revision.revision &&
    state().changesCompareParentIndex === p.compareParentIndex
      ? state().selection?.path
      : undefined
  )
  const revisionChanges = computed(() => {
    const s = state()
    return s.changesRevision?.revision === revId() ? s.changes : null
  })
  const changesByPath = computed(() => {
    const list = revisionChanges()
    if (!list) return new Map<string, NativeReaderChange>()
    return new Map(list.map((c) => [c.path, c]))
  })
  const collapsed = signal(new Set<string>())
  const filterState = signal<{ rev: string; gen: number; raw: string; applied: string }>({
    rev: '',
    gen: 0,
    raw: '',
    applied: ''
  })
  let lastRevId = ''
  let revGen = 0
  let filterTimer: ReturnType<typeof setTimeout> | undefined
  effect(() => {
    const currentRev = revId()
    if (lastRevId && lastRevId !== currentRev) {
      // 每次切换修订递增代次并清空待执行防抖，防止 A -> B -> A 复活旧修订的残留筛选文案。
      revGen += 1
      if (filterTimer !== undefined) {
        clearTimeout(filterTimer)
        filterTimer = undefined
      }
      const nextGen = revGen
      queueMicrotask(() => {
        if (revGen === nextGen && filterState().gen !== nextGen) {
          filterState.set({ rev: currentRev, gen: nextGen, raw: '', applied: '' })
        }
      })
    }
    lastRevId = currentRev
  })
  cleanup(() => {
    if (filterTimer !== undefined) clearTimeout(filterTimer)
  })
  const filter = computed(() => {
    const current = filterState()
    return current.rev === revId() && current.gen === revGen ? current.raw : ''
  })
  const appliedFilter = computed(() => {
    const current = filterState()
    return current.rev === revId() && current.gen === revGen ? current.applied : ''
  })
  function setFilter(value: string) {
    const rev = revId()
    const gen = revGen
    if (filterTimer !== undefined) {
      clearTimeout(filterTimer)
      filterTimer = undefined
    }
    if (p.items.length <= 300 || !value.trim()) {
      filterState.set({ rev, gen, raw: value, applied: value })
      return
    }
    filterState.set({ rev, gen, raw: value, applied: appliedFilter() })
    filterTimer = setTimeout(() => {
      filterTimer = undefined
      if (revId() === rev && revGen === gen) filterState.set({ rev, gen, raw: value, applied: value })
    }, 90)
  }
  const visibleFiles = computed(() => {
    const q = appliedFilter().trim().toLowerCase()
    return q ? p.items.filter((f) => f.path.toLowerCase().includes(q)) : p.items
  })
  const totals = computed(() => {
    const counts = new Map<string, number>()
    for (const item of visibleFiles()) {
      let index = item.path.indexOf('/')
      while (index >= 0) {
        const prefix = item.path.slice(0, index)
        counts.set(prefix, (counts.get(prefix) ?? 0) + 1)
        index = item.path.indexOf('/', index + 1)
      }
    }
    return counts
  })
  const list = signal<ListRef | null>(null)
  // 鼠标点击/右击当前可见项时不自动移动滚动条；仅在跨视图定位或键盘导航时滚入视口。
  let suppressScrollPath = ''
  let lastScrolledId = ''
  const key = computed(() =>
    p.changes
      ? JSON.stringify([desk.root(), revId(), 'changes', compareParentIndex()])
      : JSON.stringify([desk.root(), revId(), 'files'])
  )
  const selected = computed(() => {
    const saved = desk.revisionSelection()
    if (saved?.key === key()) return saved
    const path = p.changes ? selectedChangePath() : undefined
    return { key: key(), paths: path ? [path] : [], primary: path ?? '', anchor: path ?? null }
  })
  const chosen = computed(() => new Set(selected().paths))
  const byPath = computed(() => new Map(p.items.map((f) => [f.path, f])))
  const primary = computed(() => byPath().get(selected().primary))
  const treeData = computed(() =>
    tree()
      ? buildSidebarPathTree(
          visibleFiles(),
          (f) => f.path,
          (f) => f.path
        )
      : []
  )
  type Row = { id: string; name: string; depth: number; folder: boolean; path: string; file?: NativeReaderFile }
  // 全部目录路径集合仅依赖树结构，不随每次折叠切换重算；展开/收起目录时直接剪枝折叠子树。
  const allFolders = computed(() => {
    const folders: string[] = []
    function collect(nodes: SidebarPathTreeNode<NativeReaderFile>[]) {
      for (const node of nodes) {
        if (node.kind === 'folder') {
          folders.push(node.path)
          collect(node.children)
        }
      }
    }
    if (tree()) collect(treeData())
    return folders
  })
  const projection = computed(() => {
    const rows: Row[] = []
    const paths: string[] = []
    const folded = collapsed()
    function walk(nodes: SidebarPathTreeNode<NativeReaderFile>[], depth: number) {
      for (const node of nodes) {
        if (node.kind === 'folder') {
          rows.push({ id: 'dir:' + node.path, name: node.name, path: node.path, folder: true, depth })
          if (!folded.has(node.path)) walk(node.children, depth + 1)
        } else {
          rows.push({ id: 'file:' + node.id, name: node.name, depth, folder: false, path: node.id, file: node.item })
          paths.push(node.id)
        }
      }
    }
    if (tree()) walk(treeData(), 0)
    else {
      for (const file of visibleFiles()) {
        rows.push({ id: 'file:' + file.path, name: file.path, path: file.path, folder: false, file, depth: 0 })
        paths.push(file.path)
      }
    }
    return { rows, paths }
  })
  effect(() => {
    const id = selected().primary
    if (!id) {
      lastScrolledId = ''
      return
    }
    if (id === lastScrolledId) return
    lastScrolledId = id
    if (id === suppressScrollPath) {
      suppressScrollPath = ''
      return
    }
    const index = projection().rows.findIndex((row) => !row.folder && row.path === id)
    if (index >= 0) list()?.scrollToIndex({ index, viewPosition: 0.5, animated: false })
  })
  function toggle(path: string) {
    const next = new Set(collapsed())
    if (next.has(path)) next.delete(path)
    else next.add(path)
    collapsed.set(next)
  }
  function update(paths: string[], main: string, anchor: string | null) {
    desk.revisionSelection.set({ key: key(), paths, primary: main, anchor })
    if (p.changes) {
      if (main) void controller.selectFile(byPath().get(main) as NativeReaderChange)
      else controller.clearFile()
    }
  }
  const treeActionAnchor = signal<ViewRef | null>(null)
  function menu(path: string, point?: MenuAnchor, align?: 'start' | 'end') {
    suppressScrollPath = path
    const selection = selectChangeContext(selected().paths, path)
    const paths = selection.selectedIds.filter((id) => byPath().has(id))
    update(paths, path, path)
    desk.context(
      {
        path,
        revisionPaths: paths,
        revision: p.revision,
        source: p.changes ? 'revision-changes' : 'revision-files'
      },
      point,
      align
    )
  }
  function pick(path: string, toggle: boolean, range: boolean, fromPointer = false) {
    const old = selected()
    const next = selectChangeFile(projection().paths, old.paths, path, old.anchor, { toggle, range })
    const primaryPath = next.selectedIds.includes(path) ? path : (next.selectedIds.at(-1) ?? '')
    if (fromPointer) suppressScrollPath = primaryPath
    update(next.selectedIds, primaryPath, next.anchorId)
  }
  return (
    <View class="flex-1">
      <View
        testID="inspector-files-header"
        class="flex-row items-center"
        style={{
          height: 44,
          gap: 3,
          paddingHorizontal: 7,
          backgroundColor: token('panel'),
          borderBottomWidth: 1,
          borderColor: token('border')
        }}
      >
        <View class="flex-1">
          <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
            {t(p.changes ? 'changedFiles' : 'fileTree')}
          </Text>
          <Text class="text-muted-foreground" style={{ fontSize: 10 }}>
            {p.ui.count('nativeFileCount', visibleFiles().length)}
          </Text>
        </View>
        <If when={tree()}>
          <Tool
            id="expand-tree"
            icon="chevrons-down"
            width={22}
            size={12}
            outline
            label={t('expandAllFolders')}
            onPress={() => collapsed.set(new Set())}
          />
          <Tool
            id="collapse-tree"
            icon="chevrons-up"
            width={22}
            size={12}
            outline
            label={t('collapseAllFolders')}
            onPress={() => collapsed.set(new Set(allFolders()))}
          />
        </If>
        <If when={p.changes}>
          <Tool
            id="tree-view"
            icon="list-tree"
            width={23}
            outline
            selected={tree()}
            label={t('treeView')}
            onPress={() => controller.configure({ tree: true })}
          />
          <Tool
            id="flat-view"
            icon="list"
            width={23}
            outline
            selected={!tree()}
            label={t('flatView')}
            onPress={() => controller.configure({ tree: false })}
          />
        </If>
      </View>
      <View
        class="flex-row items-center"
        style={{
          paddingHorizontal: 7,
          height: 31,
          backgroundColor: token('panel'),
          borderBottomWidth: 1,
          borderColor: token('border')
        }}
      >
        <Filter
          small
          id="revision-file-filter"
          ui={p.ui}
          label={t('filterPathsOrFiles')}
          value={filter()}
          change={setFilter}
        />
      </View>
      <If when={!!filter() && !visibleFiles().length}>
        <Note text={t('nativeNoMatches')} />
      </If>
      <List
        ref={(r) => {
          list.set(r)
        }}
        each={projection().rows}
        testID={p.changes ? 'changes' : 'files-tree'}
        keyExtractor={(row) => row.id}
        estimatedItemSize={30}
        style={{ flex: 1 }}
        focusable
        accessibilityLabel={t(p.changes ? 'changes' : 'fileTree')}
        onKeyDown={(e) => {
          const paths = projection().paths
          const main = selected().primary,
            index = paths.indexOf(main)
          if ((e.modifiers.control || e.modifiers.platform) && e.key.toLowerCase() === 'a' && paths.length) {
            update(paths, index < 0 ? paths[0] : main, index < 0 ? paths[0] : main)
            return
          }
          const next =
            e.key === 'ArrowUp'
              ? index - 1
              : e.key === 'ArrowDown'
                ? index + 1
                : e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? paths.length - 1
                    : -1
          if (paths[next]) pick(paths[next], false, e.modifiers.shift)
        }}
      >
        {(row) => {
          const isSelected = computed(() => !row().folder && chosen().has(row().path))
          const isCollapsed = computed(() => row().folder && collapsed().has(row().path))
          return (
            <View
              class="gap-1 px-2 flex-row items-center"
              role="button"
              focusable
              testID={(row().folder ? 'dir-' : 'file-') + row().path}
              accessibilityLabel={row().path}
              accessibilityState={row().folder ? { expanded: !isCollapsed() } : { selected: isSelected() }}
              tooltip={<Hint text={row().path} />}
              style={{
                paddingLeft: 8 + row().depth * 13,
                height: row().folder ? 28 : 36,
                borderBottomWidth: 1,
                borderColor: token('border'),
                backgroundColor: token(isSelected() ? 'accent' : 'background')
              }}
              focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
              hoverStyle={{ backgroundColor: token('hover') }}
              onContextMenu={(e) => {
                if (row().folder) {
                  const prefix = row().path + '/'
                  const descendants = p.items.map((item) => item.path).filter((path) => path.startsWith(prefix))
                  if (descendants.length) {
                    p.ui.desk.context(
                      {
                        path: row().path,
                        directory: true,
                        revisionPaths: descendants,
                        revision: p.revision,
                        source: p.changes ? 'revision-changes' : 'revision-files'
                      },
                      e.pagePosition
                    )
                  }
                } else {
                  menu(row().path, e.pagePosition)
                }
              }}
              onPress={(e) => {
                if (row().folder) toggle(row().path)
                else {
                  pick(row().path, e.modifiers.control || e.modifiers.platform, e.modifiers.shift, true)
                  if (!p.changes && e.clickCount === 2) {
                    const changed = changesByPath().get(row().path)
                    if (changed) {
                      void controller.inspector('changes').then(() => controller.selectFile(changed))
                    }
                  }
                }
              }}
            >
              <If
                when={row().folder}
                else={
                  <View class="gap-1 flex-1 flex-row items-center">
                    <If when={p.changes && row().file}>
                      {(file) => <Badge action={(file() as NativeReaderChange).action} />}
                    </If>
                    <If when={!p.changes}>
                      <View style={{ width: 14, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                        <If when={changesByPath().get(row().path)}>{(change) => <Badge action={change().action} />}</If>
                      </View>
                    </If>
                    <Icon name="file" size={13} tone="muted-foreground" />
                    <View class="flex-1">
                      <Text
                        style={{
                          numberOfLines: 1,
                          fontSize: 11,
                          fontWeight: isSelected() ? '600' : '400',
                          color: token(isSelected() ? 'foreground' : 'soft'),
                          textOverflow: 'ellipsis'
                        }}
                      >
                        {pathName(row().path)}
                      </Text>
                      <If when={!tree() || (row().file as NativeReaderChange | undefined)?.sourcePath}>
                        <Text
                          style={{
                            numberOfLines: 1,
                            fontSize: 10,
                            color: token('muted-foreground'),
                            textOverflow: 'ellipsis-start'
                          }}
                        >
                          {(row().file as NativeReaderChange | undefined)?.sourcePath
                            ? (row().file as NativeReaderChange | undefined)?.sourcePath + ' → ' + row().path
                            : row().path}
                        </Text>
                      </If>
                    </View>
                    <If when={!p.changes ? row().file : undefined}>
                      {(file) => (
                        <Text style={{ fontSize: 10, color: token('muted-foreground') }}>
                          {formatBytes(file().size)}
                        </Text>
                      )}
                    </If>
                  </View>
                }
              >
                <Icon name={isCollapsed() ? 'chevron-right' : 'chevron-down'} size={11} tone="muted-foreground" />
                <Icon name={isCollapsed() ? 'folder' : 'folder-open'} size={13} tone="muted-foreground" />
                <Text style={{ flex: 1, fontSize: 11, color: token('soft'), fontWeight: '600', numberOfLines: 1 }}>
                  {row().name}
                </Text>
                <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{totals().get(row().path) ?? 0}</Text>
              </If>
            </View>
          )
        }}
      </List>
      <If when={p.changes ? undefined : primary()}>
        {(file) => (
          <View class="border-border gap-2 p-2 border-t">
            <If when={!p.changes}>
              <Text class="text-foreground text-xs" style={{ userSelect: 'text', numberOfLines: 2 }}>
                {file().path + ' · ' + formatBytes(file().size)}
              </Text>
            </If>
            <View class="gap-2 flex-row items-center">
              <Action
                id="tree-file-actions"
                label={p.ui.word('actions')}
                bind={(r) => treeActionAnchor.set(r)}
                onPress={() => menu(file().path, treeActionAnchor() ?? undefined)}
              />
              <Text class="text-muted-foreground text-xs">{p.ui.count('nativeFileCount', chosen().size)}</Text>
            </View>
          </View>
        )}
      </If>
    </View>
  )
}

function Files(props: { ui: UI; revision: LoreRevisionHistoryEntry }) {
  const { state, t, word } = props.ui
  const files = computed(() => {
    const s = state()
    return s.files !== null && s.filesRevision?.revision === props.revision.revision ? s.files : null
  })
  const loading = computed(() => state().busy === 'files' || state().busy === 'history')
  return (
    <If
      when={files()}
      else={
        loading() ? <View class="flex-1" /> : <Note text={state().error ? word('unavailable') : t('nativeNoFiles')} />
      }
    >
      {(list) => (
        <If when={list().length} else={<Note text={t('nativeNoFiles')} />}>
          <FileList ui={props.ui} revision={props.revision} compareParentIndex={0} items={list()} />
        </If>
      )}
    </If>
  )
}

type InspectorPatchPayload =
  | {
      kind: 'text'
      revision: LoreRevisionHistoryEntry
      compareParent?: string
      selection: NativeReaderChange
      patch: string
      full: { value?: FullFileDiffSource; error?: string } | null
    }
  | {
      kind: 'asset'
      revision: LoreRevisionHistoryEntry
      compareParent?: string
      selection: NativeReaderChange
      asset: AssetPairSnapshot
    }
  | {
      kind: 'empty'
      revision: LoreRevisionHistoryEntry
      compareParent?: string
      selection: NativeReaderChange
    }
  | {
      kind: 'error'
      revision: LoreRevisionHistoryEntry
      compareParent?: string
      selection: NativeReaderChange
      error: string
    }

function inspectorPatchPayloadEquals(prev: InspectorPatchPayload, next: InspectorPatchPayload): boolean {
  if (prev === next) return true
  if (
    prev.kind !== next.kind ||
    prev.revision.revision !== next.revision.revision ||
    prev.compareParent !== next.compareParent ||
    prev.selection.path !== next.selection.path ||
    prev.selection.action !== next.selection.action ||
    prev.selection.sourcePath !== next.selection.sourcePath
  ) {
    return false
  }
  if (prev.kind === 'empty' && next.kind === 'empty') return true
  if (prev.kind === 'error' && next.kind === 'error') return prev.error === next.error
  if (prev.kind === 'asset' && next.kind === 'asset') return assetPairEquals(prev.asset, next.asset)
  if (prev.kind === 'text' && next.kind === 'text') {
    return (
      prev.patch === next.patch &&
      prev.full?.error === next.full?.error &&
      prev.full?.value?.oldText === next.full?.value?.oldText &&
      prev.full?.value?.newText === next.full?.value?.newText
    )
  }
  return false
}

function Patch(props: { ui: UI; revision: LoreRevisionHistoryEntry; compareParentIndex: number }) {
  const ui = props.ui
  const { state, t, gateway, desk } = ui
  const targetSelection = computed(() =>
    state().changesRevision?.revision === props.revision.revision &&
    state().changesCompareParentIndex === props.compareParentIndex
      ? state().selection
      : null
  )
  const targetParent = computed(() => props.revision.parentIds[props.compareParentIndex] ?? props.revision.parentIds[0])
  const opts = computed(() => desk.options())
  const expectedPatchKey = computed(() => {
    const root = desk.root()
    const sel = targetSelection()
    if (!root || !sel) return null
    const o = opts()
    return makeReaderPatchKey(root, props.revision.revision, targetParent(), sel.path, {
      contextLines: o.contextLines,
      ignoreWhitespaceEol: o.ignoreWhitespaceEol ?? o.ignoreWhitespace,
      ignoreWhitespaceInline: o.ignoreWhitespaceInline ?? o.ignoreWhitespace
    })
  })
  const exactPatch = computed(() => {
    const key = expectedPatchKey()
    return key && state().patchKey === key ? state().patch : null
  })

  const loadRevisionContentPair = (
    root: string,
    revision: LoreRevisionHistoryEntry,
    compareParent: string | undefined,
    selection: NativeReaderChange
  ): Promise<FullFileDiffSource> =>
    gateway.contentPair(
      root,
      selection.action === 'add' || !compareParent
        ? null
        : { path: selection.sourcePath ?? selection.path, revision: compareParent },
      selection.action === 'delete' ? null : { path: selection.path, revision: revision.revision }
    )

  const patchQuery = useRead<string, InspectorPatchPayload>(
    () => {
      const root = desk.root()
      const sel = targetSelection()
      if (!root || !sel) return null
      const rev = props.revision.revision
      const parent = targetParent() ?? ''
      const binaryDiff = opts().binaryDiff
      const expandFull = Boolean(opts().expandFullFile)
      if (!canReadPatch(sel, binaryDiff)) {
        return JSON.stringify([
          'asset',
          root,
          rev,
          parent,
          sel.path,
          sel.action,
          sel.sourcePath ?? '',
          binaryDiff,
          opts().binaryLimit
        ])
      }
      const patch = exactPatch()
      if (!patch && state().busy !== 'diff' && state().error) {
        return JSON.stringify(['error', root, rev, parent, sel.path, state().error])
      }
      if (expandFull && sel.contentClassification.kind === 'text' && !patch?.binary) {
        return JSON.stringify(['full', root, rev, parent, sel.path, sel.action, sel.sourcePath ?? ''])
      }
      if (!patch) {
        // 文本补丁仍在途时返回占位键，让 useRead 继续保留上一文件（文本或资产）的完整画面。
        return 'pending'
      }
      if (patch.binary) {
        return JSON.stringify([
          'asset',
          root,
          rev,
          parent,
          sel.path,
          sel.action,
          sel.sourcePath ?? '',
          binaryDiff,
          opts().binaryLimit
        ])
      }
      if (expandFull) {
        return JSON.stringify(['full', root, rev, parent, sel.path, sel.action, sel.sourcePath ?? ''])
      }
      if (!patch.patch) {
        return JSON.stringify(['empty', root, rev, parent, sel.path])
      }
      return JSON.stringify(['patch', root, rev, parent, sel.path, textSignature(patch.patch)])
    },
    async (input, active) => {
      if (input === 'pending') {
        return new Promise<InspectorPatchPayload>(() => {})
      }
      const revision = props.revision
      const compareParent = targetParent()
      const selection = targetSelection()!
      const root = desk.root()
      const parsed: unknown = JSON.parse(input)
      const mode = Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : ''
      if (mode === 'error') {
        return { kind: 'error', revision, compareParent, selection, error: state().error ?? 'reader_unavailable' }
      }
      if (mode === 'empty') {
        return { kind: 'empty', revision, compareParent, selection }
      }
      if (mode === 'asset') {
        const before =
          selection.action !== 'add' && compareParent
            ? { path: selection.sourcePath ?? selection.path, revision: compareParent }
            : undefined
        const after = selection.action === 'delete' ? undefined : { path: selection.path, revision: revision.revision }
        const asset = await loadAssetPair(ui, before, after, false, active)
        return { kind: 'asset', revision, compareParent, selection, asset }
      }
      if (mode === 'full') {
        try {
          const full = await loadRevisionContentPair(root, revision, compareParent, selection)
          return {
            kind: 'text',
            revision,
            compareParent,
            selection,
            patch: exactPatch()?.patch ?? '',
            full: { value: full }
          }
        } catch (err) {
          if (err instanceof SupersededTaskError) throw err
          const patch = exactPatch()
          if (patch?.binary) {
            const before =
              selection.action !== 'add' && compareParent
                ? { path: selection.sourcePath ?? selection.path, revision: compareParent }
                : undefined
            const after =
              selection.action === 'delete' ? undefined : { path: selection.path, revision: revision.revision }
            const asset = await loadAssetPair(ui, before, after, false, active)
            return { kind: 'asset', revision, compareParent, selection, asset }
          }
          // 展开全文模式此前可能跳过了冗余 patch 读取，全文失败且当前选区仍一致时立即补拉真实补丁作为回退内容。
          if (
            active() &&
            !patch &&
            state().busy !== 'diff' &&
            state().revision?.revision === revision.revision &&
            state().selection?.path === selection.path
          ) {
            void ui.controller.reloadPatch()
          }
          return {
            kind: 'text',
            revision,
            compareParent,
            selection,
            patch: patch?.patch ?? '',
            full: { error: formatExpandFullFileError(ui, err) }
          }
        }
      }
      const patch = exactPatch()
      return {
        kind: 'text',
        revision,
        compareParent,
        selection,
        patch: patch?.patch ?? '',
        full: null
      }
    },
    {
      keepPreviousKey: () => desk.root(),
      equals: inspectorPatchPayloadEquals
    }
  )

  const shown = computed(() => patchQuery.value() ?? null)
  const diffFileAnchor = signal<ViewRef | null>(null)
  const liveStats = signal<{ key: string; stats: { additions: number; deletions: number } } | null>(null)
  const navHandle = signal<TextPatchNavigationHandle | null>(null)
  const statsKey = computed(() => {
    const cur = shown()
    return cur ? JSON.stringify([cur.revision.revision, cur.compareParent ?? '', cur.selection.path]) : ''
  })
  const fallbackPatch = computed(() => {
    const cur = shown()
    if (!cur || cur.kind !== 'text') return ''
    if (cur.patch) return cur.patch
    if (cur.revision.revision === props.revision.revision && cur.selection.path === targetSelection()?.path) {
      return exactPatch()?.patch ?? ''
    }
    return ''
  })
  const fallbackPatchLoading = computed(() => {
    const cur = shown()
    if (!cur || cur.kind !== 'text' || cur.full?.value || cur.patch) return false
    return (
      cur.revision.revision === props.revision.revision &&
      cur.selection.path === targetSelection()?.path &&
      state().busy === 'diff' &&
      !exactPatch()
    )
  })
  const markdownRendered = signal(false)
  const markdownShowing = signal(false)
  const isMarkdown = computed(() => {
    const cur = shown()
    return Boolean(cur && cur.kind === 'text' && isMarkdownFilePath(cur.selection.path))
  })
  const showHunkNav = computed(() => {
    const cur = shown()
    return Boolean(cur && cur.kind === 'text' && !markdownShowing() && (cur.full?.value || fallbackPatch()))
  })
  const showTextLayout = computed(() => {
    const cur = shown()
    return Boolean(cur && cur.kind !== 'asset' && canReadPatch(cur.selection, opts().binaryDiff))
  })
  // 只有正文返回后才计算增删，列表阶段不把未知数字显示成零；切换文件时立即淘汰旧统计。
  const stats = computed(() => {
    const live = liveStats()
    if (live && live.key === statsKey()) return live.stats
    const text = fallbackPatch()
    if (!text) return null
    return countUnifiedDiffPatchLines(text)
  })

  return (
    <If when={shown()} else={<View class="flex-1" />}>
      {(current) => (
        <View class="flex-1">
          <View
            testID="inspector-patch-header"
            class="gap-1 flex-row items-center"
            style={{
              height: 44,
              backgroundColor: token('panel'),
              paddingHorizontal: 7,
              borderBottomWidth: 1,
              borderColor: token('border')
            }}
          >
            <View
              class="items-center justify-center"
              style={{
                height: 24,
                width: 24,
                borderRadius: 3,
                borderWidth: 1,
                borderColor: token('border'),
                backgroundColor: token('secondary')
              }}
            >
              <Icon name="file" size={14} tone="muted-foreground" />
            </View>
            <View
              ref={(r) => diffFileAnchor.set(r)}
              class="flex-1"
              testID="tree-file-actions"
              role="button"
              focusable
              accessibilityLabel={ui.word('actions')}
              tooltip={<Hint text={current().selection.path} />}
              onPress={() => {
                const file = current().selection
                ui.desk.context(
                  {
                    path: file.path,
                    revisionPaths:
                      ui.desk.revisionSelection()?.primary === file.path
                        ? ui.desk.revisionSelection()?.paths
                        : [file.path],
                    revision: current().revision,
                    source: 'revision-changes'
                  },
                  diffFileAnchor() ?? undefined
                )
              }}
            >
              <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                {pathName(current().selection.path)}
              </Text>
              <Text
                style={{
                  fontSize: 10,
                  color: token('muted-foreground'),
                  numberOfLines: 1,
                  textOverflow: 'ellipsis-start'
                }}
              >
                {current().selection.path}
              </Text>
            </View>
            <If when={isMarkdown()}>
              <Tool
                id="toggle-markdown-mode"
                icon={markdownRendered() ? 'code' : 'eye'}
                size={13}
                width={24}
                height={24}
                outline
                selected={markdownRendered()}
                label={t(markdownRendered() ? 'switchToMarkdownSource' : 'switchToMarkdownPreview')}
                onPress={() => markdownRendered.set(!markdownRendered())}
              />
            </If>
            <If when={ui.desk.activePreviewFind()}>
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
            <If when={showHunkNav()}>
              <DiffHunkNavigator ui={ui} handle={navHandle()} />
            </If>
            <DiffControls ui={ui} showTextLayoutOptions={showTextLayout()} />
            <If when={stats()}>
              {(s) => (
                <View class="gap-1 flex-row">
                  <Text style={{ fontSize: 10, color: token('plusInk') }}>{'+' + s().additions}</Text>
                  <Text style={{ fontSize: 10, color: token('minusInk') }}>{'−' + s().deletions}</Text>
                </View>
              )}
            </If>
          </View>
          <If when={current().selection.sourcePath}>
            {(path) => (
              <Text class="text-muted-foreground text-xs px-3 py-1" style={{ userSelect: 'text' }}>
                {path() + ' → ' + current().selection.path}
              </Text>
            )}
          </If>
          <If when={current().kind === 'asset'}>
            <AssetComparison
              ui={ui}
              preloaded={(current() as Extract<InspectorPatchPayload, { kind: 'asset' }>).asset}
            />
          </If>
          <If when={current().kind === 'error'}>
            <Note
              text={ui.fmt('status.nativeFailure', {
                reason: t(reason((current() as Extract<InspectorPatchPayload, { kind: 'error' }>).error)),
                code: (current() as Extract<InspectorPatchPayload, { kind: 'error' }>).error
              })}
            />
          </If>
          <If when={current().kind === 'empty'}>
            <Note text={t('nativeEmptyPatch')} />
          </If>
          <If when={current().kind === 'text'}>
            <TextPatch
              ui={ui}
              patch={fallbackPatch()}
              patchLoading={fallbackPatchLoading()}
              path={current().selection.path}
              contextKey={JSON.stringify([current().revision.revision, current().compareParent ?? ''])}
              preloadedFull={(current() as Extract<InspectorPatchPayload, { kind: 'text' }>).full}
              loadFullFiles={() => {
                const cur = current()
                if (cur.kind !== 'text') return Promise.reject(new SupersededTaskError())
                return loadRevisionContentPair(desk.root(), cur.revision, cur.compareParent, cur.selection)
              }}
              singleSided={
                current().selection.action === 'add' ||
                current().selection.action === 'delete' ||
                !current().compareParent
              }
              markdownRendered={markdownRendered()}
              onMarkdownShowingChange={(showing) => markdownShowing.set(showing)}
              diffAction={
                current().selection.action === 'delete'
                  ? 'deleted'
                  : current().selection.action === 'add' || !current().compareParent
                    ? 'added'
                    : undefined
              }
              onStats={(s) => liveStats.set({ key: statsKey(), stats: s })}
              onNavigationReady={(handle) => navHandle.set(handle)}
            />
          </If>
        </View>
      )}
    </If>
  )
}

function Changes(props: { ui: UI; revision: LoreRevisionHistoryEntry; compareParentIndex: number }) {
  const ui = props.ui
  const { state, t, controller, desk, word } = ui
  const files = computed(() => {
    const s = state()
    return s.changes !== null &&
      s.changesRevision?.revision === props.revision.revision &&
      s.changesCompareParentIndex === props.compareParentIndex
      ? s.changes
      : null
  })
  const loading = computed(() => state().busy === 'changes' || state().busy === 'diff' || state().busy === 'history')
  const diffVisible = () => desk.options().revisionChangesDiffVisible !== false
  return (
    <If
      when={files()}
      else={
        loading() ? <View class="flex-1" /> : <Note text={state().error ? word('unavailable') : t('nativeNoChanges')} />
      }
    >
      {(changes) => (
        <If when={changes().length > 0} else={<Note text={t('nativeNoChanges')} />}>
          <ResizablePanelGroup
            style={{ flex: 1 }}
            handleThumbStyle={{ display: 'none' }}
            handleAccessibilityLabel={t('resizeTheRevisionFileList')}
          >
            <ResizablePanel
              class={diffVisible() ? 'border-border border-r' : undefined}
              minSize={165}
              fixed={diffVisible()}
              size={diffVisible() ? state().prefs.filesWidth : undefined}
              onResize={(e) => {
                if (diffVisible()) controller.resize({ filesWidth: e.size })
              }}
            >
              <FileList
                ui={ui}
                revision={props.revision}
                compareParentIndex={props.compareParentIndex}
                items={changes()}
                changes
              />
            </ResizablePanel>
            <ResizablePanel minSize={178} visible={diffVisible()}>
              <If when={diffVisible() && state().selection}>
                <Patch ui={ui} revision={props.revision} compareParentIndex={props.compareParentIndex} />
              </If>
            </ResizablePanel>
          </ResizablePanelGroup>
        </If>
      )}
    </If>
  )
}

export function Inspector(props: { ui: UI }) {
  const ui = props.ui
  const { state, t, controller, desk } = ui
  const inspectorTab = computed(() => state().prefs.inspector)
  // 切换修订、合并父基线或检查器标签时，在目标数据加载完成前继续渲染上一份完整页面，加载完毕后再原子切换。
  const display = computed<{
    tab: NativeReaderPreferences['inspector']
    revision: LoreRevisionHistoryEntry | null
    compareParentIndex: number
  }>(() => {
    const s = state()
    const tab = s.prefs.inspector
    const target = s.revision
    if (!target) return { tab, revision: null, compareParentIndex: 0 }
    if (tab === 'changes') {
      if (
        s.changes !== null &&
        s.changesRevision?.revision === target.revision &&
        s.changesCompareParentIndex === s.compareParentIndex
      ) {
        return { tab: 'changes', revision: target, compareParentIndex: s.compareParentIndex }
      }
      if (!s.error && (s.busy === 'changes' || s.busy === 'diff' || s.busy === 'history')) {
        if (s.changes !== null && s.changesRevision !== null) {
          return { tab: 'changes', revision: s.changesRevision, compareParentIndex: s.changesCompareParentIndex }
        }
        if (s.files !== null && s.filesRevision !== null) {
          return { tab: 'files', revision: s.filesRevision, compareParentIndex: 0 }
        }
      }
      return { tab: 'changes', revision: target, compareParentIndex: s.compareParentIndex }
    }
    if (s.files !== null && s.filesRevision?.revision === target.revision) {
      return { tab: 'files', revision: target, compareParentIndex: 0 }
    }
    if (!s.error && (s.busy === 'files' || s.busy === 'history')) {
      if (s.files !== null && s.filesRevision !== null) {
        return { tab: 'files', revision: s.filesRevision, compareParentIndex: 0 }
      }
      if (s.changes !== null && s.changesRevision !== null) {
        return { tab: 'changes', revision: s.changesRevision, compareParentIndex: s.changesCompareParentIndex }
      }
    }
    return { tab: 'files', revision: target, compareParentIndex: 0 }
  })
  const entry = computed(() => display().revision)
  const shownTab = computed(() => display().tab)
  const shownCompareParentIndex = computed(() => display().compareParentIndex)
  const changesCount = computed(() => {
    const s = state()
    const rev = entry()
    if (
      !rev ||
      s.changes === null ||
      s.changesRevision?.revision !== rev.revision ||
      s.changesCompareParentIndex !== shownCompareParentIndex()
    ) {
      return null
    }
    return s.changes.length
  })
  const authorParts = computed(() => {
    const identity = entry()?.authorIdentity ?? ''
    const parsed = parseCommitIdentity(identity)
    const name = desk.authorNames().get(identity) ?? parsed.name
    const displayName = name || parsed.email || identity || t('unknownAuthor')
    const displayEmail = shouldDisplayRevisionAuthorEmail(displayName, parsed.email) ? parsed.email : undefined
    return { name: displayName, email: displayEmail }
  })
  const full = signal(false)
  const revisionActionsAnchor = signal<ViewRef | null>(null)
  const inspectorTabs = ['changes', 'files'] as const
  const tabRefs = new Map<(typeof inspectorTabs)[number], ViewRef>()
  function moveInspectorTab(key: string) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
    const current = inspectorTabs.indexOf(inspectorTab())
    const nextIndex =
      key === 'Home'
        ? 0
        : key === 'End'
          ? inspectorTabs.length - 1
          : (current + (key === 'ArrowRight' ? 1 : -1) + inspectorTabs.length) % inspectorTabs.length
    const next = inspectorTabs[nextIndex]
    void controller.inspector(next)
    tabRefs.get(next)?.focus()
  }
  const revDiffVisible = computed(() => desk.options().revisionChangesDiffVisible !== false)
  return (
    <View class="flex-1">
      <View
        testID="inspector-author"
        class="gap-2 flex-row items-center"
        style={{
          height: 44,
          paddingHorizontal: 8,
          backgroundColor: token('panel'),
          borderBottomWidth: 1,
          borderColor: token('border')
        }}
      >
        <Author detail identity={entry()?.authorIdentity ?? ''} />
        <View
          class="flex-1"
          tooltip={
            <Hint text={authorParts().email ? `${authorParts().name} <${authorParts().email}>` : authorParts().name} />
          }
        >
          <View class="gap-1.5 flex-row items-center">
            <Text class="text-foreground font-semibold text-xs" style={{ numberOfLines: 1 }}>
              {authorParts().name}
            </Text>
            <If when={authorParts().email}>
              {(email) => (
                <Text style={{ fontSize: 10, color: token('muted-foreground'), numberOfLines: 1, flex: 1 }}>
                  {email()}
                </Text>
              )}
            </If>
          </View>
          <View class="gap-2 flex-row items-center">
            <Text style={{ fontSize: 10, color: token('muted-foreground') }}>
              {entry() ? '#' + entry()!.revisionNumber : '—'}
            </Text>
            <Text style={{ fontSize: 11, fontFamily: 'monospace', color: token('brand') }}>
              {entry()?.revision.slice(0, 8) ?? ''}
            </Text>
            <Text style={{ fontSize: 10, color: token('muted-foreground') }}>
              {nativeTimestamp(entry()?.committedAt ?? null)}
            </Text>
          </View>
        </View>
        <If when={entry()}>
          {(row) => (
            <View class="flex-row items-center">
              <If when={shownTab() === 'changes'}>
                <Tool
                  id="toggle-revision-diff"
                  label={t(revDiffVisible() ? 'hideDiffView' : 'showDiffView')}
                  selected={revDiffVisible()}
                  icon={revDiffVisible() ? 'panel-right-close' : 'panel-right-open'}
                  onPress={() => desk.save({ revisionChangesDiffVisible: !revDiffVisible() })}
                />
              </If>
              <Tool
                id="revision-actions"
                label={ui.word('actions')}
                icon="ellipsis"
                bind={(r) => revisionActionsAnchor.set(r)}
                onPress={() => desk.context({ revision: row() }, revisionActionsAnchor() ?? undefined, 'end')}
              />
              <Tool
                id="copy-revision"
                label={t('copyRevisionId')}
                icon="copy"
                onPress={() => {
                  void Clipboard.writeText(row().revision).catch(() => desk.error.set('native_external_failed'))
                }}
              />
            </View>
          )}
        </If>
        <Reveal ui={ui} />
      </View>
      <If when={entry()} else={<Note text={t('nativeNoRevision')} />}>
        {(revision) => (
          <View class="flex-1" onContextMenu={(e) => desk.context({ revision: revision() }, e.pagePosition)}>
            <View
              style={{
                minHeight: 46,
                maxHeight: full() ? 228 : 96,
                borderBottomWidth: 1,
                borderColor: token('border'),
                paddingHorizontal: 14,
                paddingVertical: 6
              }}
            >
              <Scroll style={{ maxHeight: full() ? 196 : 64 }}>
                <TextView
                  markdown={revision().message || t('nativeNoMessage')}
                  selectable
                  links="report"
                  styles={{
                    paragraph: { fontSize: 12, lineHeight: 17, color: token('foreground') },
                    code: { fontFamily: 'monospace', fontSize: 11, backgroundColor: token('subtle') }
                  }}
                />
              </Scroll>
              <If when={(revision().message?.length ?? 0) > 120 || (revision().message?.includes('\n') ?? false)}>
                <View class="flex-row justify-end">
                  <View
                    role="button"
                    focusable
                    onPress={() => full.set(!full())}
                    style={{ paddingHorizontal: 4, paddingVertical: 1 }}
                  >
                    <Text style={{ fontSize: 10, color: token('brand') }}>{full() ? t('collapse') : t('expand')}</Text>
                  </View>
                </View>
              </If>
            </View>
            <View
              role="tablist"
              accessibilityLabel={t('revisionDetailTabs')}
              captureKeys={['ArrowLeft', 'ArrowRight', 'Home', 'End']}
              onKeyDown={(e) => moveInspectorTab(e.key)}
              class="flex-row items-center"
              style={{ height: 34, paddingHorizontal: 12, gap: 14, borderBottomWidth: 1, borderColor: token('border') }}
            >
              <Each of={inspectorTabs}>
                {(id) => (
                  <View
                    ref={(node) => {
                      if (node) tabRefs.set(id(), node)
                      else tabRefs.delete(id())
                    }}
                    role="tab"
                    focusable
                    testID={'tab-' + id()}
                    onPress={() => void controller.inspector(id())}
                    accessibilityLabel={t(tabs[id()])}
                    accessibilityState={{ selected: inspectorTab() === id() }}
                    class="gap-1 px-2 flex-row items-center"
                    style={{
                      height: 34,
                      borderBottomWidth: 2,
                      borderColor: inspectorTab() === id() ? token('primary') : 'transparent'
                    }}
                    hoverStyle={{ backgroundColor: token('hover') }}
                    focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: inspectorTab() === id() ? '600' : '400',
                        color: token(inspectorTab() === id() ? 'foreground' : 'muted-foreground')
                      }}
                    >
                      {t(tabs[id()])}
                    </Text>
                    <If when={id() === 'changes' && changesCount() !== null}>
                      <Count value={changesCount() ?? 0} />
                    </If>
                  </View>
                )}
              </Each>
            </View>
            <If when={revision().parentIds.length > 1 && shownTab() === 'changes'}>
              <View
                class="gap-2 px-3 flex-row items-center"
                style={{
                  height: 38,
                  backgroundColor: token('subtle'),
                  borderBottomWidth: 1,
                  borderColor: token('border')
                }}
              >
                <Text class="text-muted-foreground text-[11px]">{t('compareAgainstParent')}</Text>
                <View style={{ flex: 1, maxWidth: 220 }}>
                  <Choice
                    id="compare-parent-select"
                    label={t('compareAgainstParent')}
                    value={String(
                      revision().revision === state().revision?.revision
                        ? state().compareParentIndex
                        : shownCompareParentIndex()
                    )}
                    options={revision().parentIds.map((pid, idx) => ({
                      value: String(idx),
                      title: ui.fmt('status.parentRevisionOption', { index: idx + 1, id: pid.slice(0, 8) })
                    }))}
                    onChange={(value) => {
                      const idx = Number.parseInt(value, 10)
                      if (Number.isFinite(idx)) void controller.selectCompareParent(idx)
                    }}
                  />
                </View>
              </View>
            </If>
            <If when={shownTab() === 'changes'}>
              <Changes ui={ui} revision={revision()} compareParentIndex={shownCompareParentIndex()} />
            </If>
            <If when={shownTab() === 'files'}>
              <Files ui={ui} revision={revision()} />
            </If>
          </View>
        )}
      </If>
    </View>
  )
}
