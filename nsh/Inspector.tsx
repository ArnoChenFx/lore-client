import { List, View, Scroll, Text, computed, signal, token } from 'nsh'
import { Tree, DiffView, ResizablePanel, ResizablePanelGroup, type TreeItem } from 'nsh/base'

import { canReadPatch } from '../src/features/native-reader'
import {
  formatBytes,
  buildSidebarPathTree,
  type SidebarPathTreeNode,
  countUnifiedDiffLines,
  parseUnifiedDiff
} from '../src/shared/portable'
import type { NativeReaderChange, NativeReaderFile, NativeReaderPreferences } from '../src/types'
import { Author } from './Author'
import { Action, Hint, TreeRow, Note, type UI, type Label } from './ui'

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
          {entry()?.authorIdentity || t('unknownAuthor')}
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

/** 文件树和变更树均保留完整路径作为身份，目录展开与主要文件的选择单独维护。 */
function FileTree(p: {
  ui: UI
  items: NativeReaderFile[]
  selected: string | null
  select: (file: NativeReaderFile) => void
  changes?: boolean
}) {
  const { t } = p.ui
  const expanded = signal<string[] | null>(null)
  const data = computed(() => {
    const folders: string[] = []
    const byPath = new Map<string, NativeReaderFile>()
    function project(nodes: SidebarPathTreeNode<NativeReaderFile>[]): TreeItem[] {
      return nodes.map((node) => {
        if (node.kind === 'folder') {
          const id = 'dir:' + node.path
          folders.push(id)
          return { id, label: node.name, children: project(node.children) }
        }
        byPath.set(node.id, node.item)
        return { id: node.id, label: node.name }
      })
    }
    const items = project(
      buildSidebarPathTree(
        p.items,
        (f) => f.path,
        (f) => f.path
      )
    )
    return { folders, items, byPath }
  })
  function choose(id: string) {
    const file = data().byPath.get(id)
    if (file) p.select(file)
  }
  return (
    <View class="flex-1">
      <View class="px-2 gap-2 flex-row items-center" style={{ height: 40 }}>
        <Action id="expand-tree" label="⊞" hint={t('expandAllFolders')} onPress={() => expanded.set(data().folders)} />
        <Action id="collapse-tree" label="⊟" hint={t('collapseAllFolders')} onPress={() => expanded.set([])} />
      </View>
      <Tree
        testID="files-tree"
        accessibilityLabel={t(p.changes ? 'changes' : 'fileTree')}
        items={data().items}
        style={{ flex: 1 }}
        itemStyle={{ fontSize: 13, color: token('foreground') }}
        expanded={expanded() ?? data().folders}
        renderItem={(entry) => (
          <TreeRow
            entry={entry}
            expanded={(expanded() ?? data().folders).includes(entry.id)}
            selected={entry.id === p.selected}
          />
        )}
        selected={p.selected}
        onExpandedChange={(e) => expanded.set(e.expanded)}
        onSelectedChange={(e) => choose(e.selected)}
      />
    </View>
  )
}

function Files(props: { ui: UI }) {
  const ui = props.ui
  const { state, t } = ui
  const picked = signal<NativeReaderFile | null>(null)
  return (
    <If when={state().files}>
      {(files) => (
        <View class="flex-1">
          <If
            when={files().length === 0}
            else={
              <FileTree ui={ui} items={files()} selected={picked()?.path ?? null} select={(file) => picked.set(file)} />
            }
          >
            <Note text={t('nativeNoFiles')} />
          </If>
          <If when={picked()} else={<Note text={t('nativeSelectFile')} />}>
            {(file) => (
              <View class="border-border p-4 gap-2 border-t">
                <Text class="text-foreground text-sm" style={{ userSelect: 'text' }}>
                  {file().path}
                </Text>
                <Text class="text-muted-foreground text-xs">{formatBytes(file().size)}</Text>
              </View>
            )}
          </If>
        </View>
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
      <If when={selected() && (!canReadPatch(selected()!) || patch()?.binary)}>
        <Note text={t('nativeBinary')} />
      </If>
      <If when={patch() && !patch()?.binary && !patch()?.patch}>
        <Note text={t('nativeEmptyPatch')} />
      </If>
      <If when={patch()?.patch}>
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
  const pick = (file: NativeReaderFile) => void controller.selectFile(files()?.find((item) => item.path === file.path))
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
              <If
                when={state().prefs.tree}
                else={
                  <List
                    testID="changes"
                    each={changes()}
                    keyExtractor={(f) => f.path}
                    estimatedItemSize={30}
                    style={{ flex: 1 }}
                  >
                    {(item) => <ChangeRow ui={ui} item={item()} />}
                  </List>
                }
              >
                <FileTree ui={ui} items={changes()} selected={state().selection?.path ?? null} select={pick} changes />
              </If>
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

function ChangeRow(p: { ui: UI; item: NativeReaderChange }) {
  const { state, t, controller } = p.ui
  const select = () => void controller.selectFile(p.item)
  return (
    <View
      class="px-3 gap-2 flex-row items-center"
      testID={'file-' + p.item.path}
      role="button"
      focusable={true}
      accessibilityLabel={p.item.path}
      onPress={select}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') select()
      }}
      hoverStyle={{ backgroundColor: token('hover') }}
      focusVisibleStyle={{ borderColor: token('focus') }}
      style={{
        height: 30,
        borderWidth: 1,
        borderColor: 'transparent',
        backgroundColor: token(state().selection?.path === p.item.path ? 'accent' : 'background')
      }}
    >
      <Text class="text-muted-foreground text-xs" style={{ width: 65 }}>
        {t(actionLabels[p.item.action])}
      </Text>
      <Text
        class="text-foreground text-xs"
        style={{ numberOfLines: 1, textOverflow: 'ellipsis', flex: 1 }}
        tooltip={<Hint text={p.item.path} />}
      >
        {p.item.path}
      </Text>
    </View>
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
