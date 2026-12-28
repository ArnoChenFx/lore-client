import { Clipboard, Scroll, Text, View, token } from 'nsh'
import { FileDialog } from 'nsh/desktop'

import { nativeTimestamp, pathName } from '../../../src/features/native-reader/layout'
import { branchFor } from '../../../src/features/native-reader/navigation'
import type { Command } from '../../../src/services/lore/nativeGateway'
import { changeFilePath, changeFileOperationPaths, changeFilePathTransition } from '../../../src/shared/portable'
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

function hasFileExtension(relativePath: string): boolean {
  const name = pathName(relativePath)
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1
}

type ActionRow = {
  id: string
  text: string
  detail?: string
  icon?: Glyph
  separate?: boolean
  danger?: boolean
  disabled?: boolean
  onPress: () => void
}

export function ObjectActions(p: { ui: UI; target: Target; point?: { x: number; y: number } }) {
  const { desk, command, word, state, controller, gateway, t, fmt } = p.ui
  const { branch, revision, tag, files, path, directory, deletedOnly } = p.target
  const ws = state().workspace!
  const repo = { repositoryPath: ws.root }
  const target = revision?.revision ?? tag?.revision ?? branch?.latest ?? ''
  const source = branch?.name ?? tag?.branch ?? (revision ? branchFor(revision, ws.branches, ws.entries) : '')
  const file = files?.[0]
  const paths = files?.length ? changeFileOperationPaths(files) : (p.target.revisionPaths ?? (path ? [path] : []))
  const selected = files?.length ? files.map(changeFilePath) : paths
  const conflict = desk.status()?.conflict
  const rows: ActionRow[] = []
  let header: { title: string; subtitle?: string } | undefined
  const close = () => desk.popup.set(null)
  const add = (
    id: string,
    text: string,
    action: () => void,
    options?: boolean | { disabled?: boolean; icon?: Glyph; separate?: boolean; danger?: boolean; detail?: string }
  ) => {
    const opts = typeof options === 'boolean' ? { disabled: options } : (options ?? {})
    rows.push({
      id,
      text,
      detail: opts.detail,
      icon: opts.icon,
      separate: opts.separate,
      danger: opts.danger,
      disabled: opts.disabled,
      onPress: () => {
        close()
        action()
      }
    })
  }
  const field = (
    op: Command,
    values: Record<string, unknown>,
    fixed: string[] = [],
    options?: boolean | { disabled?: boolean; icon?: Glyph; separate?: boolean; label?: string }
  ) => {
    const opts = typeof options === 'boolean' ? { disabled: options } : (options ?? {})
    add(op, opts.label ?? command(op), () => desk.form(op, values, fixed), {
      disabled: opts.disabled,
      icon: opts.icon,
      separate: opts.separate
    })
  }
  const copy = (id: string, text: string, value: string, separate = false) =>
    add(id, text, () => void Clipboard.writeText(value), { icon: 'copy', separate })
  const browse = () => {
    desk.activate('history')
    void controller.browse(target)
  }
  if (target && !path) {
    add('locate', word('history'), browse, { icon: 'history' })
    copy('copy-revision', word('copyId'), target)
    if (!tag)
      field('lore_tag_create', { branch: source, revision: target }, source ? ['branch', 'revision'] : ['revision'], {
        icon: 'tag'
      })
  }
  if (tag) {
    field('lore_tag_update', { tagId: tag.id, name: tag.name, message: tag.message }, ['tagId'], { icon: 'pencil' })
    add(
      'delete-tag',
      command('lore_tag_delete'),
      () => void desk.execute('lore_tag_delete', { ...repo, tagId: tag.id }),
      { icon: 'trash-2', separate: true, danger: true }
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
        { disabled: !!conflict || branch.current, icon: 'git-branch', separate: true }
      )
      if (!branch.remote) {
        add(
          'merge',
          command('lore_branch_merge'),
          () => void desk.execute('lore_branch_merge', { ...repo, branch: branch.name }),
          { disabled: !!conflict || branch.current, icon: 'git-merge' }
        )
        field('lore_branch_set_protected', { branch: branch.name }, ['branch'])
        field(
          'lore_branch_reset',
          { branch: branch.name, expectedLatest: target },
          ['branch'],
          !branch.current || !target || !!conflict
        )
        field('lore_branch_archive', { branch: branch.name }, ['branch'], branch.current || !!conflict)
        add('push', command('lore_push'), () => void desk.execute('lore_push', { ...repo, branch: branch.name }), {
          icon: 'arrow-up'
        })
      }
    }
  }
  if (!path && (revision || (branch && !branch.archived)) && target) {
    field(
      'lore_branch_create_from',
      { branch: '', sourceRevision: target, sourceBranch: source },
      source ? ['sourceRevision', 'sourceBranch'] : ['sourceRevision'],
      { disabled: !!conflict || !ws.head, icon: 'git-branch-plus', separate: true }
    )
  }
  if (revision && !path) {
    copy(
      'copy-revision-info',
      t('copyInformation'),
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
    field('lore_revision_info', { revision: target, includeDelta: true, includeMetadata: true }, ['revision'], {
      separate: true
    })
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
    const fileSource =
      p.target.source ??
      (revision
        ? state().prefs.inspector === 'files'
          ? 'revision-files'
          : 'revision-changes'
        : files?.length
          ? 'local-changes'
          : 'workspace-files')
    const base = desk.status()?.head ?? ws.head
    const merges = desk.externalTools('merge')
    const diffs = desk.externalTools('diff')
    const fullPaths = selected.map((item) => joinWorkspaceFullPath(ws.root, item))

    if (fileSource === 'revision-changes' || fileSource === 'revision-files') {
      // 对齐 Tauri `RevisionFileContextMenu`：打开变更/外部 Diff/在文件树中显示/资源管理器 | 文件历史/还原到修订 | 复制路径
      const revChanges = state().changes ?? []
      const primaryPath = directory ? (paths[0] ?? path) : path
      const primaryChange = revChanges.find((item) => item.path === primaryPath)
      const fileCount = paths.length
      const multiple = fileCount > 1
      const primaryPathLabel = primaryChange?.sourcePath
        ? fmt('status.pathTransition', { source: primaryChange.sourcePath, target: primaryChange.path })
        : primaryPath
      header = {
        title: multiple ? fmt('status.selectedFilesCount', { count: fileCount }) : pathName(primaryPath),
        subtitle: multiple ? fmt('status.primaryFilePath', { path: primaryPathLabel }) : primaryPathLabel
      }
      add(
        'open-change',
        multiple ? t('openChangesForThePrimaryFile') : t('openChanges'),
        () => {
          if (!primaryChange) return
          void controller.inspector('changes').then(() => controller.selectFile(primaryChange))
        },
        { disabled: !primaryChange, icon: 'file-diff' }
      )
      if (primaryChange && revision) {
        const parent = revision.parentIds[state().compareParentIndex] ?? revision.parentIds[0]
        for (const [index, tool] of diffs.entries()) {
          add(
            index === 0 ? 'external' : 'external-' + tool.id,
            t('externalDiff') + ' · ' + tool.name,
            () =>
              void desk.execute('lore_open_external_diff', {
                ...repo,
                tool,
                before: {
                  kind: !parent || primaryChange.action === 'add' ? 'empty' : 'revision',
                  path: primaryChange.sourcePath ?? primaryChange.path,
                  revision: parent ?? undefined,
                  label: word('before')
                },
                after: {
                  kind: primaryChange.action === 'delete' ? 'empty' : 'revision',
                  path: primaryChange.path,
                  revision: revision.revision,
                  label: word('after')
                }
              }),
            { icon: 'external-link' }
          )
        }
      }
      // 只定位仍存在于该修订树的路径，不将已删除路径替换成碰巧排在第一位的文件。
      const available = new Set(revChanges.filter((item) => item.action !== 'delete').map((item) => item.path))
      const visible = paths.filter((item) => available.has(item))
      const canShowInTree = fileSource === 'revision-changes' && visible.length > 0
      add(
        'tree',
        multiple ? fmt('status.showInFileTreeCount', { count: fileCount }) : t('showInFileTree'),
        () => {
          const nextPrimary = visible.includes(primaryPath) ? primaryPath : visible[0]
          desk.revisionSelection.set({
            key: JSON.stringify([ws.root, target, 'files']),
            paths: visible,
            primary: nextPrimary,
            anchor: nextPrimary
          })
          void controller.inspector('files')
        },
        { disabled: !canShowInTree, icon: 'list-tree' }
      )
      add(
        'reveal',
        multiple ? t('showPrimaryFileFileExplorer_f0f1') : t('showInFileExplorer'),
        () => void desk.execute('lore_reveal_workspace_file', { ...repo, relativePath: primaryPath }),
        { icon: 'folder-search' }
      )
      add(
        'history-file',
        multiple ? fmt('status.primaryFileAction', { action: t('fileHistory_2') }) : t('fileHistory_2'),
        () => desk.popup.set({ kind: 'log', path: primaryPath }),
        { disabled: fileCount === 0, icon: 'history', separate: true }
      )
      if (revision) {
        const firstParent = revision.parentIds[0]
        const parentLabel = revision.parentIds.length > 1 ? t('firstParentRevisionState') : t('parentRevisionState')
        add(
          'file-reset',
          t('restoreFileTo') + ' · ' + t('currentRevisionState'),
          () => void desk.execute('lore_file_reset', { ...repo, paths, revision: target }),
          { disabled: !!conflict || fileCount === 0, icon: 'history', detail: target.slice(0, 8) }
        )
        add(
          'file-reset-parent',
          t('restoreFileTo') + ' · ' + parentLabel,
          () => {
            if (firstParent) void desk.execute('lore_file_reset', { ...repo, paths, revision: firstParent })
          },
          {
            disabled: !firstParent || !!conflict || fileCount === 0,
            icon: 'history',
            detail: firstParent ? firstParent.slice(0, 8) : undefined
          }
        )
      }
      copy(
        'copy-path',
        multiple ? fmt('status.copyRelativePathsCount', { count: fileCount }) : t('copyRelativePath'),
        selected.join('\n'),
        true
      )
      copy(
        'copy-full-path',
        multiple ? fmt('status.copyFullPathsCount', { count: fileCount }) : t('copyFullPath'),
        fullPaths.join('\n')
      )
    } else if (fileSource === 'local-changes' && files?.length && file) {
      // 对齐 Tauri `ChangeContextMenu`：打开/外部差异/合并/保存补丁/文件管理器 | 历史/协作锁 | 暂存/取消暂存/丢弃/全部暂存/忽略/可合并性 | 复制路径
      const single = files.length === 1
      const unstaged = files.filter((item) => !item.staged)
      const staged = files.filter((item) => item.staged)
      const textFiles = files.filter((item) => item.contentClassification.kind !== 'binary')
      const allDeleted = files.every((item) => item.status === 'deleted')
      const allHaveExtension = selected.every(hasFileExtension)
      const primaryRelPath = changeFilePath(file)
      const transition = changeFilePathTransition(file)
      const primaryPathLabel = transition
        ? fmt('status.pathTransition', { source: transition.sourcePath, target: transition.targetPath })
        : primaryRelPath
      header = {
        title: single ? file.name : fmt('status.fileCount', { count: files.length }),
        subtitle: single
          ? primaryPathLabel
          : fmt('status.stagedAndUnstaged', { staged: staged.length, unstaged: unstaged.length })
      }
      add(
        'open-file',
        t('open'),
        () => void desk.execute('lore_open_workspace_file', { ...repo, relativePath: primaryRelPath }),
        { disabled: !single || file.status === 'deleted', icon: 'file' }
      )
      for (const [index, tool] of diffs.entries()) {
        add(
          index === 0 ? 'external' : 'external-' + tool.id,
          t('externalDiff') + ' · ' + tool.name,
          () =>
            void desk.execute('lore_open_external_diff', {
              ...repo,
              tool,
              before: {
                kind: !base || file.status === 'added' ? 'empty' : 'revision',
                path: file.previousPath ?? primaryRelPath,
                revision: base ?? undefined,
                label: word('before')
              },
              after: {
                kind: file.status === 'deleted' ? 'empty' : 'workspace',
                path: primaryRelPath,
                label: word('after')
              }
            }),
          { icon: 'external-link' }
        )
      }
      if (conflict && file.conflict) {
        field('lore_write_conflict_resolution', { expectedSession: conflict, path: primaryRelPath }, ['path'], {
          disabled: conflict.kind === 'unknown',
          icon: 'git-merge'
        })
        if (conflict.incomingRevision) {
          for (const [index, tool] of merges.entries()) {
            add(
              index === 0 ? 'merge-external' : 'merge-external-' + tool.id,
              t('externalMerge') + ' · ' + tool.name,
              () =>
                void desk.execute('lore_open_external_merge', {
                  ...repo,
                  path: primaryRelPath,
                  currentRevision: conflict.currentRevision,
                  incomingRevision: conflict.incomingRevision!,
                  tool,
                  labels: { local: word('mine'), remote: word('theirs'), base: word('before'), merged: word('after') }
                }),
              { icon: 'external-link' }
            )
          }
        }
      }
      add(
        'save-patch',
        t('saveAsPatch'),
        async () => {
          try {
            const chunks: string[] = []
            for (const item of textFiles) {
              const result = await gateway.patch(ws.root, item)
              if (result?.patch) chunks.push(result.patch)
            }
            const patch = chunks.join('\n')
            if (!patch) {
              desk.error.set('reader_missing_object')
              return
            }
            const destinationPath = await FileDialog.saveFile({ title: t('saveAsPatch') })
            if (destinationPath)
              await desk.execute('lore_write_patch_file', { destinationPath, patch, replaceExisting: true })
          } catch (e) {
            desk.error.set(failure(e))
          }
        },
        { disabled: textFiles.length === 0, icon: 'save' }
      )
      add(
        'reveal',
        t('showInFileManager'),
        () => void desk.execute('lore_reveal_workspace_file', { ...repo, relativePath: primaryRelPath }),
        { disabled: !single, icon: 'folder-open' }
      )
      add('history-file', t('fileHistory_2'), () => desk.popup.set({ kind: 'log', path: primaryRelPath }), {
        disabled: !single,
        icon: 'history',
        separate: true
      })
      field('lore_lock_file_acquire', { paths: selected, branch: ws.branch }, ['paths', 'branch'], {
        disabled: allDeleted,
        icon: 'lock-keyhole',
        label: t('acquireCollaborativeLock')
      })
      field('lore_lock_file_release', { paths: selected, branch: ws.branch }, ['paths', 'branch'], {
        icon: 'lock-keyhole',
        label: t('releaseMyCollaborativeLocks')
      })
      add('lock-manager', t('openCollaborativeLockManager'), () => desk.popup.set({ kind: 'tools', initial: 5 }), {
        icon: 'settings-2'
      })
      let mutationSeparated = false
      const takeMutationSep = () => {
        if (mutationSeparated) return false
        mutationSeparated = true
        return true
      }
      if (unstaged.length > 0) {
        add(
          'stage',
          unstaged.length > 1 ? `${t('stage')} ${fmt('status.fileCount', { count: unstaged.length })}` : t('stage'),
          () => void desk.stage(unstaged, false),
          { disabled: !!conflict, icon: 'plus', separate: takeMutationSep() }
        )
      }
      if (staged.length > 0) {
        add(
          'unstage',
          staged.length > 1 ? `${t('unstage')} ${fmt('status.fileCount', { count: staged.length })}` : t('unstage'),
          () => void desk.stage(staged, true),
          { disabled: !!conflict, icon: 'minus', separate: takeMutationSep() }
        )
      }
      add(
        'discard',
        files.length > 1 ? fmt('status.discardFilesEllipsis', { count: files.length }) : t('discardChanges'),
        () => void desk.execute('lore_discard_workspace_files', { ...repo, paths, revision: base ?? '' }),
        { disabled: !!conflict || !base, icon: 'trash-2', danger: true, separate: takeMutationSep() }
      )
      const allUnstaged = (desk.status()?.changes ?? []).filter((item) => !item.staged)
      add(
        'stage-all',
        t('stageAll'),
        () => {
          if (allUnstaged.length) void desk.stage(allUnstaged, false)
        },
        { disabled: !!conflict || allUnstaged.length === 0, icon: 'download' }
      )
      add(
        'ignore-repo',
        t('ignoreSelectedPaths'),
        () =>
          void desk.execute('lore_ignore_paths', {
            ...repo,
            paths: selected,
            byExtension: false,
            instanceOnly: false
          }),
        { disabled: !!conflict, icon: 'shield-alert' }
      )
      add(
        'ignore-ext',
        t('ignoreSelectedExtensions'),
        () =>
          void desk.execute('lore_ignore_paths', {
            ...repo,
            paths: selected,
            byExtension: true,
            instanceOnly: false
          }),
        { disabled: !!conflict || !allHaveExtension, icon: 'shield-alert' }
      )
      add(
        'ignore-instance',
        t('ignoreSelectedPathsInstance'),
        () =>
          void desk.execute('lore_ignore_paths', {
            ...repo,
            paths: selected,
            byExtension: false,
            instanceOnly: true
          }),
        { disabled: !!conflict, icon: 'shield-alert' }
      )
      add(
        'ignore-instance-ext',
        t('ignoreSelectedExtensionsInstance'),
        () =>
          void desk.execute('lore_ignore_paths', {
            ...repo,
            paths: selected,
            byExtension: true,
            instanceOnly: true
          }),
        { disabled: !!conflict || !allHaveExtension, icon: 'shield-alert' }
      )
      field('lore_file_unmergeable_set', { paths: selected, decision: 'auto' }, ['paths'], {
        disabled: !!conflict || allDeleted,
        icon: 'git-merge',
        label: t('fileMergeability')
      })
      copy('copy-path', t('copyPath'), selected.join('\n'), true)
      copy('copy-full-path', t('copyFullPath'), fullPaths.join('\n'))
    } else {
      // 对齐 Tauri `WorkspaceFileContextMenu`：打开/文件管理器/复制相对路径/历史 | 暂存/丢弃 | 协作锁 | 忽略路径/扩展名
      const isFile = !directory
      header = { title: pathName(path), subtitle: path }
      if (isFile && !deletedOnly) {
        add(
          'open-file',
          t('openWithDefaultApp'),
          () => void desk.execute('lore_open_workspace_file', { ...repo, relativePath: path }),
          { icon: 'file' }
        )
      }
      add(
        'reveal',
        t('showInFileManager'),
        () => void desk.execute('lore_reveal_workspace_file', { ...repo, relativePath: path }),
        { icon: 'folder-open' }
      )
      copy('copy-path', t('copyRelativePath'), path)
      if (isFile) {
        add('history-file', t('fileHistory'), () => desk.popup.set({ kind: 'log', path }), { icon: 'history' })
      }
      if (file) {
        add('stage', file.staged ? t('unstageFiles') : t('stageFiles'), () => void desk.stage([file], file.staged), {
          disabled: !!conflict,
          icon: file.staged ? 'minus' : 'plus',
          separate: true
        })
        add(
          'discard',
          t('discardLocalChanges'),
          () => void desk.execute('lore_discard_workspace_files', { ...repo, paths, revision: base ?? '' }),
          { disabled: !!conflict || !base, icon: 'history', danger: true }
        )
      }
      if (isFile) {
        field('lore_lock_file_acquire', { paths: [path], branch: ws.branch }, ['paths', 'branch'], {
          disabled: !!deletedOnly,
          icon: 'lock-keyhole',
          separate: true,
          label: t('acquireCollaborativeLock')
        })
        field('lore_lock_file_release', { paths: [path], branch: ws.branch }, ['paths', 'branch'], {
          icon: 'lock-keyhole',
          label: t('releaseCollaborativeLock')
        })
      }
      if (!deletedOnly) {
        add(
          'ignore-repo',
          t('ignoreFilePath'),
          () =>
            void desk.execute('lore_ignore_paths', {
              ...repo,
              paths: [path],
              byExtension: false,
              instanceOnly: false
            }),
          { disabled: !!conflict, icon: 'shield-alert', separate: true }
        )
        if (isFile && hasFileExtension(path)) {
          add(
            'ignore-ext',
            t('ignoreFileExtension'),
            () =>
              void desk.execute('lore_ignore_paths', {
                ...repo,
                paths: [path],
                byExtension: true,
                instanceOnly: false
              }),
            { disabled: !!conflict, icon: 'shield-alert' }
          )
        }
      }
    }
  }
  // 指针触发的菜单跟随点击位置并避开视口边缘。键盘和显式操作按钮也可打开同一套动作。
  if (p.point) {
    return (
      <Menu
        id="object-menu"
        anchor={p.point}
        header={header}
        width={p.ui.language() === 'zh-CN' ? 248 : 308}
        close={close}
        keyboard
        items={rows.map((row) => ({
          id: 'object-' + row.id,
          label: row.text,
          detail: row.detail,
          disabled: row.disabled,
          danger: row.danger,
          run: row.onPress,
          icon: row.icon,
          separate: row.separate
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
