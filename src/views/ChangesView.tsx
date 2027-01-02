import { List, View, Text, cleanup, computed, effect, signal, type ListRef, type ViewRef } from 'nsh'
import { token } from 'nsh'
import { ResizablePanel, ResizablePanelGroup } from 'nsh/base'

import type { MenuAnchor } from '../app/desk'
import { Reveal, Split } from '../app/Workspace'
import { pathName } from '../features/native-reader/layout'
import { isMarkdownFilePath } from '../features/workspace-files/workspaceFilesModel'
import {
  SupersededTaskError,
  buildChangeTreeRows,
  changeDirectoryPathFromObjectId,
  changeFileObjectId,
  changeFilePath,
  changeFileOperationPaths,
  collectChangeDirectoryPaths,
  collectChangeObjectIds,
  countUnifiedDiffPatchLines,
  isChangeDirectoryObjectId,
  resolveSelectedChangeFilesDirect,
  selectChangeFile,
  selectChangeContext,
  shouldLoadRepositoryTextDiff,
  type ChangeTreeRow
} from '../shared/portable'
import type { ChangeFile, ConflictSession } from '../types'
import { DiffControls, FieldInput, Check } from '../ui/controls'
import { Tool, Icon, Filter, Count, Badge, LockBadge } from '../ui/Surface'
import { Action, Hint, Note, type UI } from '../ui/ui'
import { ConflictView } from './ConflictView'
import {
  AssetComparison,
  DiffHunkNavigator,
  TextPatch,
  assetPairEquals,
  formatExpandFullFileError,
  loadAssetPair,
  useRead,
  type AssetPairSnapshot,
  type FullFileDiffSource,
  type TextPatchNavigationHandle
} from './Preview'

const label = {
  added: 'nativeAdded',
  deleted: 'nativeDeleted',
  renamed: 'nativeMoved',
  modified: 'nativeModified'
} as const

/** 分区 + 文件路径共同组成对象身份，同名的暂存和未暂存内容永远不共用选区。 */
function rowFiles(row: ChangeTreeRow) {
  return row.kind === 'file' ? [row.file] : row.descendantFiles
}
function sectionRows(files: ChangeFile[], tree: boolean, folded: Set<string>, staged: boolean): ChangeTreeRow[] {
  if (tree) return buildChangeTreeRows(files, folded, staged ? 'staged' : 'unstaged')
  return files.map((file) => ({
    id: changeFileObjectId(file.id),
    name: changeFilePath(file),
    path: changeFilePath(file),
    kind: 'file',
    file,
    depth: 0,
    descendantIds: [file.id]
  }))
}

/** 分区级比较行投影是否完全一致：未变时复用旧数组引用，避免另一分区变化或刷新导致 List 重算滚动条。 */
function sameChangeTreeRows(prev: ChangeTreeRow[], next: ChangeTreeRow[]): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]
    const b = next[i]
    if (
      a.id !== b.id ||
      a.kind !== b.kind ||
      a.name !== b.name ||
      a.path !== b.path ||
      a.depth !== b.depth ||
      a.descendantIds.length !== b.descendantIds.length
    ) {
      return false
    }
    const af = a.file
    const bf = b.file
    if (Boolean(af) !== Boolean(bf)) return false
    if (
      af &&
      bf &&
      (af.id !== bf.id ||
        af.status !== bf.status ||
        af.staged !== bf.staged ||
        af.size !== bf.size ||
        af.previousPath !== bf.previousPath ||
        af.conflict !== bf.conflict ||
        af.conflictUnresolved !== bf.conflictUnresolved ||
        af.contentClassification?.kind !== bf.contentClassification?.kind ||
        af.contentClassification?.source !== bf.contentClassification?.source)
    ) {
      return false
    }
  }
  return true
}

function sameChangeFileList(prev: ChangeFile[], next: ChangeFile[]): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]
    const b = next[i]
    if (
      a.id !== b.id ||
      a.path !== b.path ||
      a.name !== b.name ||
      a.status !== b.status ||
      a.staged !== b.staged ||
      a.size !== b.size ||
      a.previousPath !== b.previousPath ||
      a.conflict !== b.conflict ||
      a.conflictUnresolved !== b.conflictUnresolved ||
      a.contentClassification?.kind !== b.contentClassification?.kind ||
      a.contentClassification?.source !== b.contentClassification?.source
    ) {
      return false
    }
  }
  return true
}

type Selection = { staged: boolean; ids: string[]; anchor: string | null; primary: string }

export function ChangesView(p: { ui: UI }) {
  const ui = p.ui
  const { desk, state, word, t, command } = ui
  const query = signal('')
  const debouncedQuery = signal('')
  let queryTimer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => {
    if (queryTimer !== undefined) clearTimeout(queryTimer)
  })
  function setQuery(value: string) {
    query.set(value)
    if (queryTimer !== undefined) {
      clearTimeout(queryTimer)
      queryTimer = undefined
    }
    if (all().length <= 300 || !value.trim()) {
      debouncedQuery.set(value)
      return
    }
    queryTimer = setTimeout(() => {
      queryTimer = undefined
      debouncedQuery.set(value)
    }, 90)
  }
  const unstagedTree = computed(() => desk.options().localTree ?? true)
  const stagedTree = computed(() => desk.options().localStagedTree ?? desk.options().localTree ?? true)
  const pushAfterCommit = computed(() => desk.options().localChangesPushAfterCommit ?? true)

  // 按仓库与分区分别派生目录折叠集合；desk.resize 立即同步内存偏好并防抖写盘，避免单一真相源分叉与写盘风暴。
  const savedCollapsedEntry = computed(() =>
    (desk.options().localChangesCollapsedDirectories ?? []).find((item) => item.repositoryPath === desk.root())
  )
  const unstagedFoldedKey = computed(() => (savedCollapsedEntry()?.unstaged ?? []).join('\0'))
  const stagedFoldedKey = computed(() => (savedCollapsedEntry()?.staged ?? []).join('\0'))
  const folded = [
    computed(() => {
      const key = unstagedFoldedKey()
      return new Set(key ? key.split('\0') : [])
    }),
    computed(() => {
      const key = stagedFoldedKey()
      return new Set(key ? key.split('\0') : [])
    })
  ] as const
  function persistFolded(side: number, nextSet: Set<string>) {
    const root = desk.root()
    if (!root) return
    const nextUnstaged = side === 0 ? nextSet : folded[0]()
    const nextStaged = side === 1 ? nextSet : folded[1]()
    const existing = (desk.options().localChangesCollapsedDirectories ?? []).filter(
      (item) => item.repositoryPath !== root
    )
    const unstaged = [...nextUnstaged].slice(0, 4096)
    const staged = [...nextStaged].slice(0, 4096)
    desk.resize({
      localChangesCollapsedDirectories:
        unstaged.length || staged.length
          ? [...existing, { repositoryPath: root, unstaged, staged }].slice(-256)
          : existing
    })
  }

  const selection = signal<Selection>({ staged: false, ids: [], anchor: null, primary: '' })
  const selectedIdSet = computed(() => new Set(selection().ids))
  const snapshot = computed(() => (desk.status()?.root === desk.root() ? desk.status() : null))
  const session = computed(() => snapshot()?.conflict)
  const conflictFiles = computed(() => (snapshot()?.changes ?? []).filter((f) => f.conflict))
  const unresolvedCount = computed(
    () => conflictFiles().filter((f) => f.conflictUnresolved).length + (session()?.linkConflicts?.length ?? 0)
  )
  const unresolved = computed(() => unresolvedCount() > 0)
  const blocked = () => !!session() || !!desk.busy() || desk.loading()
  const all = computed(() => snapshot()?.changes ?? [])
  // 将未暂存与已暂存拆为独立稳定派生，仅发生变动的一侧才重建索引与文件树。
  let stableUnstaged: ChangeFile[] = []
  const unstagedFiles = computed(() => {
    const next = all().filter((f) => !f.staged)
    if (sameChangeFileList(stableUnstaged, next)) return stableUnstaged
    stableUnstaged = next
    return next
  })
  let stableStaged: ChangeFile[] = []
  const stagedFiles = computed(() => {
    const next = all().filter((f) => f.staged)
    if (sameChangeFileList(stableStaged, next)) return stableStaged
    stableStaged = next
    return next
  })
  const sides = () => [unstagedFiles(), stagedFiles()] as const
  const unstagedById = computed(() => new Map(unstagedFiles().map((f) => [f.id, f])))
  const stagedById = computed(() => new Map(stagedFiles().map((f) => [f.id, f])))
  const fileById = () => [unstagedById(), stagedById()] as const
  const sectionObjectIds = [
    computed(() => collectChangeObjectIds(unstagedFiles())),
    computed(() => collectChangeObjectIds(stagedFiles()))
  ] as const
  const visibleUnstaged = computed(() => {
    const term = debouncedQuery().trim().toLowerCase()
    const list = unstagedFiles()
    const matched = term ? list.filter((f) => changeFilePath(f).toLowerCase().includes(term)) : list
    return sectionRows(matched, unstagedTree(), folded[0](), false)
  })
  const visibleStaged = computed(() => {
    const term = debouncedQuery().trim().toLowerCase()
    const list = stagedFiles()
    const matched = term ? list.filter((f) => changeFilePath(f).toLowerCase().includes(term)) : list
    return sectionRows(matched, stagedTree(), folded[1](), true)
  })
  const visible = () => [visibleUnstaged(), visibleStaged()] as const
  const visibleRowById = [
    computed(() => new Map(visibleUnstaged().map((r) => [r.id, r]))),
    computed(() => new Map(visibleStaged().map((r) => [r.id, r])))
  ] as const
  // 快照更新（如暂存、丢弃或外部修改）后修剪已不存在的对象 ID，避免幽灵选区残留；
  // 仅选中文件时直接按 O(1) Map 校验，选中目录时复用按分区缓存的对象 ID 集合。
  effect(() => {
    const current = selection()
    if (!current.ids.length) return
    const sideIndex = Number(current.staged)
    const sideMap = fileById()[sideIndex]
    const hasDirectorySelection = current.ids.some(isChangeDirectoryObjectId)
    const sectionValid = hasDirectorySelection ? sectionObjectIds[sideIndex]() : null
    const nextIds = current.ids.filter((id) =>
      sectionValid ? sectionValid.has(id) : id.startsWith('file:') && sideMap.has(id.slice(5))
    )
    if (nextIds.length === current.ids.length) return
    const nextPrimary = nextIds.includes(current.primary) ? current.primary : (nextIds.at(-1) ?? '')
    const nextAnchor = current.anchor && nextIds.includes(current.anchor) ? current.anchor : (nextIds[0] ?? null)
    selection.set({ staged: current.staged, ids: nextIds, primary: nextPrimary, anchor: nextAnchor })
  })
  const focus = computed(() => {
    const focusId = desk.fileFocus()
    if (focusId) {
      const hit = fileById()[0].get(focusId) ?? fileById()[1].get(focusId)
      if (hit) return hit
    }
    return conflictFiles().find((f) => f.conflictUnresolved) ?? sides()[0][0] ?? all()[0]
  })
  const chosen = computed(() => {
    const s = selection()
    if (!s.ids.length) return []
    const i = Number(s.staged)
    if (s.ids.length === 1) {
      const only = s.ids[0]
      if (only.startsWith('file:')) {
        const hit = fileById()[i].get(only.slice(5))
        return hit ? [hit] : []
      }
      if (!debouncedQuery().trim()) {
        const dirRow = visibleRowById[i]().get(only)
        if (dirRow?.kind === 'directory') return dirRow.descendantFiles
      }
    }
    return resolveSelectedChangeFilesDirect(s.ids, sides()[i], i === 1 ? 'staged' : 'unstaged')
  })
  const primaryDirectory = computed(() => {
    const s = selection()
    if (!s.primary || !isChangeDirectoryObjectId(s.primary)) return null
    const path = changeDirectoryPathFromObjectId(s.primary)
    if (!path) return null
    const i = Number(s.staged)
    if (!debouncedQuery().trim()) {
      const dirRow = visibleRowById[i]().get(s.primary)
      if (dirRow?.kind === 'directory') {
        return dirRow.descendantIds.length ? { path, count: dirRow.descendantIds.length } : null
      }
    }
    const descendants = resolveSelectedChangeFilesDirect([s.primary], sides()[i], i === 1 ? 'staged' : 'unstaged')
    return descendants.length ? { path, count: descendants.length } : null
  })
  const primary = computed(() => {
    if (primaryDirectory()) return null
    const s = selection()
    if (s.primary.startsWith('file:')) {
      const hit = fileById()[Number(s.staged)].get(s.primary.slice(5))
      if (hit) return hit
    }
    return chosen()[0] ?? focus() ?? null
  })
  const files = () => (chosen().length ? chosen() : primary() ? [primary()!] : [])
  const selectedConflictFiles = computed(() => files().filter((f) => f.conflict))
  const hasSelectedUnresolved = computed(() => selectedConflictFiles().some((f) => f.conflictUnresolved))
  const hasSelectedResolved = computed(() => selectedConflictFiles().some((f) => !f.conflictUnresolved))

  const toggle = (row: ChangeTreeRow, index: number) => {
    const set = new Set(folded[index]())
    if (set.has(row.path)) set.delete(row.path)
    else set.add(row.path)
    persistFolded(index, set)
  }

  function select(staged: boolean, row: ChangeTreeRow, toggleMode: boolean, range: boolean, context: boolean) {
    const old = selection()
    const ids = old.staged === staged ? old.ids : []
    // 仅 Shift 连续范围选择才需要全量可见行 ID 列表，普通单击与 Ctrl 增减避免在万级列表上分配整表数组。
    const next = context
      ? selectChangeContext(ids, row.id)
      : selectChangeFile(
          range ? visible()[Number(staged)].map((r) => r.id) : [],
          ids,
          row.id,
          old.staged === staged ? old.anchor : null,
          { toggle: toggleMode, range }
        )
    selection.set({
      staged,
      ids: next.selectedIds,
      primary: next.selectedIds.includes(row.id) ? row.id : (next.selectedIds.at(-1) ?? ''),
      anchor: next.anchorId
    })
    desk.fileFocus.set('')
  }

  function menu(staged: boolean, row: ChangeTreeRow, point: { x: number; y: number }) {
    select(staged, row, false, false, true)
    const selectedFiles = files()
    const main = primary() ?? selectedFiles[0]
    if (main) {
      desk.context(
        {
          path: row.kind === 'directory' ? row.path : changeFilePath(main),
          directory: row.kind === 'directory',
          source: 'local-changes',
          files: [main, ...selectedFiles.filter((f) => f.id !== main.id)]
        },
        point
      )
    }
  }

  function discardSelected() {
    if (blocked()) return
    const selectedFiles = files()
    if (!selectedFiles.length) return
    const paths = changeFileOperationPaths(selectedFiles)
    if (!paths.length) return
    void desk.execute('lore_discard_workspace_files', {
      repositoryPath: desk.root(),
      paths,
      revision: snapshot()?.head ?? ''
    })
  }

  function group(staged: boolean) {
    const index = Number(staged)
    const sectionClosed = signal(false)
    const isTree = () => (staged ? stagedTree() : unstagedTree())
    let stableRows: ChangeTreeRow[] = []
    const rows = computed(() => {
      const next = staged ? visibleStaged() : visibleUnstaged()
      if (sameChangeTreeRows(stableRows, next)) return stableRows
      stableRows = next
      return next
    })
    const rowIndexById = computed(() => {
      const list = rows()
      const map = new Map<string, number>()
      for (let i = 0; i < list.length; i += 1) map.set(list[i].id, i)
      return map
    })
    const list = signal<ListRef | null>(null)
    // 仅在跨视图定向聚焦（如“在更改中查看”或冲突聚焦）时自动滚入视口；
    // 鼠标点击、多选、右击与刷新绝不自动移动滚动条。
    let lastFocusedId = ''
    effect(() => {
      const id = desk.fileFocus()
      if (!id || sectionClosed()) {
        if (!id) lastFocusedId = ''
        return
      }
      if (id === lastFocusedId) return
      const currentRows = rows()
      const i = currentRows.findIndex((row) => row.file?.id === id)
      if (i >= 0) {
        lastFocusedId = id
        list()?.scrollToIndex({ index: i, viewPosition: 0.5, animated: false })
      }
    })
    const prefix = staged ? 'staged' : 'unstaged'
    const directoryPaths = () => collectChangeDirectoryPaths(sides()[index])
    const selected = (id: string) =>
      selectedIdSet().size
        ? selection().staged === staged && selectedIdSet().has(id)
        : primary()?.staged === staged && id === changeFileObjectId(primary()!.id)
    return (
      <View class="flex-1" style={staged ? { borderTopWidth: 1, borderColor: token('border') } : undefined}>
        <View
          class="flex-row items-center"
          style={{
            height: 30,
            paddingHorizontal: 8,
            gap: 4,
            backgroundColor: token('subtle'),
            borderBottomWidth: 1,
            borderColor: token('border')
          }}
        >
          <Text style={{ fontSize: 11, color: token('muted-foreground') }}>{t(staged ? 'staged' : 'unstaged')}</Text>
          <Count value={sides()[index].length} />
          <View class="flex-1" />
          <If when={isTree()}>
            <Tool
              id={prefix + '-expand'}
              icon="chevrons-down"
              label={t('expandAllLocalChangeFolders')}
              height={20}
              width={22}
              size={12}
              outline
              onPress={() => {
                sectionClosed.set(false)
                persistFolded(index, new Set())
              }}
            />
            <Tool
              id={prefix + '-collapse'}
              icon="chevrons-up"
              label={t('collapseAllLocalChangeFolders')}
              height={20}
              width={22}
              size={12}
              outline
              onPress={() => persistFolded(index, directoryPaths())}
            />
          </If>
          <Tool
            id={prefix + '-tree'}
            icon="list-tree"
            label={t('treeView')}
            height={20}
            width={22}
            size={12}
            outline
            selected={isTree()}
            onPress={() => desk.save(staged ? { localStagedTree: true } : { localTree: true })}
          />
          <Tool
            id={prefix + '-flat'}
            icon="list"
            label={t('flatView')}
            height={20}
            width={22}
            size={12}
            outline
            selected={!isTree()}
            onPress={() => {
              // 切到平铺视图时把已选目录 ID 展开为规范文件对象 ID，防止平铺列表出现幽灵目录选区。
              if (selection().staged === staged && selection().ids.some(isChangeDirectoryObjectId)) {
                const expandedIds = files().map((f) => changeFileObjectId(f.id))
                selection.set({
                  staged,
                  ids: expandedIds,
                  primary: expandedIds[0] ?? '',
                  anchor: expandedIds[0] ?? null
                })
              }
              desk.save(staged ? { localStagedTree: false } : { localTree: false })
            }}
          />
          <View
            role="button"
            focusable
            testID={staged ? 'unstage-all' : 'stage-all'}
            accessibilityLabel={word(staged ? 'unstageAll' : 'stageAll')}
            disabled={blocked() || !sides()[index].length}
            onPress={() => void desk.stage(sides()[index], staged)}
            class="px-1 justify-center"
            style={{ height: 22, opacity: blocked() || !sides()[index].length ? 0.45 : 1, borderRadius: 3 }}
            hoverStyle={{ backgroundColor: token('hover') }}
            focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
          >
            <Text class="text-foreground" style={{ fontSize: 11 }}>
              {staged ? t('cancelAll') : word('stageAll')}
            </Text>
          </View>
        </View>
        <If when={Boolean(sides()[index].length && isTree())}>
          <View
            testID={prefix + '-group'}
            class="gap-1 px-2 flex-row items-center"
            role="button"
            focusable
            accessibilityState={{ expanded: !sectionClosed() }}
            accessibilityLabel={t(staged ? 'pendingCommit' : 'workspace')}
            onPress={() => sectionClosed.set(!sectionClosed())}
            style={{ height: 28, backgroundColor: token('panel') }}
            hoverStyle={{ backgroundColor: token('hover') }}
            focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
          >
            <Icon name={sectionClosed() ? 'chevron-right' : 'chevron-down'} size={12} />
            <Text class="text-foreground text-xs font-semibold">{t(staged ? 'pendingCommit' : 'workspace')}</Text>
            <Count value={sides()[index].length} />
          </View>
        </If>
        <If when={!sides()[index].length}>
          <Note text={word('noChangeFiles')} />
        </If>
        <List
          ref={(node) => {
            list.set(node)
          }}
          testID={staged ? 'staged' : 'unstaged'}
          each={isTree() && sectionClosed() ? [] : rows()}
          estimatedItemSize={36}
          keyExtractor={(r) => r.id}
          style={{ flex: 1 }}
          focusable
          onKeyDown={(e) => {
            if ((e.modifiers.control || e.modifiers.platform) && e.key.toLowerCase() === 'a') {
              const ids = rows().map((r) => r.id)
              selection.set({ staged, ids, primary: ids[0] ?? '', anchor: ids[0] ?? null })
              return
            }
            if (e.key === 'Delete' && selection().staged === staged && !blocked() && files().length) {
              discardSelected()
              return
            }
            if (e.key === 'Enter' && selection().staged === staged && !blocked() && chosen().length) {
              void desk.stage(chosen(), staged)
              return
            }
            const currentRows = rows()
            const i = rowIndexById().get(selection().primary) ?? -1
            if (isTree() && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && currentRows[i]?.kind === 'directory') {
              const dir = currentRows[i]
              const isCollapsed = folded[index]().has(dir.path)
              if ((e.key === 'ArrowLeft' && !isCollapsed) || (e.key === 'ArrowRight' && isCollapsed)) {
                toggle(dir, index)
              }
              return
            }
            const next =
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? currentRows.length - 1
                  : e.key === 'ArrowUp'
                    ? i - 1
                    : e.key === 'ArrowDown'
                      ? i + 1
                      : -1
            if (currentRows[next]) {
              select(staged, currentRows[next], false, e.modifiers.shift, false)
              list()?.scrollToIndex({ index: next, viewPosition: 0.5, animated: false })
            }
          }}
        >
          {(row) => {
            // 每行独立记录悬停对象 ID 与选中/折叠布尔派生，移动鼠标或上下切换只更新受影响的单元。
            const hoveredRowId = signal('')
            const isSelected = computed(() => selected(row().id))
            const isCollapsed = computed(() => row().kind === 'directory' && folded[index]().has(row().path))
            return (
              <View
                class="flex-row items-stretch"
                onMouseEnter={() => hoveredRowId.set(row().id)}
                onMouseLeave={() => hoveredRowId.set('')}
                style={{
                  position: 'relative',
                  height: row().kind === 'directory' ? 29 : 36,
                  borderBottomWidth: 1,
                  borderColor: token('lineSoft'),
                  backgroundColor: token(isSelected() ? 'accent' : 'background')
                }}
                hoverStyle={{ backgroundColor: token('hover') }}
              >
                {/* 主点击区完整铺满整行宽高（含左侧缩进与右侧留白），避免出现 hover 高亮但点击落空的死区；
                    目录折叠箭头和行尾 +/- 按钮作为独立兄弟浮层放置，确保点击/双击不冒泡给对象行。 */}
                <View
                  class="gap-2 flex-1 flex-row items-center"
                  role="button"
                  focusable
                  accessibilityLabel={row().path}
                  accessibilityState={
                    row().kind === 'directory'
                      ? { expanded: !isCollapsed(), selected: isSelected() }
                      : { selected: isSelected() }
                  }
                  testID={(staged ? 'staged-' : 'unstaged-') + row().path}
                  tooltip={<Hint text={row().path} />}
                  style={{
                    height: '100%',
                    paddingLeft: 12 + row().depth * 14 + (isTree() ? 15 : 0),
                    paddingRight: 31
                  }}
                  onContextMenu={(e) => menu(staged, row(), e.pagePosition)}
                  onPress={(e) => {
                    // 仅双击行执行暂存/取消暂存，避免键盘 Space 误触发写操作（Enter 已由 List onKeyDown 处理）。
                    if (e.clickCount === 2) {
                      if (!blocked())
                        void desk.stage(isSelected() && chosen().length ? chosen() : rowFiles(row()), staged)
                    } else select(staged, row(), e.modifiers.control || e.modifiers.platform, e.modifiers.shift, false)
                  }}
                >
                  <If
                    when={row().kind === 'directory'}
                    else={
                      <View class="gap-1 flex-row items-center">
                        <Icon name="file" tone={row().file?.conflictUnresolved ? 'destructive' : 'muted-foreground'} />
                        <Badge action={row().file?.status ?? 'modified'} />
                      </View>
                    }
                  >
                    <Icon name={isCollapsed() ? 'folder' : 'folder-open'} tone="muted-foreground" />
                  </If>
                  <View class="flex-1">
                    <Text
                      style={{
                        fontSize: 12,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                        color: token(row().kind === 'directory' ? 'soft' : 'foreground'),
                        fontWeight: row().kind === 'directory' ? '600' : '400'
                      }}
                    >
                      {isTree() ? row().name : pathName(row().name)}
                    </Text>
                    <If when={row().file?.previousPath || !isTree()}>
                      <Text
                        style={{
                          fontSize: 10,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis-start',
                          color: token('muted-foreground')
                        }}
                      >
                        {row().file?.previousPath ?? row().path}
                      </Text>
                    </If>
                  </View>
                  <If when={row().kind === 'directory'}>
                    <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{row().descendantIds.length}</Text>
                  </If>
                  <If when={row().kind === 'file' ? desk.locks().get(row().path) : undefined}>
                    {(lock) => <LockBadge id={'lock-' + row().path} ui={ui} lock={lock()} compact />}
                  </If>
                  <If when={row().file?.conflict}>
                    <Text
                      style={{
                        fontSize: 10,
                        paddingHorizontal: 4,
                        borderWidth: 1,
                        borderRadius: 3,
                        borderColor: token(row().file?.conflictUnresolved ? 'destructive' : 'success'),
                        color: token(row().file?.conflictUnresolved ? 'destructive' : 'success')
                      }}
                    >
                      {row().file?.conflictUnresolved ? ui.field('unresolved') : word('resolved')}
                    </Text>
                  </If>
                  <If when={row().file?.contentClassification?.kind === 'binary'}>
                    <Text
                      style={{
                        fontSize: 10,
                        paddingHorizontal: 4,
                        borderWidth: 1,
                        borderRadius: 3,
                        borderColor: token('border'),
                        color: token('muted-foreground')
                      }}
                    >
                      {t('binary')}
                    </Text>
                  </If>
                </View>
                <If when={row().kind === 'directory'}>
                  <View
                    style={{
                      position: 'absolute',
                      left: 12 + row().depth * 14,
                      top: 0,
                      bottom: 0,
                      width: 15,
                      justifyContent: 'center',
                      alignItems: 'center'
                    }}
                  >
                    <Tool
                      id={'fold-' + prefix + row().path}
                      icon={isCollapsed() ? 'chevron-right' : 'chevron-down'}
                      label={row().path}
                      expanded={!isCollapsed()}
                      size={11}
                      width={15}
                      onPress={() => toggle(row(), index)}
                    />
                  </View>
                </If>
                <If when={hoveredRowId() === row().id && !blocked()}>
                  <View
                    style={{
                      position: 'absolute',
                      right: 5,
                      top: 0,
                      bottom: 0,
                      width: 26,
                      alignItems: 'center',
                      justifyContent: 'center'
                    }}
                  >
                    <Tool
                      id={'stage-row-' + row().id}
                      icon={staged ? 'minus' : 'plus'}
                      label={command(staged ? 'lore_unstage' : 'lore_stage')}
                      size={13}
                      width={22}
                      height={22}
                      outline
                      onPress={() => void desk.stage(rowFiles(row()), staged)}
                    />
                  </View>
                </If>
              </View>
            )
          }}
        </List>
      </View>
    )
  }

  const sessionMessage = () => {
    const s = session()
    if (!s) return ''
    const refLabel = s.incomingRevision ? s.incomingRevision.slice(0, 8) : ''
    if (s.kind === 'merge') return refLabel ? `${word('finishMerge')} (${refLabel})` : word('finishMerge')
    if (s.kind === 'revert') return refLabel ? `${word('finishRevert')} (${refLabel})` : word('finishRevert')
    return refLabel ? `${word('finishPick')} (${refLabel})` : word('finishPick')
  }
  const currentDraft = () => desk.commitDraft()
  const message = () =>
    currentDraft().overridden ? currentDraft().message : session() ? sessionMessage() : currentDraft().message
  async function submit() {
    if (commitDisabled()) return
    const targetRoot = desk.root()
    const pushBranch =
      pushAfterCommit() && state().workspace?.branch && state().workspace?.remoteState !== 'local'
        ? state().workspace?.branch
        : undefined
    const result = await desk.run(
      {
        command: 'lore_commit',
        args: { repositoryPath: targetRoot, message: message().trim(), defaultIdentity: desk.options().identity }
      },
      true,
      targetRoot
    )
    if (!result || desk.error() || state().error || !pushBranch) return
    if (desk.root() !== targetRoot || desk.status()?.branch !== pushBranch || desk.status()?.conflict || desk.popup())
      return
    await desk.run({ command: 'lore_push', args: { repositoryPath: targetRoot, branch: pushBranch } }, true, targetRoot)
  }
  const commitDisabled = () =>
    !snapshot() ||
    !!desk.busy() ||
    !message().trim() ||
    !!unresolved() ||
    session()?.kind === 'unknown' ||
    (!session() && !sides()[1].length)

  function conflict(action: 'resolve' | 'mine' | 'theirs' | 'unresolve' | 'restart' | 'abort') {
    const c = session()
    if (!c || c.kind === 'unknown') return
    const selectedPaths = changeFileOperationPaths(selectedConflictFiles())
    const paths = action === 'abort' ? [] : selectedPaths
    if (action !== 'abort' && !paths.length) return
    // 只有重置与中止整场冲突会话需要确认；单文件标记已解决/采用己方/采用对方直接生效。
    if (action === 'abort' || action === 'restart') {
      void desk.execute(
        'lore_conflict_action',
        { repositoryPath: desk.root(), operation: c.kind, action, paths },
        action === 'abort' ? 'abortImpact' : 'restartImpact'
      )
      return
    }
    void desk.executeDirect('lore_conflict_action', { repositoryPath: desk.root(), operation: c.kind, action, paths })
  }

  const height = signal(500)
  const split = () => desk.options().stageSplit
  const commitHeight = () => Math.max(104, Math.min(240, desk.options().localChangesCommitMessageHeight ?? 108))
  const diffVisible = () => desk.options().localChangesDiffVisible !== false
  const totalConflictCount = () => conflictFiles().length + (session()?.linkConflicts?.length ?? 0)

  return (
    <Split
      ui={ui}
      hideRight={!diffVisible()}
      left={() => (
        <View class="flex-1">
          <View class="border-border flex-1 border-r">
            <View
              class="gap-2 flex-row items-center"
              style={{
                height: 40,
                paddingHorizontal: 10,
                backgroundColor: token('subtle'),
                borderBottomWidth: 1,
                borderColor: token('border')
              }}
            >
              <Filter ui={ui} id="filter-changes" label={t('filterPathsOrFiles')} value={query()} change={setQuery} />
              <If when={files().length > 1}>
                <Text style={{ fontSize: 10, color: token('muted-foreground') }}>
                  {ui.fmt('status.selectedObjectCount', { count: files().length })}
                </Text>
              </If>
              <Tool
                id="toggle-local-diff"
                label={t(diffVisible() ? 'hideDiffView' : 'showDiffView')}
                icon={diffVisible() ? 'panel-right-close' : 'panel-right-open'}
                size={13}
                selected={diffVisible()}
                outline
                onPress={() => desk.save({ localChangesDiffVisible: !diffVisible() })}
              />
              <Tool
                id="changes-refresh"
                label={t('refresh')}
                icon="refresh-cw"
                size={13}
                outline
                disabled={!!desk.busy() || desk.loading()}
                onPress={() => void desk.refresh()}
              />
            </View>

            <If when={session()}>
              {(activeSession) => (
                <View
                  class="px-3 py-2 gap-2"
                  style={{
                    backgroundColor: token(unresolved() ? 'orange' : 'green'),
                    borderBottomWidth: 1,
                    borderColor: token('border')
                  }}
                >
                  <View class="gap-2 flex-row items-center">
                    <Icon
                      name={unresolved() ? 'triangle-alert' : 'circle-check'}
                      size={14}
                      tone={unresolved() ? 'alert' : 'success'}
                    />
                    <Text class="text-foreground text-xs font-semibold flex-1">
                      {word(
                        activeSession().kind === 'unknown'
                          ? 'unknownConflict'
                          : unresolved()
                            ? 'conflicting'
                            : 'resolved'
                      ) + (totalConflictCount() ? ` (${unresolvedCount()}/${totalConflictCount()})` : '')}
                    </Text>
                  </View>
                  <Each of={activeSession().linkConflicts ?? []}>
                    {(link) => (
                      <View class="gap-1">
                        <Text class="text-foreground text-xs">{word('linksConflict') + ' · ' + link().linkPath}</Text>
                        <Each of={['mine', 'theirs'] as const}>
                          {(side) => (
                            <View class="gap-2 flex-row items-center">
                              <Text class="text-muted-foreground text-xs flex-1">
                                {link()[side()].branch + ' · ' + link()[side()].revision}
                              </Text>
                              <Action
                                id={'link-' + side()}
                                compact
                                label={word(side())}
                                disabled={!!desk.busy() || activeSession().kind !== 'merge'}
                                onPress={() =>
                                  void desk.executeDirect('lore_conflict_action', {
                                    repositoryPath: desk.root(),
                                    operation: 'merge',
                                    action: side(),
                                    paths: [link().linkPath]
                                  })
                                }
                              />
                            </View>
                          )}
                        </Each>
                      </View>
                    )}
                  </Each>
                  <View class="gap-1 flex-row" style={{ flexWrap: 'wrap' }}>
                    <If when={conflictFiles().length > 0}>
                      <Action
                        id="conflict-resolve"
                        compact
                        label={word('resolve')}
                        disabled={!!desk.busy() || activeSession().kind === 'unknown' || !hasSelectedUnresolved()}
                        onPress={() => conflict('resolve')}
                      />
                      <Action
                        id="conflict-mine"
                        compact
                        label={word('mine')}
                        disabled={!!desk.busy() || activeSession().kind === 'unknown' || !hasSelectedUnresolved()}
                        onPress={() => conflict('mine')}
                      />
                      <Action
                        id="conflict-theirs"
                        compact
                        label={word('theirs')}
                        disabled={!!desk.busy() || activeSession().kind === 'unknown' || !hasSelectedUnresolved()}
                        onPress={() => conflict('theirs')}
                      />
                      <Action
                        id="conflict-unresolve"
                        compact
                        label={word('unresolve')}
                        disabled={!!desk.busy() || activeSession().kind === 'unknown' || !hasSelectedResolved()}
                        onPress={() => conflict('unresolve')}
                      />
                      <Action
                        id="conflict-restart"
                        compact
                        label={word('restart')}
                        disabled={
                          !!desk.busy() || activeSession().kind === 'unknown' || !selectedConflictFiles().length
                        }
                        onPress={() => conflict('restart')}
                      />
                    </If>
                    <Action
                      id="conflict-abort"
                      compact
                      danger
                      label={word('abort')}
                      disabled={!!desk.busy() || activeSession().kind === 'unknown'}
                      onPress={() => conflict('abort')}
                    />
                  </View>
                </View>
              )}
            </If>

            <View class="flex-1" onLayout={(e) => height.set(e.bounds.size.height)}>
              <ResizablePanelGroup
                axis="vertical"
                style={{ flex: 1 }}
                handleThumbStyle={{ display: 'none' }}
                handleAccessibilityLabel={word('staged')}
              >
                <ResizablePanel
                  minSize={94}
                  size={Math.max(94, (height() - commitHeight()) * split())}
                  onResize={(e) => {
                    const available = Math.max(188, height() - commitHeight())
                    desk.resize({ stageSplit: Math.max(0.15, Math.min(0.85, e.size / available)) })
                  }}
                >
                  {group(false)}
                </ResizablePanel>
                <ResizablePanel minSize={94}>{group(true)}</ResizablePanel>
                <ResizablePanel
                  minSize={104}
                  maxSize={240}
                  size={commitHeight()}
                  onResize={(e) => desk.resize({ localChangesCommitMessageHeight: Math.round(e.size) })}
                >
                  <View
                    class="gap-2 flex-1 flex-row"
                    style={{
                      padding: 9,
                      borderTopWidth: 1,
                      borderColor: token('border'),
                      backgroundColor: token('subtle')
                    }}
                  >
                    <View style={{ width: desk.width() > 1480 ? 130 : 74, gap: 4, paddingTop: 5 }}>
                      <Text class="text-foreground text-xs font-semibold">{t('createRevision')}</Text>
                      <Text style={{ fontSize: 10, color: token('muted-foreground') }}>
                        {ui.count('nativeFileCount', sides()[1].length)}
                      </Text>
                    </View>
                    <View
                      class="flex-1"
                      style={{
                        backgroundColor: token('input'),
                        borderRadius: 4,
                        borderWidth: 1,
                        borderColor: token('border')
                      }}
                      hoverStyle={{ borderColor: token('focus') }}
                      focusWithinStyle={{ borderColor: token('focus') }}
                    >
                      <View class="flex-1">
                        <FieldInput
                          id="commit-message"
                          embedded
                          label={word('commitHint')}
                          multi
                          height={Math.max(44, commitHeight() - 56)}
                          value={message()}
                          set={(v) => {
                            // 用户一旦编辑（包括主动清空）便不再自动回填，保证默认冲突消息只是建议值。
                            desk.setCommitDraft({ message: v, overridden: true })
                          }}
                        />
                      </View>
                      <View
                        class="gap-2 px-1 flex-row items-center"
                        style={{ height: 32, borderTopWidth: 1, borderColor: token('lineSoft') }}
                      >
                        <View
                          role="button"
                          testID="commit-settings"
                          focusable
                          class="gap-1 flex-1 flex-row items-center"
                          accessibilityLabel={word('settings')}
                          tooltip={
                            <Hint
                              text={
                                desk.repositoryIdentity()
                                  ? `${desk.repositoryIdentity()} ${t('repository_2')}`
                                  : desk.options().identity
                                    ? `${desk.options().identity} ${t('clientDefault')}`
                                    : t('notConfiguredCannotCreateARevision')
                              }
                            />
                          }
                          onPress={() =>
                            desk.popup.set(
                              desk.repositoryIdentity()
                                ? { kind: 'tools', initial: 0 }
                                : { kind: 'settings', page: 'general' }
                            )
                          }
                        >
                          <Icon name="user-round" size={12} />
                          <Text style={{ fontSize: 11, numberOfLines: 1, color: token('soft'), flex: 1 }}>
                            {desk.repositoryIdentity() ||
                              desk.options().identity ||
                              t('notConfiguredCannotCreateARevision')}
                          </Text>
                        </View>
                        <Check
                          id="push-after-commit"
                          label={t('push')}
                          active={pushAfterCommit()}
                          disabled={!state().workspace?.branch || state().workspace?.remoteState === 'local'}
                          set={(value) => desk.save({ localChangesPushAfterCommit: value })}
                        />
                        <Action
                          id="commit"
                          compact
                          label={t('createRevision')}
                          onPress={() => void submit()}
                          disabled={commitDisabled()}
                          primary
                        />
                      </View>
                    </View>
                  </View>
                </ResizablePanel>
              </ResizablePanelGroup>
            </View>
          </View>
        </View>
      )}
      right={() => (
        <View class="flex-1">
          <If
            when={Boolean(primaryDirectory())}
            else={
              <If when={primary()} else={desk.loading() ? <View class="flex-1" /> : <Note text={word('noLocal')} />}>
                {(file) => (
                  <LocalDiff
                    ui={ui}
                    file={file()}
                    session={session() ?? null}
                    selectedCount={files().length}
                    menu={(anchor, align, targetFile) =>
                      desk.context(
                        { files: files(), path: changeFilePath(targetFile ?? file()), source: 'local-changes' },
                        anchor,
                        align
                      )
                    }
                  />
                )}
              </If>
            }
          >
            <View class="gap-2 p-6 flex-1 items-center justify-center">
              <Icon name="folder-open" size={28} tone="muted-foreground" />
              <Text class="text-foreground text-sm font-semibold">{primaryDirectory()?.path ?? ''}</Text>
              <Text class="text-muted-foreground text-xs">
                {ui.count('nativeFileCount', primaryDirectory()?.count ?? 0)}
              </Text>
            </View>
          </If>
        </View>
      )}
    />
  )
}

type LocalDiffPayload =
  | {
      kind: 'conflict'
      file: ChangeFile
      path: string
      content: string
    }
  | {
      kind: 'asset'
      file: ChangeFile
      path: string
      asset: AssetPairSnapshot
    }
  | {
      kind: 'text'
      file: ChangeFile
      path: string
      patch: string
      full: { value?: FullFileDiffSource; error?: string } | null
      head: string
    }
  | {
      kind: 'error'
      file: ChangeFile
      path: string
      inlineConflict: boolean
    }

function localDiffPayloadEquals(prev: LocalDiffPayload, next: LocalDiffPayload): boolean {
  if (prev === next) return true
  if (
    prev.kind !== next.kind ||
    prev.path !== next.path ||
    prev.file.staged !== next.file.staged ||
    prev.file.status !== next.file.status ||
    prev.file.previousPath !== next.file.previousPath
  ) {
    return false
  }
  if (prev.kind === 'conflict' && next.kind === 'conflict') return prev.content === next.content
  if (prev.kind === 'asset' && next.kind === 'asset') return assetPairEquals(prev.asset, next.asset)
  if (prev.kind === 'error' && next.kind === 'error') return prev.inlineConflict === next.inlineConflict
  if (prev.kind === 'text' && next.kind === 'text') {
    return (
      prev.head === next.head &&
      prev.patch === next.patch &&
      prev.full?.error === next.full?.error &&
      prev.full?.value?.oldText === next.full?.value?.oldText &&
      prev.full?.value?.newText === next.full?.value?.newText
    )
  }
  return false
}

function LocalDiff(p: {
  ui: UI
  file: ChangeFile
  session: ConflictSession | null
  selectedCount: number
  menu: (anchor?: MenuAnchor, align?: 'start' | 'end', targetFile?: ChangeFile) => void
}) {
  const { desk, gateway, word, t } = p.ui
  const changeMenuAnchor = signal<ViewRef | null>(null)
  const path = () => changeFilePath(p.file)
  const opts = () => desk.options()
  const ignoreEol = () => opts().ignoreWhitespaceEol ?? opts().ignoreWhitespace
  const ignoreInline = () => opts().ignoreWhitespaceInline ?? opts().ignoreWhitespace
  // 未解决文本冲突（包含 CSV/SVG）优先进入行内冲突解决器，与 Tauri WorkingTreeDiff 一致。
  const inlineConflict = () =>
    Boolean(
      p.file.conflict && p.file.conflictUnresolved && p.file.contentClassification?.kind !== 'binary' && p.session
    )
  const binary = () => !inlineConflict() && !shouldLoadRepositoryTextDiff(p.file, path(), opts().binaryDiff)

  const loadFullContentPair = async (
    file: ChangeFile,
    filePath: string,
    head: string,
    root: string
  ): Promise<FullFileDiffSource> => {
    const oldPath = file.previousPath ?? filePath
    if (file.status !== 'added' && !head) throw new Error('missing_head')
    return gateway.contentPair(
      root,
      file.status === 'added' ? null : { path: oldPath, revision: head },
      file.status === 'deleted' ? null : { path: filePath }
    )
  }

  // 将工作区文本、全文展开、二进制资产与冲突内容统一为一次原子快照加载；
  // 切换文件或刷新期间按仓库根保活上一份完整画面（标题、统计与内容同步），加载完成后再整体切换。
  const query = useRead<string, LocalDiffPayload>(
    () => {
      const isConflict = inlineConflict()
      const isBinary = binary()
      const o = opts()
      return JSON.stringify([
        desk.root(),
        path(),
        p.file.staged,
        p.file.status,
        p.file.previousPath ?? '',
        desk.status()?.head ?? '',
        desk.epoch(),
        isConflict,
        isBinary,
        isBinary ? o.binaryDiff : false,
        isBinary ? o.binaryLimit : 0,
        !isConflict && !isBinary ? Boolean(o.expandFullFile) : false,
        !isConflict && !isBinary && !o.expandFullFile ? o.contextLines : 0,
        !isConflict && !isBinary && !o.expandFullFile ? ignoreEol() : false,
        !isConflict && !isBinary && !o.expandFullFile ? ignoreInline() : false
      ])
    },
    async (_, active) => {
      const file = p.file
      const filePath = path()
      const root = desk.root()
      const head = desk.status()?.head ?? ''
      const o = opts()
      const isConflict = inlineConflict()
      const isBinary = binary()

      if (isConflict) {
        try {
          const content = await gateway.content(root, filePath)
          return { kind: 'conflict', file, path: filePath, content }
        } catch (err) {
          if (err instanceof SupersededTaskError) throw err
          return { kind: 'error', file, path: filePath, inlineConflict: true }
        }
      }

      const loadAsset = async (): Promise<LocalDiffPayload> => {
        const before =
          file.status !== 'added' && head ? { path: file.previousPath ?? filePath, revision: head } : undefined
        const after = file.status === 'deleted' ? undefined : { path: filePath }
        const asset = await loadAssetPair(p.ui, before, after, false, active)
        return { kind: 'asset', file, path: filePath, asset }
      }

      if (isBinary) return loadAsset()

      const loadFull = () => loadFullContentPair(file, filePath, head, root)

      if (o.expandFullFile && file.contentClassification?.kind === 'text') {
        try {
          const full = await loadFull()
          return { kind: 'text', file, path: filePath, patch: '', full: { value: full }, head }
        } catch (err) {
          if (err instanceof SupersededTaskError) throw err
          try {
            const patchRes = await gateway.patch(root, file, o.contextLines, ignoreEol(), ignoreInline())
            if (patchRes?.contentClassification?.kind === 'binary') return loadAsset()
            return {
              kind: 'text',
              file,
              path: filePath,
              patch: patchRes?.patch ?? '',
              full: { error: formatExpandFullFileError(p.ui, err) },
              head
            }
          } catch (patchErr) {
            if (patchErr instanceof SupersededTaskError) throw patchErr
            return { kind: 'error', file, path: filePath, inlineConflict: false }
          }
        }
      }

      try {
        const patchRes = await gateway.patch(root, file, o.contextLines, ignoreEol(), ignoreInline())
        if (patchRes?.contentClassification?.kind === 'binary') return loadAsset()
        if (o.expandFullFile) {
          try {
            const full = await loadFull()
            return {
              kind: 'text',
              file,
              path: filePath,
              patch: patchRes?.patch ?? '',
              full: { value: full },
              head
            }
          } catch (err) {
            if (err instanceof SupersededTaskError) throw err
            return {
              kind: 'text',
              file,
              path: filePath,
              patch: patchRes?.patch ?? '',
              full: { error: formatExpandFullFileError(p.ui, err) },
              head
            }
          }
        }
        return { kind: 'text', file, path: filePath, patch: patchRes?.patch ?? '', full: null, head }
      } catch (err) {
        if (err instanceof SupersededTaskError) throw err
        return { kind: 'error', file, path: filePath, inlineConflict: false }
      }
    },
    {
      keepPreviousKey: () => desk.root(),
      equals: localDiffPayloadEquals
    }
  )

  const shown = computed(() => query.value() ?? null)
  const statsKey = computed(() => {
    const cur = shown()
    return cur ? JSON.stringify([desk.root(), cur.path, cur.file.staged]) : ''
  })
  const diffStats = signal<{ key: string; stats: { additions: number; deletions: number } } | null>(null)
  const navHandle = signal<TextPatchNavigationHandle | null>(null)
  const markdownRendered = signal(false)
  const markdownShowing = signal(false)
  const isMarkdown = computed(() => {
    const cur = shown()
    return Boolean(cur && cur.kind === 'text' && isMarkdownFilePath(cur.path))
  })
  const showHunkNav = computed(() => shown()?.kind === 'text' && !markdownShowing())
  const counts = computed(() => {
    const cur = shown()
    if (!cur || cur.kind !== 'text') return null
    const live = diffStats()
    if (live && live.key === statsKey()) return live.stats
    return cur.patch ? countUnifiedDiffPatchLines(cur.patch) : null
  })

  return (
    <If when={shown()} else={<View class="flex-1" />}>
      {(current) => (
        <View class="flex-1">
          <View
            class="gap-2 px-3 flex-row items-center"
            style={{ height: 52, backgroundColor: token('panel'), borderBottomWidth: 1, borderColor: token('border') }}
          >
            <Tool
              id="change-actions"
              label={word('actions')}
              icon="file"
              outline
              bind={(r) => changeMenuAnchor.set(r)}
              onPress={() => p.menu(changeMenuAnchor() ?? undefined, undefined, current().file)}
            />
            <View class="flex-1" onContextMenu={(e) => p.menu(e.pagePosition, undefined, current().file)}>
              <View class="gap-1.5 flex-row items-center">
                <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1, userSelect: 'text' }}>
                  {pathName(current().path)}
                </Text>
                <If when={desk.locks().get(current().path)}>
                  {(lock) => <LockBadge id="local-diff-lock-badge" ui={p.ui} lock={lock()} compact />}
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
                {current().path +
                  ' · ' +
                  t(label[current().file.status]) +
                  (p.selectedCount > 1
                    ? ` · ${p.ui.fmt('status.selectedObjectCount', { count: p.selectedCount })}`
                    : '')}
              </Text>
            </View>
            <If when={counts()}>
              {(v) => (
                <View class="gap-1 flex-row">
                  <Text style={{ fontSize: 10, color: token('plusInk') }}>{'+' + v().additions}</Text>
                  <Text style={{ fontSize: 10, color: token('minusInk') }}>{'−' + v().deletions}</Text>
                </View>
              )}
            </If>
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
            <If when={showHunkNav()}>
              <DiffHunkNavigator ui={p.ui} handle={navHandle()} />
            </If>
            <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{word('workspaceDiff')}</Text>
            <If when={current().kind !== 'conflict'}>
              <DiffControls ui={p.ui} workspace showTextLayoutOptions={current().kind === 'text'} />
            </If>
            <Reveal ui={p.ui} />
          </View>

          <If when={current().kind === 'conflict'}>
            <ConflictView
              ui={p.ui}
              content={(current() as Extract<LocalDiffPayload, { kind: 'conflict' }>).content}
              filePath={current().path}
              disabled={!!desk.busy() || query.fetching()}
              onResolved={({ expectedContent, resolvedContent }) => {
                if (!p.session) return
                void desk.run(
                  {
                    command: 'lore_write_conflict_resolution',
                    args: {
                      repositoryPath: desk.root(),
                      path: current().path,
                      expectedSession: p.session,
                      expectedContent,
                      content: resolvedContent
                    }
                  },
                  true
                )
              }}
            />
          </If>

          <If when={current().kind === 'error'}>
            <Note text={word('unavailable')} />
          </If>

          <If when={current().kind === 'asset'}>
            <AssetComparison ui={p.ui} preloaded={(current() as Extract<LocalDiffPayload, { kind: 'asset' }>).asset} />
          </If>

          <If when={current().kind === 'text'}>
            <TextPatch
              ui={p.ui}
              path={current().path}
              contextKey={JSON.stringify([
                (current() as Extract<LocalDiffPayload, { kind: 'text' }>).head,
                current().file.staged,
                current().file.status
              ])}
              patch={(current() as Extract<LocalDiffPayload, { kind: 'text' }>).patch}
              watchEpoch
              preloadedFull={(current() as Extract<LocalDiffPayload, { kind: 'text' }>).full}
              loadFullFiles={() => {
                const cur = current()
                if (cur.kind !== 'text') return Promise.reject(new SupersededTaskError())
                return loadFullContentPair(cur.file, cur.path, cur.head, desk.root())
              }}
              singleSided={current().file.status === 'added' || current().file.status === 'deleted'}
              markdownRendered={markdownRendered()}
              onMarkdownShowingChange={(showing) => markdownShowing.set(showing)}
              diffAction={
                current().file.status === 'added'
                  ? 'added'
                  : current().file.status === 'deleted'
                    ? 'deleted'
                    : undefined
              }
              onStats={(s) => diffStats.set({ key: statsKey(), stats: s })}
              onNavigationReady={(handle) => navHandle.set(handle)}
            />
          </If>
        </View>
      )}
    </If>
  )
}
