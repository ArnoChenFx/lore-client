import { List, View, Text, computed, effect, signal, type ListRef, type ViewRef } from 'nsh'
import { token } from 'nsh'
import { ResizablePanel, ResizablePanelGroup } from 'nsh/base'

import { pathName } from '../src/features/native-reader/layout'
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
import { DiffControls, FieldInput, Check } from './controls'
import { AssetComparison, TextPatch, useRead } from './Preview'
import { Tool, Icon, Filter, Count, Badge } from './Surface'
import { Action, Hint, Note, scrollListItemIntoView, type UI } from './ui'
import { Split, Reveal } from './Workspace'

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
  const { desk, state, word, t, command } = ui
  const query = signal('')
  const tree = () => desk.options().localTree ?? true
  const push = signal(false)
  const folded = [signal(new Set<string>()), signal(new Set<string>())]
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
        tree(),
        folded[side](),
        side === 1
      )
    )
  )
  const focus = computed(
    () =>
      all().find((f) => f.id === desk.fileFocus()) ??
      all().find((f) => f.conflictUnresolved) ??
      sides()[0][0] ??
      all()[0]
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
  const toggle = (row: ChangeTreeRow, index: number) => {
    const set = new Set(folded[index]())
    if (set.has(row.path)) set.delete(row.path)
    else set.add(row.path)
    folded[index].set(set)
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
  function menu(staged: boolean, row: ChangeTreeRow, point: { x: number; y: number }) {
    select(staged, row, false, false, true)
    const main = primary()
    if (main)
      desk.context({ path: changeFilePath(main), files: [main, ...files().filter((f) => f.id !== main.id)] }, point)
  }
  function group(staged: boolean) {
    const hover = signal('')
    const index = Number(staged)
    const sectionClosed = signal(false)
    const rows = computed(() => visible()[index])
    const list = signal<ListRef | null>(null)
    const rowRefs = new Map<string, ViewRef>()
    // 从浏览器或冲突状态跳到某个文件后，将其滚动进当前分区的可见范围。
    // 已折叠的目录仍保持折叠，不用一个临时空列表清空选区。
    effect(() => {
      const target = primary()
      if (!target || target.staged !== staged || sectionClosed()) return
      const i = rows().findIndex((row) => row.file?.id === target.id)
      if (i >= 0) void scrollListItemIntoView(list(), rowRefs.get(rows()[i].id), i, 0.6)
    })
    const prefix = staged ? 'staged' : 'unstaged'
    const directoryPaths = () =>
      new Set(
        objects()
          [index].filter((row) => row.kind === 'directory')
          .map((row) => row.path)
      )
    const selected = (id: string) =>
      selection().ids.length
        ? selection().staged === staged && selection().ids.includes(id)
        : primary()?.staged === staged && id === 'file:' + primary()?.id
    return (
      <View class="flex-1">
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
          <If when={tree()}>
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
                folded[index].set(new Set())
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
              onPress={() => folded[index].set(directoryPaths())}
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
            selected={tree()}
            onPress={() => desk.save({ localTree: true })}
          />
          <Tool
            id={prefix + '-flat'}
            icon="list"
            label={t('flatView')}
            height={20}
            width={22}
            size={12}
            outline
            selected={!tree()}
            onPress={() => desk.save({ localTree: false })}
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
            focusVisibleStyle={{ backgroundColor: token('chosen') }}
          >
            <Text class="text-foreground" style={{ fontSize: 11 }}>
              {staged ? t('cancelAll') : word('stageAll')}
            </Text>
          </View>
        </View>
        <If when={sides()[index].length && tree()}>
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
            focusVisibleStyle={{ backgroundColor: token('chosen') }}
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
          each={tree() && sectionClosed() ? [] : rows()}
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
              ref={(ref) => rowRefs.set(row().id, ref)}
              class="flex-row items-center"
              onMouseEnter={() => hover.set(row().id)}
              onMouseLeave={() => hover.set('')}
              style={{
                height: row().kind === 'directory' ? 29 : 36,
                paddingLeft: 12 + row().depth * 14,
                borderBottomWidth: 1,
                borderColor: token('lineSoft'),
                paddingRight: 5,
                backgroundColor: token(selected(row().id) ? 'accent' : 'background')
              }}
              hoverStyle={{ backgroundColor: token('hover') }}
            >
              <If when={row().kind === 'directory'}>
                <Tool
                  id={'fold-' + prefix + row().path}
                  icon={folded[index]().has(row().path) ? 'chevron-right' : 'chevron-down'}
                  label={row().path}
                  size={11}
                  width={15}
                  onPress={() => toggle(row(), index)}
                />
              </If>
              <View
                class="gap-2 flex-1 flex-row items-center"
                role="button"
                focusable
                accessibilityLabel={row().path}
                testID={(staged ? 'staged-' : 'unstaged-') + row().path}
                tooltip={<Hint text={row().path} />}
                onContextMenu={(e) => menu(staged, row(), e.pagePosition)}
                onPress={(e) => {
                  if (e.clickCount === 2 || (e.clickCount === 0 && selected(row().id))) {
                    if (!blocked())
                      void desk.stage(selected(row().id) && chosen().length ? chosen() : rowFiles(row()), staged)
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
                  <Icon name={folded[index]().has(row().path) ? 'folder' : 'folder-open'} tone="brand" />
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
                    {tree() ? row().name : pathName(row().name)}
                  </Text>
                  <If when={row().file?.previousPath || !tree()}>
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
  function submit() {
    const root = desk.root()
    desk.popup.set({
      kind: 'confirm',
      root,
      impact: 'commitImpact',
      pushBranch: push() ? state().workspace?.branch : undefined,
      action: {
        command: 'lore_commit',
        args: { repositoryPath: root, message: message().trim(), defaultIdentity: desk.options().identity }
      }
    })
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
    <Split
      ui={ui}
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
              <Filter
                ui={ui}
                id="filter-changes"
                label={t('filterPathsOrFiles')}
                value={query()}
                change={(s) => query.set(s)}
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
              <Reveal ui={ui} />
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
            <View
              class="gap-2 flex-row"
              style={{
                height: 101,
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
                focusWithinStyle={{ borderColor: token('focus') }}
              >
                <FieldInput
                  id="commit-message"
                  embedded
                  label={word('commitHint')}
                  multi
                  height={48}
                  value={message()}
                  set={(v) => {
                    draft.set({ version: desk.committed(), text: v })
                    desk.drafts.set(desk.root(), v)
                  }}
                />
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
                    onPress={() => desk.popup.set({ kind: 'settings' })}
                  >
                    <Icon name="user-round" size={12} />
                    <Text style={{ fontSize: 11, numberOfLines: 1, color: token('soft'), flex: 1 }}>
                      {desk.options().identity || ui.field('repositoryIdentity')}
                    </Text>
                  </View>
                  <Check
                    id="push-after-commit"
                    label={t('push')}
                    active={push()}
                    disabled={!state().workspace?.branch || state().workspace?.remoteState === 'local'}
                    set={(value) => push.set(value)}
                  />
                  <Action
                    id="commit"
                    compact
                    label={t('createRevision')}
                    onPress={submit}
                    disabled={commitDisabled()}
                    primary
                  />
                </View>
              </View>
            </View>
          </View>
        </View>
      )}
      right={() => (
        <View class="flex-1">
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
        </View>
      )}
    />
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
      <View
        class="gap-2 px-3 flex-row items-center"
        style={{ height: 52, backgroundColor: token('panel'), borderBottomWidth: 1, borderColor: token('border') }}
      >
        <Tool id="change-actions" label={word('actions')} icon="file" outline onPress={p.menu} />
        <View class="flex-1" onContextMenu={p.menu}>
          <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
            {pathName(path())}
          </Text>
          <Text
            style={{ fontSize: 10, color: token('muted-foreground'), numberOfLines: 1, textOverflow: 'ellipsis-start' }}
          >
            {path() + ' · ' + p.ui.t(label[p.file.status])}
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
        <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{word('workspaceDiff')}</Text>
        <DiffControls ui={p.ui} workspace />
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
            <TextPatch ui={p.ui} path={path()} patch={query.value()?.patch ?? ''} />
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
