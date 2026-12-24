import { List, View, Text, computed, signal } from 'nsh'
import { token } from 'nsh'
import { ResizablePanel, ResizablePanelGroup } from 'nsh/base'

import {
  buildChangeTreeRows,
  changeFilePath,
  changeFileOperationPaths,
  resolveSelectedChangeFiles,
  selectChangeFile,
  selectChangeContext,
  shouldLoadRepositoryTextDiff,
  parseUnifiedDiff,
  countUnifiedDiffLines,
  type ChangeTreeRow
} from '../src/shared/portable'
import type { ChangeFile } from '../src/types'
import { DiffControls, FieldInput } from './controls'
import { AssetComparison, TextPatch, useRead } from './Preview'
import { Action, Hint, Note, type UI } from './ui'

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
    id: 'file:' + file.id,
    name: changeFilePath(file),
    path: changeFilePath(file),
    kind: 'file',
    file,
    depth: 0,
    descendantIds: [file.id]
  }))
}

type Selection = { staged: boolean; ids: string[]; anchor: string | null; primary: string }
export function ChangesView(p: { ui: UI }) {
  const ui = p.ui
  const { desk, state, controller, word, t, command } = ui
  const query = signal(''),
    folded = signal(new Set<string>())
  const draft = signal({ text: desk.drafts.get(desk.root()) ?? '', version: desk.committed() })
  const selection = signal<Selection>({ staged: false, ids: [], anchor: null, primary: '' })
  const snapshot = computed(() => (desk.status()?.root === desk.root() ? desk.status() : null))
  const session = computed(() => snapshot()?.conflict)
  const unresolved = computed(
    () => !!(snapshot()?.changes.some((f) => f.conflictUnresolved) || session()?.linkConflicts?.length)
  )
  const blocked = () => !!session() || !!desk.busy() || desk.loading()
  const all = computed(() => snapshot()?.changes ?? [])
  const sides = computed(() => [all().filter((f) => !f.staged), all().filter((f) => f.staged)])
  const objects = computed(() => sides().map((files, side) => sectionRows(files, true, new Set(), side === 1)))
  const visible = computed(() =>
    sides().map((files, side) =>
      sectionRows(
        files.filter((f) => changeFilePath(f).toLowerCase().includes(query().trim().toLowerCase())),
        state().prefs.tree,
        folded(),
        side === 1
      )
    )
  )
  const focus = computed(
    () => all().find((f) => f.id === desk.fileFocus()) ?? all().find((f) => f.conflictUnresolved) ?? all()[0]
  )
  const chosen = computed(() => {
    const s = selection(),
      i = Number(s.staged)
    return resolveSelectedChangeFiles(s.ids, sides()[i], objects()[i])
  })
  const primary = computed(() => {
    const s = selection(),
      row = objects()[Number(s.staged)].find((r) => r.id === s.primary)
    return row?.file ?? row?.descendantFiles?.[0] ?? chosen()[0] ?? focus()
  })
  const files = () => (chosen().length ? chosen() : primary() ? [primary()!] : [])
  const toggle = (row: ChangeTreeRow) => {
    const set = new Set(folded())
    if (set.has(row.path)) set.delete(row.path)
    else set.add(row.path)
    folded.set(set)
  }
  function select(staged: boolean, row: ChangeTreeRow, toggle: boolean, range: boolean, context: boolean) {
    const old = selection()
    const ids = old.staged === staged ? old.ids : []
    const next = context
      ? selectChangeContext(ids, row.id)
      : selectChangeFile(
          visible()[Number(staged)].map((r) => r.id),
          ids,
          row.id,
          old.staged === staged ? old.anchor : null,
          { toggle, range }
        )
    selection.set({
      staged,
      ids: next.selectedIds,
      primary: next.selectedIds.includes(row.id) ? row.id : (next.selectedIds.at(-1) ?? ''),
      anchor: next.anchorId
    })
    desk.fileFocus.set('')
  }
  function menu(staged: boolean, row: ChangeTreeRow) {
    select(staged, row, false, false, true)
    const main = primary()
    if (main) desk.context({ path: changeFilePath(main), files: [main, ...files().filter((f) => f.id !== main.id)] })
  }
  function group(staged: boolean) {
    const hover = signal('')
    const index = Number(staged)
    const rows = computed(() => visible()[index])
    const selected = (id: string) =>
      selection().ids.length
        ? selection().staged === staged && selection().ids.includes(id)
        : primary()?.staged === staged && id === 'file:' + primary()?.id
    return (
      <View class="flex-1">
        <View class="bg-card border-border px-2 gap-2 flex-row items-center border-b" style={{ height: 38 }}>
          <Text class="text-foreground font-semibold text-sm">{word(staged ? 'staged' : 'unstaged')}</Text>
          <Text class="text-muted-foreground text-xs">{sides()[index].length}</Text>
          <View class="flex-1" />
          <Action
            id={staged ? 'unstage-all' : 'stage-all'}
            label={word(staged ? 'unstageAll' : 'stageAll')}
            disabled={blocked() || !sides()[index].length}
            onPress={() => void desk.stage(sides()[index], staged)}
          />
        </View>
        <List
          testID={staged ? 'staged' : 'unstaged'}
          each={rows()}
          estimatedItemSize={30}
          keyExtractor={(r) => r.id}
          style={{ flex: 1 }}
          focusable
          onKeyDown={(e) => {
            if ((e.modifiers.control || e.modifiers.platform) && e.key.toLowerCase() === 'a') {
              const ids = rows().map((r) => r.id)
              selection.set({ staged, ids, primary: ids[0] ?? '', anchor: ids[0] ?? null })
            }
            if (e.key === 'Enter' && selection().staged === staged && !blocked() && chosen().length)
              void desk.stage(chosen(), staged)
            const i = rows().findIndex((r) => r.id === selection().primary)
            const next =
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? rows().length - 1
                  : e.key === 'ArrowUp'
                    ? i - 1
                    : e.key === 'ArrowDown'
                      ? i + 1
                      : -1
            if (rows()[next]) select(staged, rows()[next], false, e.modifiers.shift, false)
          }}
        >
          {(row) => (
            <View
              class="flex-row items-center"
              onMouseEnter={() => hover.set(row().id)}
              onMouseLeave={() => hover.set('')}
              style={{
                height: 30,
                paddingLeft: 8 + row().depth * 14,
                paddingRight: 5,
                backgroundColor: token(selected(row().id) ? 'accent' : 'background')
              }}
              hoverStyle={{ backgroundColor: token('hover') }}
            >
              <If when={row().kind === 'directory'}>
                <Action
                  id={'fold-' + row().path}
                  label={folded().has(row().path) ? '▸' : '▾'}
                  hint={row().path}
                  onPress={() => toggle(row())}
                />
              </If>
              <View
                class="gap-2 flex-1 flex-row items-center"
                role="button"
                focusable
                accessibilityLabel={row().path}
                testID={(staged ? 'staged-' : 'unstaged-') + row().path}
                tooltip={<Hint text={row().path} />}
                onContextMenu={() => menu(staged, row())}
                onPress={(e) => {
                  if (e.clickCount === 2 || (e.clickCount === 0 && selected(row().id))) {
                    if (!blocked())
                      void desk.stage(selected(row().id) && chosen().length ? chosen() : rowFiles(row()), staged)
                  } else select(staged, row(), e.modifiers.control || e.modifiers.platform, e.modifiers.shift, false)
                }}
              >
                <Text
                  style={{
                    width: 60,
                    fontSize: 12,
                    color: token(row().file?.conflictUnresolved ? 'destructive' : 'muted-foreground')
                  }}
                >
                  {row().file ? t(label[row().file!.status]) : ''}
                </Text>
                <Text
                  style={{
                    flex: 1,
                    fontSize: 13,
                    color: token('foreground'),
                    textOverflow: 'ellipsis',
                    numberOfLines: 1
                  }}
                >
                  {row().name}
                </Text>
              </View>
              <View style={{ width: 36 }}>
                <If when={hover() === row().id && !blocked()}>
                  <Action
                    id={'stage-row-' + row().id}
                    label={staged ? '−' : '＋'}
                    hint={command(staged ? 'lore_unstage' : 'lore_stage')}
                    onPress={() => void desk.stage(rowFiles(row()), staged)}
                  />
                </If>
              </View>
            </View>
          )}
        </List>
      </View>
    )
  }
  const sessionMessage = () =>
    session()?.kind === 'merge'
      ? word('finishMerge')
      : session()?.kind === 'revert'
        ? word('finishRevert')
        : word('finishPick')
  const message = () =>
    draft().version === desk.committed() && draft().text ? draft().text : session() ? sessionMessage() : ''
  const submit = () =>
    void desk.execute('lore_commit', {
      repositoryPath: desk.root(),
      message: message().trim(),
      defaultIdentity: desk.options().identity
    })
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
    const global = action === 'restart' || action === 'abort'
    const paths = global ? [] : changeFileOperationPaths(files().filter((f) => f.conflict))
    if (!global && !paths.length) return
    void desk.execute(
      'lore_conflict_action',
      { repositoryPath: desk.root(), operation: c.kind, action, paths },
      action === 'abort' ? 'abortImpact' : action === 'restart' ? 'restartImpact' : 'writeImpact'
    )
  }
  const height = signal(500)
  const split = () => desk.options().stageSplit
  return (
    <ResizablePanelGroup
      class="flex-1"
      handleThumbStyle={{ display: 'none' }}
      handleAccessibilityLabel={t('resizeTheInspector')}
    >
      <ResizablePanel
        minSize={320}
        fixed
        size={desk.options().changesWidth}
        onResize={(e) => desk.resize({ changesWidth: e.size })}
      >
        <View class="border-border flex-1 border-r">
          <View class="gap-2 px-2 py-2 flex-row items-center">
            <View class="flex-1">
              <FieldInput id="filter-changes" label={word('filter')} value={query()} set={(v) => query.set(v)} />
            </View>
            <Action
              id="change-layout"
              label={t(state().prefs.tree ? 'flatView' : 'treeView')}
              onPress={() => controller.configure({ tree: !state().prefs.tree })}
            />
            <If when={state().prefs.tree}>
              <Action id="expand-local" label="⊞" hint={t('expandAllFolders')} onPress={() => folded.set(new Set())} />
              <Action
                id="collapse-local"
                label="⊟"
                hint={t('collapseAllFolders')}
                onPress={() =>
                  folded.set(
                    new Set(
                      objects()
                        .flat()
                        .filter((r) => r.kind === 'directory')
                        .map((r) => r.path)
                    )
                  )
                }
              />
            </If>
          </View>
          <View class="flex-1" onLayout={(e) => height.set(e.bounds.size.height)}>
            <ResizablePanelGroup
              axis="vertical"
              style={{ flex: 1 }}
              handleThumbStyle={{ display: 'none' }}
              handleAccessibilityLabel={word('staged')}
            >
              <ResizablePanel
                minSize={94}
                size={height() * split()}
                onResize={(e) => desk.resize({ stageSplit: Math.max(0.1, Math.min(0.9, e.size / height())) })}
              >
                {group(false)}
              </ResizablePanel>
              <ResizablePanel minSize={94}>{group(true)}</ResizablePanel>
            </ResizablePanelGroup>
          </View>
          <View class="gap-2 px-3 py-2 border-border bg-card border-t">
            <FieldInput
              id="commit-message"
              label={word('commitHint')}
              multi
              height={65}
              value={message()}
              set={(v) => {
                draft.set({ version: desk.committed(), text: v })
                desk.drafts.set(desk.root(), v)
              }}
            />
            <View class="gap-2 flex-row items-center">
              <Action id="commit" label={word('commit')} onPress={submit} disabled={commitDisabled()} primary />
              <Text class="text-xs text-muted-foreground" style={{ flex: 1, numberOfLines: 1 }}>
                {desk.options().identity || ui.field('repositoryIdentity')}
              </Text>
              <Action
                id="commit-settings"
                label={word('settings')}
                onPress={() => desk.popup.set({ kind: 'settings' })}
              />
            </View>
          </View>
        </View>
      </ResizablePanel>
      <ResizablePanel minSize={390}>
        <If when={session()}>
          <View class="px-3 py-2 gap-2 border-border border-b">
            <Text class="text-foreground text-sm">
              {word(session()?.kind === 'unknown' ? 'unknownConflict' : unresolved() ? 'conflicting' : 'resolved')}
            </Text>
            <Each of={session()?.linkConflicts ?? []}>
              {(link) => (
                <View class="gap-2">
                  <Text class="text-foreground text-xs">{word('linksConflict') + ' · ' + link().linkPath}</Text>
                  <Each of={['mine', 'theirs'] as const}>
                    {(side) => (
                      <View class="gap-2 flex-row items-center">
                        <Text class="text-muted-foreground text-xs flex-1">
                          {link()[side()].branch + ' · ' + link()[side()].revision}
                        </Text>
                        <Action
                          id={'link-' + side()}
                          label={word(side())}
                          disabled={!!desk.busy() || session()?.kind !== 'merge'}
                          onPress={() =>
                            void desk.execute('lore_conflict_action', {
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
              <Each of={['mine', 'theirs', 'resolve', 'unresolve', 'restart', 'abort'] as const}>
                {(a) => (
                  <Action
                    id={'conflict-' + a()}
                    label={word(a())}
                    disabled={
                      !!desk.busy() ||
                      session()?.kind === 'unknown' ||
                      (!['restart', 'abort'].includes(a()) && !files().some((f) => f.conflict))
                    }
                    onPress={() => conflict(a())}
                  />
                )}
              </Each>
            </View>
          </View>
        </If>
        <If when={primary()} else={<Note text={word(desk.loading() ? 'loading' : 'noLocal')} />}>
          {(file) => (
            <LocalDiff
              ui={ui}
              file={file()}
              menu={() => desk.context({ files: files(), path: changeFilePath(file()) })}
            />
          )}
        </If>
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}

function LocalDiff(p: { ui: UI; file: ChangeFile; menu: () => void }) {
  const { desk, gateway, word } = p.ui
  const path = () => changeFilePath(p.file)
  const binary = () => !shouldLoadRepositoryTextDiff(p.file, path(), desk.options().binaryDiff)
  const query = useRead(
    () =>
      binary()
        ? null
        : JSON.stringify([
            desk.root(),
            path(),
            p.file.staged,
            desk.epoch(),
            desk.options().contextLines,
            desk.options().ignoreWhitespace
          ]),
    () => gateway.patch(desk.root(), p.file, desk.options().contextLines, desk.options().ignoreWhitespace)
  )
  const counts = computed(() => {
    const d = query.value()
    return d?.patch ? countUnifiedDiffLines(parseUnifiedDiff(d.patch)) : null
  })
  return (
    <View class="flex-1">
      <View class="gap-2 px-3 border-border flex-row items-center border-b" style={{ height: 44 }}>
        <Text class="text-foreground text-sm" style={{ flex: 1, numberOfLines: 1 }}>
          {path()}
        </Text>
        <If when={counts()}>
          {(v) => <Text class="text-muted-foreground text-xs">{'+' + v().additions + '  −' + v().deletions}</Text>}
        </If>
        <DiffControls ui={p.ui} />
        <Action id="change-actions" label={word('actions')} onPress={p.menu} />
      </View>
      <If when={query.loading()}>
        <Note text={word('loading')} />
      </If>
      <If when={query.error()}>
        <Note text={word('unavailable')} />
      </If>
      <If
        when={binary() || query.value()?.contentClassification?.kind === 'binary'}
        else={
          <If when={!query.loading() && !query.error()}>
            <TextPatch ui={p.ui} patch={query.value()?.patch ?? ''} />
          </If>
        }
      >
        <AssetComparison
          ui={p.ui}
          before={
            p.file.status !== 'added' && desk.status()?.head
              ? { path: p.file.previousPath ?? path(), revision: desk.status()?.head }
              : undefined
          }
          after={p.file.status === 'deleted' ? undefined : { path: path() }}
        />
      </If>
    </View>
  )
}
