import { List, effect, type ListRef, View, Scroll, Text, computed, signal, token } from 'nsh'
import { DiffView, ResizablePanel, ResizablePanelGroup } from 'nsh/base'

import { canReadPatch } from '../src/features/native-reader'
import {
  formatBytes,
  buildSidebarPathTree,
  selectChangeContext,
  selectChangeFile,
  type SidebarPathTreeNode,
  countUnifiedDiffLines,
  parseUnifiedDiff
} from '../src/shared/portable'
import type { NativeReaderChange, NativeReaderFile, NativeReaderPreferences } from '../src/types'
import { Author } from './Author'
import { AssetComparison } from './Preview'
import { Action, Hint, Note, type UI, type Label } from './ui'

const actionLabels = {
  add: 'nativeAdded',
  modify: 'nativeModified',
  delete: 'nativeDeleted',
  copy: 'nativeCopied',
  move: 'nativeMoved'
} as const
const tabs = {
  overview: 'overview',
  changes: 'changes',
  files: 'fileTree'
} as const satisfies Record<NativeReaderPreferences['inspector'], Label>

function Overview(props: { ui: UI }) {
  const ui = props.ui
  const { state, controller, t } = ui
  const entry = computed(() => state().revision)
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
        <Text class="text-foreground text-sm" style={{ userSelect: 'text', flex: 1 }}>
          {ui.desk.authorNames().get(entry()?.authorIdentity ?? '') ?? (entry()?.authorIdentity || t('unknownAuthor'))}
        </Text>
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
  const tree = () => !p.changes || state().prefs.tree
  const collapsed = signal(new Set<string>())
  const list = signal<ListRef | null>(null)
  const key = () => JSON.stringify([desk.root(), state().revision?.revision, p.changes ? 'changes' : 'files'])
  const selected = computed(() => {
    const saved = desk.revisionSelection()
    if (saved?.key === key()) return saved
    const path = p.changes ? state().selection?.path : undefined
    return { key: key(), paths: path ? [path] : [], primary: path ?? '', anchor: path ?? null }
  })
  const chosen = computed(() => new Set(selected().paths))
  const byPath = computed(() => new Map(p.items.map((f) => [f.path, f])))
  const primary = computed(() => byPath().get(selected().primary))
  const treeData = computed(() =>
    tree()
      ? buildSidebarPathTree(
          p.items,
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
      for (const file of p.items)
        rows.push({ id: 'file:' + file.path, name: file.path, path: file.path, folder: false, file, depth: 0 })
    return { folders, rows, paths: rows.filter((row) => !row.folder).map((row) => row.path) }
  })
  effect(() => {
    const id = selected().primary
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
  function menu(path: string) {
    const selection = selectChangeContext(selected().paths, path)
    const paths = selection.selectedIds.filter((id) => byPath().has(id))
    update(paths, path, path)
    desk.context({ path, revisionPaths: paths, revision: state().revision ?? undefined })
  }
  function pick(path: string, toggle: boolean, range: boolean) {
    const old = selected()
    const next = selectChangeFile(projection().paths, old.paths, path, old.anchor, { toggle, range })
    update(next.selectedIds, next.selectedIds.includes(path) ? path : (next.selectedIds.at(-1) ?? ''), next.anchorId)
  }
  return (
    <View class="flex-1">
      <If when={tree()}>
        <View class="px-2 gap-2 flex-row items-center" style={{ height: 38 }}>
          <Action id="expand-tree" label="⊞" hint={t('expandAllFolders')} onPress={() => collapsed.set(new Set())} />
          <Action
            id="collapse-tree"
            label="⊟"
            hint={t('collapseAllFolders')}
            onPress={() => collapsed.set(new Set(projection().folders))}
          />
        </View>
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
              paddingLeft: 9 + row().depth * 14,
              height: 30,
              borderWidth: 1,
              borderColor: 'transparent',
              backgroundColor: token(!row().folder && chosen().has(row().path) ? 'accent' : 'background')
            }}
            focusVisibleStyle={{ borderColor: token('focus') }}
            hoverStyle={{ backgroundColor: token('hover') }}
            onContextMenu={() => {
              if (!row().folder) menu(row().path)
            }}
            onPress={(e) => {
              if (row().folder) toggle(row().path)
              else pick(row().path, e.modifiers.control || e.modifiers.platform, e.modifiers.shift)
            }}
          >
            <If when={row().folder}>
              <Text class="text-muted-foreground text-xs">{collapsed().has(row().path) ? '▸' : '▾'}</Text>
            </If>
            <If when={p.changes && row().file}>
              {(file) => (
                <Text class="text-muted-foreground text-xs" style={{ width: tree() ? 42 : 57, numberOfLines: 1 }}>
                  {t(actionLabels[(file() as NativeReaderChange).action])}
                </Text>
              )}
            </If>
            <Text class="text-foreground text-xs" style={{ flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {row().name}
            </Text>
          </View>
        )}
      </List>
      <If when={primary()}>
        {(file) => (
          <View class="border-border gap-2 p-2 border-t">
            <If when={!p.changes}>
              <Text class="text-foreground text-xs" style={{ userSelect: 'text', numberOfLines: 2 }}>
                {file().path + ' · ' + formatBytes(file().size)}
              </Text>
            </If>
            <View class="gap-2 flex-row items-center">
              <Action id="tree-file-actions" label={p.ui.word('actions')} onPress={() => menu(file().path)} />
              <Text class="text-muted-foreground text-xs">{p.ui.count('nativeFileCount', chosen().size)}</Text>
            </View>
          </View>
        )}
      </If>
    </View>
  )
}

function Files(props: { ui: UI }) {
  return (
    <If when={props.ui.state().files}>
      {(files) => (
        <If when={files().length} else={<Note text={props.ui.t('nativeNoFiles')} />}>
          <FileList ui={props.ui} items={files()} />
        </If>
      )}
    </If>
  )
}

function Patch(props: { ui: UI }) {
  const ui = props.ui
  const { state, t, controller } = ui
  const selected = computed(() => state().selection)
  const patch = computed(() => state().patch)
  // 只有正文返回后才计算增删，列表阶段不把未知数字显示成零。
  const stats = computed(() => {
    const data = patch()
    if (!data || data.binary || !data.patch) return null
    return countUnifiedDiffLines(parseUnifiedDiff(data.patch))
  })
  return (
    <View class="flex-1">
      <View class="border-border px-3 gap-2 bg-card flex-row items-center border-b" style={{ height: 44 }}>
        <Text
          class="text-foreground text-xs"
          style={{ numberOfLines: 1, textOverflow: 'ellipsis', flex: 1 }}
          tooltip={<Hint text={selected()?.path ?? ''} />}
        >
          {selected()?.path ?? ''}
        </Text>
        <If when={stats()}>
          {(counts) => (
            <Text class="text-muted-foreground text-xs">{'+' + counts().additions + '  −' + counts().deletions}</Text>
          )}
        </If>
        <Text class="text-muted-foreground text-xs">{formatBytes(selected()?.size ?? 0)}</Text>
        <Action
          id="diff-layout"
          label={t(state().prefs.split ? 'diffStyleUnified' : 'diffStyleSplit')}
          onPress={() => controller.configure({ split: !state().prefs.split })}
        />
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
            selected()?.action !== 'add' && state().revision?.parentIds[0]
              ? { path: selected()?.sourcePath ?? selected()?.path ?? '', revision: state().revision?.parentIds[0] }
              : undefined
          }
          after={
            selected()?.action === 'delete'
              ? undefined
              : { path: selected()?.path ?? '', revision: state().revision?.revision }
          }
        />
      </If>
      <If when={patch() && !patch()?.binary && !patch()?.patch}>
        <Note text={t('nativeEmptyPatch')} />
      </If>
      <If when={selected() && canReadPatch(selected()!, ui.desk.options().binaryDiff) ? patch()?.patch : undefined}>
        {(body) => (
          <DiffView
            testID="text-diff"
            patch={body()}
            layout={state().prefs.split ? 'split' : 'unified'}
            style={{ flex: 1 }}
            fontSize={12}
            lineHeight={19}
            lineNumbers={true}
          />
        )}
      </If>
    </View>
  )
}

function Changes(props: { ui: UI }) {
  const ui = props.ui
  const { state, t, controller } = ui
  const files = computed(() => state().changes)
  return (
    <If when={files()}>
      {(changes) => (
        <If when={changes().length > 0} else={<Note text={t('nativeNoChanges')} />}>
          <ResizablePanelGroup
            style={{ flex: 1 }}
            handleThumbStyle={{ display: 'none' }}
            handleAccessibilityLabel={t('resizeTheRevisionFileList')}
          >
            <ResizablePanel
              class="border-border border-r"
              minSize={165}
              fixed
              size={state().prefs.filesWidth}
              onResize={(e) => controller.resize({ filesWidth: e.size })}
            >
              <View class="px-3 flex-row items-center" style={{ height: 39 }}>
                <Text class="text-muted-foreground text-xs" style={{ flex: 1 }}>
                  {ui.count('nativeFileCount', changes().length)}
                </Text>
                <Action
                  id="change-layout"
                  label={t(state().prefs.tree ? 'flatView' : 'treeView')}
                  onPress={() => controller.configure({ tree: !state().prefs.tree })}
                />
              </View>
              <FileList ui={ui} items={changes()} changes />
            </ResizablePanel>
            <ResizablePanel minSize={310}>
              <If when={state().selection}>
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
  const { state, t, controller } = ui
  return (
    <View style={{ flex: 1 }}>
      <View class="gap-2 px-3 border-border flex-row items-center border-b" style={{ height: 46 }}>
        <Each of={Object.keys(tabs) as NativeReaderPreferences['inspector'][]}>
          {(id) => (
            <Action
              id={'tab-' + id()}
              label={t(tabs[id()])}
              active={state().prefs.inspector === id()}
              onPress={() => void controller.inspector(id())}
            />
          )}
        </Each>
        <View class="flex-1" />
        <If when={state().revision}>
          {(entry) => (
            <Action
              id="revision-actions"
              label={ui.word('actions')}
              onPress={() => ui.desk.context({ revision: entry() })}
            />
          )}
        </If>
        <Text class="text-muted-foreground text-xs">{state().revision?.revision.slice(0, 10) ?? ''}</Text>
      </View>
      <If when={state().revision} else={<Note text={t('nativeNoRevision')} />}>
        <If when={state().prefs.inspector === 'overview'}>
          <Overview ui={ui} />
        </If>
        <If when={state().prefs.inspector === 'changes'}>
          <Changes ui={ui} />
        </If>
        <If when={state().prefs.inspector === 'files'}>
          <Files ui={ui} />
        </If>
      </If>
    </View>
  )
}
