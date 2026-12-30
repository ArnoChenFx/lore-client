import { List, effect, type ListRef, type ViewRef, View, Scroll, Text, computed, signal, token } from 'nsh'
import { Clipboard } from 'nsh'
import { ResizablePanel, ResizablePanelGroup, TextView } from 'nsh/base'

import type { MenuAnchor } from '../app/desk'
import { Reveal } from '../app/Workspace'
import { canReadPatch } from '../features/native-reader'
import { nativeTimestamp, pathName } from '../features/native-reader/layout'
import { Choice } from '../settings/Shared'
import {
  formatBytes,
  buildSidebarPathTree,
  selectChangeContext,
  selectChangeFile,
  type SidebarPathTreeNode,
  countUnifiedDiffPatchLines,
  parseCommitIdentity,
  shouldDisplayRevisionAuthorEmail
} from '../shared/portable'
import type { NativeReaderChange, NativeReaderFile, NativeReaderPreferences } from '../types'
import { Author } from '../ui/Author'
import { DiffControls } from '../ui/controls'
import { Badge, Count, Icon, Filter, Tool } from '../ui/Surface'
import { Action, Hint, Note, reason, type UI, type Label } from '../ui/ui'
import {
  AssetComparison,
  DiffHunkNavigator,
  TextPatch,
  type FullFileDiffSource,
  type TextPatchNavigationHandle
} from './Preview'

const tabs = {
  overview: 'overview',
  changes: 'changes',
  files: 'fileTree'
} as const satisfies Record<NativeReaderPreferences['inspector'], Label>

function Overview(props: { ui: UI }) {
  const ui = props.ui
  const { state, controller, t } = ui
  const entry = computed(() => state().revision)
  const authorParts = computed(() => {
    const identity = entry()?.authorIdentity ?? ''
    const parsed = parseCommitIdentity(identity)
    const name = ui.desk.authorNames().get(identity) ?? parsed.name
    const displayName = name || parsed.email || identity || t('unknownAuthor')
    const displayEmail = shouldDisplayRevisionAuthorEmail(displayName, parsed.email) ? parsed.email : undefined
    return { name: displayName, email: displayEmail }
  })
  const date = () =>
    entry()?.committedAt == null ? '—' : new Date(entry()!.committedAt!).toLocaleString(ui.language())
  const tags = () =>
    state()
      .workspace?.tags.filter((tag) => tag.revision === entry()?.revision)
      .map((tag) => tag.name)
      .join(', ') ?? ''
  const pointers = () =>
    state()
      .workspace?.branches.filter((b) => !b.archived && b.latest === entry()?.revision)
      .map((b) => b.name)
      .join(', ') ?? ''
  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ padding: 16, gap: 10 }}>
      <Text class="text-muted-foreground text-xs">{t('revision')}</Text>
      <Text class="text-foreground text-sm" style={{ userSelect: 'text' }}>
        {entry()?.revision ?? ''}
      </Text>
      <Text class="text-muted-foreground text-xs">{t('nativeMessage')}</Text>
      <Text class="text-foreground text-sm" style={{ userSelect: 'text' }}>
        {entry()?.message || t('nativeNoMessage')}
      </Text>
      <Text class="text-muted-foreground text-xs">{t('author')}</Text>
      <View class="gap-2 flex-row items-center">
        <Author detail identity={entry()?.authorIdentity ?? ''} online={state().workspace?.remoteState === 'online'} />
        <View class="flex-1" style={{ minWidth: 0, gap: 1 }}>
          <Text class="text-foreground text-sm" style={{ userSelect: 'text' }}>
            {authorParts().name}
          </Text>
          <If when={authorParts().email}>
            {(email) => (
              <Text class="text-muted-foreground text-xs" style={{ userSelect: 'text' }}>
                {email()}
              </Text>
            )}
          </If>
        </View>
      </View>
      <Text class="text-muted-foreground text-xs">{date()}</Text>
      <If when={pointers()}>
        <Text class="text-muted-foreground text-xs">{t('branch')}</Text>
        <Text class="text-foreground text-sm">{pointers()}</Text>
      </If>
      <If when={tags()}>
        <Text class="text-muted-foreground text-xs">{t('tags')}</Text>
        <Text class="text-foreground text-sm">{tags()}</Text>
      </If>
      <Text class="text-muted-foreground text-xs">{t('nativeParent')}</Text>
      <If when={entry()?.parentIds.length === 0}>
        <Text class="text-foreground text-sm">{t('nativeRoot')}</Text>
      </If>
      <Each of={entry()?.parentIds ?? []}>
        {(id) => (
          <View class="flex-row">
            <Action
              id={'parent-' + id()}
              label={id().slice(0, 12)}
              hint={id()}
              onPress={() => void controller.browse(id())}
            />
          </View>
        )}
      </Each>
    </Scroll>
  )
}

/** 变更与完整文件树共用同一个虚拟列表。多选和主要路径在目录折叠、视图切换时保持独立。
 * 只有可见项参与 Shift 范围选择。进入完整文件树前记录定位目标，不在中间的空列表上做回退。
 */
function FileList(p: { ui: UI; items: NativeReaderFile[]; changes?: boolean }) {
  const { desk, state, t, controller } = p.ui
  const tree = computed(() => !p.changes || state().prefs.tree)
  const revId = computed(() => state().revision?.revision)
  const compareParentIndex = computed(() => state().compareParentIndex)
  const selectedChangePath = computed(() => state().selection?.path)
  const changesByPath = computed(() => new Map((state().changes ?? []).map((c) => [c.path, c])))
  const collapsed = signal(new Set<string>())
  const filter = signal('')
  const visibleFiles = computed(() => {
    const q = filter().trim().toLowerCase()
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
  const projection = computed(() => {
    const rows: Row[] = [],
      folders: string[] = []
    const folded = collapsed()
    function walk(nodes: SidebarPathTreeNode<NativeReaderFile>[], depth: number, visible: boolean) {
      for (const node of nodes) {
        if (node.kind === 'folder') {
          folders.push(node.path)
          if (visible) rows.push({ id: 'dir:' + node.path, name: node.name, path: node.path, folder: true, depth })
          walk(node.children, depth + 1, visible && !folded.has(node.path))
        } else if (visible)
          rows.push({ id: 'file:' + node.id, name: node.name, depth, folder: false, path: node.id, file: node.item })
      }
    }
    if (tree()) walk(treeData(), 0, true)
    else
      for (const file of visibleFiles())
        rows.push({ id: 'file:' + file.path, name: file.path, path: file.path, folder: false, file, depth: 0 })
    return { folders, rows, paths: rows.filter((row) => !row.folder).map((row) => row.path) }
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
        revision: state().revision ?? undefined,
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
        class="flex-row items-center"
        style={{
          height: 36,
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
            onPress={() => collapsed.set(new Set(projection().folders))}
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
          change={(v) => filter.set(v)}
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
        {(row) => (
          <View
            class="gap-1 px-2 flex-row items-center"
            role="button"
            focusable
            testID={(row().folder ? 'dir-' : 'file-') + row().path}
            accessibilityLabel={row().path}
            accessibilityState={
              row().folder ? { expanded: !collapsed().has(row().path) } : { selected: chosen().has(row().path) }
            }
            tooltip={<Hint text={row().path} />}
            style={{
              paddingLeft: 8 + row().depth * 13,
              height: row().folder ? 28 : 36,
              borderBottomWidth: 1,
              borderColor: token('border'),
              backgroundColor: token(!row().folder && chosen().has(row().path) ? 'accent' : 'background')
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
                      revision: state().revision ?? undefined,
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
                        fontWeight: chosen().has(row().path) ? '600' : '400',
                        color: token(chosen().has(row().path) ? 'foreground' : 'soft'),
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
                        {(row().file as NativeReaderChange).sourcePath
                          ? (row().file as NativeReaderChange).sourcePath + ' → ' + row().path
                          : row().path}
                      </Text>
                    </If>
                  </View>
                  <If when={!p.changes ? row().file : undefined}>
                    {(file) => (
                      <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{formatBytes(file().size)}</Text>
                    )}
                  </If>
                </View>
              }
            >
              <Icon
                name={collapsed().has(row().path) ? 'chevron-right' : 'chevron-down'}
                size={11}
                tone="muted-foreground"
              />
              <Icon name={collapsed().has(row().path) ? 'folder' : 'folder-open'} size={13} tone="muted-foreground" />
              <Text style={{ flex: 1, fontSize: 11, color: token('soft'), fontWeight: '600', numberOfLines: 1 }}>
                {row().name}
              </Text>
              <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{totals().get(row().path) ?? 0}</Text>
            </If>
          </View>
        )}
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

function Files(props: { ui: UI }) {
  const { state, t, word } = props.ui
  return (
    <If
      when={state().files}
      else={
        <Note
          text={state().busy === 'files' ? word('loading') : state().error ? word('unavailable') : t('nativeNoFiles')}
        />
      }
    >
      {(files) => (
        <If when={files().length} else={<Note text={t('nativeNoFiles')} />}>
          <FileList ui={props.ui} items={files()} />
        </If>
      )}
    </If>
  )
}

function Patch(props: { ui: UI }) {
  const ui = props.ui
  const { state, t, gateway, desk } = ui
  const selected = computed(() => state().selection)
  const patch = computed(() => state().patch)
  const compareParent = computed(() => {
    const rev = state().revision
    return rev ? (rev.parentIds[state().compareParentIndex] ?? rev.parentIds[0]) : undefined
  })
  const diffFileAnchor = signal<ViewRef | null>(null)
  const statsKey = computed(() =>
    JSON.stringify([state().revision?.revision ?? '', compareParent() ?? '', selected()?.path ?? ''])
  )
  const liveStats = signal<{ key: string; stats: { additions: number; deletions: number } } | null>(null)
  const navHandle = signal<TextPatchNavigationHandle | null>(null)
  const parallelExpandText = computed(() =>
    Boolean(
      ui.desk.options().expandFullFile &&
      selected() &&
      selected()!.contentClassification.kind === 'text' &&
      canReadPatch(selected()!, ui.desk.options().binaryDiff) &&
      !patch()?.binary
    )
  )
  const showHunkNav = computed(() =>
    Boolean(
      parallelExpandText() ||
      (selected() && canReadPatch(selected()!, ui.desk.options().binaryDiff) && !patch()?.binary && patch()?.patch)
    )
  )
  // 只有正文返回后才计算增删，列表阶段不把未知数字显示成零；切换文件时立即淘汰旧统计。
  const stats = computed(() => {
    const live = liveStats()
    if (live && live.key === statsKey()) return live.stats
    const data = patch()
    if (!data || data.binary || !data.patch) return null
    return countUnifiedDiffPatchLines(data.patch)
  })
  async function loadFullFiles(): Promise<FullFileDiffSource> {
    const file = selected()
    const rev = state().revision
    const root = desk.root()
    if (!file || !rev || !root) throw new Error('missing_revision')
    const parent = compareParent()
    return gateway.contentPair(
      root,
      file.action === 'add' || !parent ? null : { path: file.sourcePath ?? file.path, revision: parent },
      file.action === 'delete' ? null : { path: file.path, revision: rev.revision }
    )
  }
  return (
    <View class="flex-1">
      <View
        class="gap-1 flex-row items-center"
        style={{
          height: 50,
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
          tooltip={<Hint text={selected()?.path ?? ''} />}
          onPress={() => {
            const file = selected()
            if (file)
              ui.desk.context(
                {
                  path: file.path,
                  revisionPaths:
                    ui.desk.revisionSelection()?.primary === file.path
                      ? ui.desk.revisionSelection()?.paths
                      : [file.path],
                  revision: state().revision ?? undefined,
                  source: 'revision-changes'
                },
                diffFileAnchor() ?? undefined
              )
          }}
        >
          <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
            {pathName(selected()?.path ?? '')}
          </Text>
          <Text
            style={{ fontSize: 10, color: token('muted-foreground'), numberOfLines: 1, textOverflow: 'ellipsis-start' }}
          >
            {selected()?.path ?? ''}
          </Text>
        </View>
        <If when={showHunkNav()}>
          <DiffHunkNavigator ui={ui} handle={navHandle()} />
        </If>
        <DiffControls
          ui={ui}
          showTextLayoutOptions={Boolean(
            selected() && canReadPatch(selected()!, ui.desk.options().binaryDiff) && !patch()?.binary
          )}
        />
        <If when={stats()}>
          {(s) => (
            <View class="gap-1 flex-row">
              <Text style={{ fontSize: 10, color: token('plusInk') }}>{'+' + s().additions}</Text>
              <Text style={{ fontSize: 10, color: token('minusInk') }}>{'−' + s().deletions}</Text>
            </View>
          )}
        </If>
      </View>
      <If when={selected()?.sourcePath}>
        {(path) => (
          <Text class="text-muted-foreground text-xs px-3 py-1" style={{ userSelect: 'text' }}>
            {path() + ' → ' + selected()?.path}
          </Text>
        )}
      </If>
      <If when={selected() && (!canReadPatch(selected()!, ui.desk.options().binaryDiff) || patch()?.binary)}>
        <AssetComparison
          ui={ui}
          before={
            selected()?.action !== 'add' && compareParent()
              ? { path: selected()?.sourcePath ?? selected()?.path ?? '', revision: compareParent() }
              : undefined
          }
          after={
            selected()?.action === 'delete'
              ? undefined
              : { path: selected()?.path ?? '', revision: state().revision?.revision }
          }
        />
      </If>
      <If when={!parallelExpandText() && state().busy === 'diff' && !patch()}>
        <Note text={t('nativePendingDiff')} />
      </If>
      <If when={!parallelExpandText() && !patch() && state().busy !== 'diff' ? state().error : null}>
        {(err) => <Note text={ui.fmt('status.nativeFailure', { reason: t(reason(err())), code: err() })} />}
      </If>
      <If when={!parallelExpandText() && patch() && !patch()?.binary && !patch()?.patch}>
        <Note text={t('nativeEmptyPatch')} />
      </If>
      <If
        when={
          parallelExpandText() ||
          Boolean(selected() && canReadPatch(selected()!, ui.desk.options().binaryDiff) && patch()?.patch)
        }
      >
        <TextPatch
          ui={ui}
          patch={patch()?.patch ?? ''}
          patchLoading={state().busy === 'diff' && !patch()}
          path={selected()?.path}
          contextKey={JSON.stringify([state().revision?.revision ?? '', compareParent() ?? ''])}
          loadFullFiles={loadFullFiles}
          onStats={(s) => liveStats.set({ key: statsKey(), stats: s })}
          onNavigationReady={(handle) => navHandle.set(handle)}
        />
      </If>
    </View>
  )
}

function Changes(props: { ui: UI }) {
  const ui = props.ui
  const { state, t, controller, desk, word } = ui
  const files = computed(() => state().changes)
  const diffVisible = () => desk.options().revisionChangesDiffVisible !== false
  return (
    <If
      when={files()}
      else={
        <Note
          text={
            state().busy === 'changes' ? word('loading') : state().error ? word('unavailable') : t('nativeNoChanges')
          }
        />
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
              <FileList ui={ui} items={changes()} changes />
            </ResizablePanel>
            <ResizablePanel minSize={178} visible={diffVisible()}>
              <If when={diffVisible() && state().selection}>
                <Patch ui={ui} />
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
  const entry = computed(() => state().revision)
  const inspectorTab = computed(() => state().prefs.inspector)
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
  const inspectorTabs = ['overview', 'changes', 'files'] as const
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
  const showOverview = () => void controller.inspector(inspectorTab() === 'overview' ? 'changes' : 'overview')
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
          role="button"
          focusable
          accessibilityLabel={t('overview')}
          tooltip={
            <Hint text={authorParts().email ? `${authorParts().name} <${authorParts().email}>` : authorParts().name} />
          }
          onPress={showOverview}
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
              <If when={state().prefs.inspector === 'changes'}>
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
                    <If when={id() === 'changes' && state().changes}>
                      <Count value={state().changes?.length ?? 0} />
                    </If>
                  </View>
                )}
              </Each>
            </View>
            <If when={revision().parentIds.length > 1 && state().prefs.inspector === 'changes'}>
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
                    value={String(state().compareParentIndex)}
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
            <If when={state().prefs.inspector === 'overview'}>
              <Overview ui={ui} />
            </If>
            <If when={state().prefs.inspector === 'changes'}>
              <Changes ui={ui} />
            </If>
            <If when={state().prefs.inspector === 'files'}>
              <Files ui={ui} />
            </If>
          </View>
        )}
      </If>
    </View>
  )
}
