import { Clipboard, Scroll, Text, View, token } from 'nsh'
import { FileDialog } from 'nsh/desktop'

import { nativeTimestamp } from '../../../src/features/native-reader/layout'
import { branchFor } from '../../../src/features/native-reader/navigation'
import type { Command } from '../../../src/services/lore/nativeGateway'
import { changeFilePath, changeFileOperationPaths } from '../../../src/shared/portable'
import { Badge, Menu, type Glyph } from '../ui/Surface'
import { Action, Note, type UI, focusGroup } from '../ui/ui'
import { useRead } from '../views/Preview'
import { failure, type Target } from './desk'

function joinWorkspaceFullPath(root: string, relativePath: string): string {
  const sep = root.includes('\\') ? '\\' : '/'
  const cleanRoot = root.replace(/[\\/]+$/, '')
  const cleanRel = relativePath.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep)
  return `${cleanRoot}${sep}${cleanRel}`
}

export function ObjectActions(p: { ui: UI; target: Target; point?: { x: number; y: number } }) {
  const { desk, command, word, state, controller, gateway } = p.ui
  const { branch, revision, tag, files, path } = p.target
  const ws = state().workspace!
  const repo = { repositoryPath: ws.root }
  const target = revision?.revision ?? tag?.revision ?? branch?.latest ?? ''
  const source = branch?.name ?? tag?.branch ?? (revision ? branchFor(revision, ws.branches, ws.entries) : '')
  const file = files?.[0]
  const paths = files?.length ? changeFileOperationPaths(files) : (p.target.revisionPaths ?? (path ? [path] : []))
  const selected = files?.length ? files.map(changeFilePath) : paths
  const conflict = desk.status()?.conflict
  const rows: { id: string; text: string; disabled?: boolean; onPress: () => void }[] = []
  const close = () => desk.popup.set(null)
  const add = (id: string, text: string, action: () => void, disabled = false) =>
    rows.push({
      id,
      text,
      disabled,
      onPress: () => {
        close()
        action()
      }
    })
  const field = (op: Command, values: Record<string, unknown>, fixed: string[] = [], disable = false) =>
    add(op, command(op), () => desk.form(op, values, fixed), disable)
  const copy = (id: string, text: string, value: string) => add(id, text, () => void Clipboard.writeText(value))
  const browse = () => {
    desk.activate('history')
    void controller.browse(target)
  }
  if (target && !path) {
    add('locate', word('history'), browse)
    copy('copy-revision', word('copyId'), target)
    if (!tag)
      field('lore_tag_create', { branch: source, revision: target }, source ? ['branch', 'revision'] : ['revision'])
  }
  if (tag) {
    field('lore_tag_update', { tagId: tag.id, name: tag.name, message: tag.message }, ['tagId'])
    add(
      'delete-tag',
      command('lore_tag_delete'),
      () => void desk.execute('lore_tag_delete', { ...repo, tagId: tag.id })
    )
    copy('copy-tag', word('copy'), tag.name)
  }
  if (branch) {
    copy('copy-branch', word('copy'), branch.name)
    if (branch.archived) {
      add('unarchive-disabled', word('unarchiveUnavailable'), () => {}, true)
    } else {
      field('lore_branch_info', { branch: branch.name }, ['branch'])
      field('lore_branch_diff', { source: branch.name, target: ws.branch })
      add(
        'checkout',
        command('lore_branch_switch'),
        () => void desk.execute('lore_branch_switch', { ...repo, branch: branch.name }),
        !!conflict || branch.current
      )
      if (!branch.remote) {
        add(
          'merge',
          command('lore_branch_merge'),
          () => void desk.execute('lore_branch_merge', { ...repo, branch: branch.name }),
          !!conflict || branch.current
        )
        field('lore_branch_set_protected', { branch: branch.name }, ['branch'])
        field(
          'lore_branch_reset',
          { branch: branch.name, expectedLatest: target },
          ['branch'],
          !branch.current || !target || !!conflict
        )
        field('lore_branch_archive', { branch: branch.name }, ['branch'], branch.current || !!conflict)
        add('push', command('lore_push'), () => void desk.execute('lore_push', { ...repo, branch: branch.name }))
      }
    }
  }
  if (!path && (revision || (branch && !branch.archived)) && target) {
    field(
      'lore_branch_create_from',
      { branch: '', sourceRevision: target, sourceBranch: source },
      source ? ['sourceRevision', 'sourceBranch'] : ['sourceRevision'],
      !!conflict || !ws.head
    )
  }
  if (revision && !path) {
    copy(
      'copy-revision-info',
      p.ui.t('copyInformation'),
      [
        `Revision: ${revision.revision}`,
        `Author: ${revision.authorIdentity}`,
        `Date: ${nativeTimestamp(revision.committedAt)}`,
        revision.message
      ]
        .filter(Boolean)
        .join('\n')
    )
    field(
      'lore_revision_checkout',
      { branch: source, revision: target },
      source ? ['branch', 'revision'] : ['revision'],
      !!conflict
    )
    add(
      'cherry',
      command('lore_revision_cherry_pick'),
      () => void desk.execute('lore_revision_cherry_pick', { ...repo, revision: target }),
      !!conflict
    )
    add(
      'revert',
      command('lore_revision_revert'),
      () => void desk.execute('lore_revision_revert', { ...repo, revision: target }),
      !!conflict
    )
    field('lore_revision_info', { revision: target, includeDelta: true, includeMetadata: true }, ['revision'])
    field('lore_metadata_list', { scope: 'revision', revision: target }, ['scope', 'revision'])
    field(
      'lore_revision_amend',
      { branch: ws.branch, message: revision.message },
      ['branch'],
      target !== ws.head || !!conflict || !ws.branches.some((b) => b.current && b.latest === target)
    )
    field('lore_revision_bisect', { start: target, end: ws.head }, [], !!conflict)
    field('lore_revision_restore', { message: revision.message }, [], !!conflict || target !== ws.head)
  }
  if (path) {
    const base = desk.status()?.head ?? ws.head
    const merges = desk.externalTools('merge'),
      diffs = desk.externalTools('diff')
    copy('copy-path', word('copyPath'), selected.join('\n'))
    copy(
      'copy-full-path',
      p.ui.t('copyFullPath'),
      selected.map((item) => joinWorkspaceFullPath(ws.root, item)).join('\n')
    )
    // 只定位仍存在于该修订树的路径，不将已删除路径替换成碰巧排在第一位的文件。
    if (revision && state().prefs.inspector === 'changes') {
      const available = new Set((state().changes ?? []).filter((f) => f.action !== 'delete').map((f) => f.path))
      const visible = paths.filter((item) => available.has(item))
      add(
        'tree',
        p.ui.t('showInFileTree'),
        () => {
          const primary = visible.includes(path) ? path : visible[0]
          desk.revisionSelection.set({
            key: JSON.stringify([ws.root, target, 'files']),
            paths: visible,
            primary,
            anchor: primary
          })
          void controller.inspector('files')
        },
        !visible.length
      )
    }
    if (file || p.target.directory) {
      if (file) {
        add(
          'stage',
          command(file.staged ? 'lore_unstage' : 'lore_stage'),
          () => void desk.stage(files!, file.staged),
          !!conflict
        )
        add(
          'discard',
          command('lore_discard_workspace_files'),
          () => void desk.execute('lore_discard_workspace_files', { ...repo, paths, revision: base ?? '' }),
          !!conflict || !base
        )
      }
      add(
        'ignore-repo',
        command('lore_ignore_paths') + ' (.loreignore)',
        () =>
          void desk.execute('lore_ignore_paths', {
            ...repo,
            paths: selected,
            byExtension: false,
            instanceOnly: false
          }),
        !!conflict
      )
      add(
        'ignore-instance',
        command('lore_ignore_paths') + ' (' + p.ui.field('instanceOnly') + ')',
        () =>
          void desk.execute('lore_ignore_paths', {
            ...repo,
            paths: selected,
            byExtension: false,
            instanceOnly: true
          }),
        !!conflict
      )
      if (file) {
        field('lore_file_unmergeable_set', { paths: selected, decision: 'auto' }, ['paths'], !!conflict)
      }
      if (conflict && file?.conflict) {
        field(
          'lore_write_conflict_resolution',
          { expectedSession: conflict, path },
          ['path'],
          conflict.kind === 'unknown'
        )
        if (conflict.incomingRevision)
          for (const [index, tool] of merges.entries())
            add(
              index === 0 ? 'merge-external' : 'merge-external-' + tool.id,
              command('lore_open_external_merge') + ' · ' + tool.name,
              () =>
                void desk.execute('lore_open_external_merge', {
                  ...repo,
                  path,
                  currentRevision: conflict.currentRevision,
                  incomingRevision: conflict.incomingRevision!,
                  tool,
                  labels: { local: word('mine'), remote: word('theirs'), base: word('before'), merged: word('after') }
                })
            )
      }
    }
    add('history-file', word('historyForFile'), () => desk.popup.set({ kind: 'log', path }))
    if (!revision && file?.status !== 'deleted') {
      add(
        'open-file',
        command('lore_open_workspace_file'),
        () => void desk.execute('lore_open_workspace_file', { ...repo, relativePath: path })
      )
      add(
        'reveal',
        command('lore_reveal_workspace_file'),
        () => void desk.execute('lore_reveal_workspace_file', { ...repo, relativePath: path })
      )
    }
    if (revision) {
      add(
        'file-reset',
        command('lore_file_reset'),
        () => void desk.execute('lore_file_reset', { ...repo, paths, revision: target }),
        !!conflict
      )
      const parentRev = revision.parentIds[0]
      if (parentRev) {
        add(
          'file-reset-parent',
          command('lore_file_reset') + ' (' + p.ui.t('parentRevision') + ')',
          () => void desk.execute('lore_file_reset', { ...repo, paths, revision: parentRev }),
          !!conflict
        )
      }
    }
    for (const op of ['lore_lock_file_status', 'lore_lock_file_acquire', 'lore_lock_file_release'] as const)
      field(op, { paths: selected, branch: ws.branch }, ['paths', 'branch'])
    field('lore_file_dependency_list', { paths: selected, revision: revision?.revision ?? '', recursive: true }, [
      'paths'
    ])
    field('lore_file_unmergeable_show', { paths: selected }, ['paths'])
    if (file || revision) {
      const change = revision ? state().changes?.find((item) => item.path === path) : undefined
      if (file || change)
        add('save-patch', command('lore_write_patch_file'), async () => {
          try {
            const patch = file
              ? (await gateway.patch(ws.root, file))?.patch
              : state().patch?.path === path && state().revision?.revision === target
                ? state().patch?.patch
                : undefined
            if (!patch) {
              desk.error.set('reader_missing_object')
              return
            }
            const destinationPath = await FileDialog.saveFile({ title: command('lore_write_patch_file') })
            if (destinationPath)
              await desk.execute('lore_write_patch_file', { destinationPath, patch, replaceExisting: true })
          } catch (e) {
            desk.error.set(failure(e))
          }
        })
      for (const [index, tool] of diffs.entries()) {
        const parent = revision ? revision.parentIds[0] : base
        add(
          index === 0 ? 'external' : 'external-' + tool.id,
          command('lore_open_external_diff') + ' · ' + tool.name,
          () =>
            void desk.execute('lore_open_external_diff', {
              ...repo,
              tool,
              before: {
                kind:
                  !parent || file?.status === 'added' || (revision && change?.action === 'add') ? 'empty' : 'revision',
                path: file?.previousPath ?? (revision ? change?.sourcePath : undefined) ?? path,
                revision: parent ?? undefined,
                label: word('before')
              },
              after: {
                kind:
                  file?.status === 'deleted' || (revision && change?.action === 'delete')
                    ? 'empty'
                    : revision
                      ? 'revision'
                      : 'workspace',
                path,
                revision: revision?.revision,
                label: word('after')
              }
            })
        )
      }
    }
  }
  // 指针触发的菜单跟随点击位置并避开视口边缘。键盘和显式操作按钮也可打开同一套动作。
  if (p.point) {
    const icons = {
      locate: 'history',
      'copy-revision': 'copy',
      'copy-path': 'copy',
      'copy-branch': 'copy',
      'copy-tag': 'copy',
      checkout: 'git-branch',
      merge: 'git-merge',
      lore_tag_create: 'tag',
      lore_tag_update: 'pencil',
      lore_branch_create_from: 'git-branch-plus',
      tree: 'folder-tree',
      stage: 'plus',
      discard: 'history',
      'history-file': 'history',
      'open-file': 'file',
      reveal: 'folder-open',
      'save-patch': 'download',
      push: 'arrow-up'
    } satisfies Record<string, Glyph>
    return (
      <Menu
        id="object-menu"
        anchor={p.point}
        width={p.ui.language() === 'zh-CN' ? 233 : 304}
        close={close}
        keyboard
        items={rows.map((row) => ({
          id: 'object-' + row.id,
          label: row.text,
          disabled: row.disabled,
          run: row.onPress,
          icon: Object.hasOwn(icons, row.id) ? icons[row.id as keyof typeof icons] : undefined,
          separate: [
            'checkout',
            'delete-tag',
            'lore_branch_create_from',
            'lore_revision_info',
            'discard',
            'open-file',
            'lore_lock_file_status',
            'save-patch'
          ].includes(row.id)
        }))}
      />
    )
  }
  const focus = focusGroup(
    () => rows.length,
    (index) => !!rows[index].disabled
  )
  return (
    <View
      class="flex-1"
      captureKeys={['ArrowUp', 'ArrowDown', 'Home', 'End']}
      onKeyDown={(e) => {
        focus.move(e.key)
      }}
    >
      <Scroll style={{ flex: 1 }} contentStyle={{ gap: 5 }}>
        <Text class="text-foreground text-sm" style={{ userSelect: 'text' }}>
          {path ?? branch?.name ?? tag?.name ?? target}
        </Text>
        <If when={tag}>
          <Text class="text-muted-foreground text-xs">{tag?.message ?? ''}</Text>
        </If>
        <If when={branch?.archived}>
          <Note text={word('unarchiveUnavailable')} />
        </If>
        <Each of={rows} key={(row) => row.id}>
          {(row, i) => (
            <Action
              id={'object-' + row().id}
              bind={(r) => focus.bind(i(), r)}
              focus={() => focus.focus(i())}
              label={row().text}
              disabled={row().disabled}
              onPress={row().onPress}
            />
          )}
        </Each>
      </Scroll>
    </View>
  )
}

export function FileLog(p: { ui: UI; path: string }) {
  const { desk, gateway, controller, word, state, t } = p.ui
  const log = useRead(
    () => p.path,
    async (path) => gateway.history(desk.root(), path)
  )
  const historyByRev = () => {
    const map = new Map<string, { message: string; authorIdentity: string; committedAt: number | null }>()
    for (const entry of state().workspace?.entries ?? []) {
      map.set(entry.revision, entry)
    }
    return map
  }
  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ gap: 8 }}>
      <View class="gap-2 flex-row items-center">
        <Text class="text-foreground text-sm font-semibold flex-1" style={{ numberOfLines: 1 }}>
          {p.path}
        </Text>
        <If when={log.value()}>
          {(entries) => <Text class="text-muted-foreground text-xs">{p.ui.count('nativeRows', entries().length)}</Text>}
        </If>
      </View>
      <If when={log.loading()}>
        <Note text={word('loading')} />
      </If>
      <If when={log.error()}>
        <Note text={word('unavailable')} />
      </If>
      <If when={log.value()?.length === 0}>
        <Note text={word('noHistory')} />
      </If>
      <Each of={log.value() ?? []} key="index">
        {(row) => {
          const meta = () => historyByRev().get(row().revision)
          return (
            <View
              class="gap-1.5 p-2"
              style={{
                borderWidth: 1,
                borderColor: token('border'),
                borderRadius: 4,
                backgroundColor: token('card')
              }}
            >
              <View class="gap-2 flex-row items-center">
                <Badge action={row().action || 'modify'} />
                <Action
                  id={'log-' + row().revision}
                  compact
                  label={row().revision.slice(0, 12)}
                  onPress={() => {
                    desk.popup.set(null)
                    desk.activate('history')
                    void controller.browse(row().revision)
                  }}
                />
                <Text class="text-foreground text-xs font-medium flex-1" style={{ numberOfLines: 1 }}>
                  {meta()?.message.split('\n')[0] || row().path}
                </Text>
                <Action
                  id="restore"
                  compact
                  label={p.ui.command('lore_file_reset')}
                  onPress={() =>
                    void desk.execute('lore_file_reset', {
                      repositoryPath: desk.root(),
                      paths: [row().path || p.path],
                      revision: row().revision
                    })
                  }
                />
              </View>
              <View class="gap-2 flex-row items-center">
                <Text class="text-muted-foreground flex-1 text-[11px]" style={{ numberOfLines: 1 }}>
                  {row().fromPath ? `${row().fromPath} → ${row().path}` : row().path}
                </Text>
                <If when={meta()}>
                  {(m) => (
                    <Text class="text-muted-foreground text-[10px]">
                      {`${m().authorIdentity || t('unknownAuthor')} · ${nativeTimestamp(m().committedAt)}`}
                    </Text>
                  )}
                </If>
              </View>
            </View>
          )
        }}
      </Each>
    </Scroll>
  )
}
