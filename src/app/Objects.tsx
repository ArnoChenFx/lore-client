import { Clipboard, Scroll, Text, View, computed, token } from 'nsh'
import { FileDialog } from 'nsh/desktop'

import { nativeTimestamp, pathName } from '../features/native-reader/layout'
import { branchFor } from '../features/native-reader/navigation'
import type { Command } from '../services/lore/nativeGateway'
import { changeFilePath, changeFileOperationPaths, changeFilePathTransition } from '../shared/portable'
import { Badge, Menu, type Glyph } from '../ui/Surface'
import { Action, Note, type UI, focusGroup } from '../ui/ui'
import { useRead } from '../views/Preview'
import { failure, type MenuAnchor, type Target } from './desk'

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
  submenu?: ActionRow[]
}

export function ObjectActions(p: { ui: UI; target: Target; point?: MenuAnchor; align?: 'start' | 'end' }) {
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
    options?:
      | boolean
      | {
          disabled?: boolean
          icon?: Glyph
          separate?: boolean
          danger?: boolean
          detail?: string
          submenu?: ActionRow[]
        }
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
      submenu: opts.submenu,
      onPress: () => {
        close()
        action()
      }
    })
  }
  const subRow = (
    id: string,
    text: string,
    action: () => void,
    options?: { disabled?: boolean; icon?: Glyph; separate?: boolean; danger?: boolean; detail?: string }
  ): ActionRow => ({
    id,
    text,
    detail: options?.detail,
    icon: options?.icon,
    separate: options?.separate,
    danger: options?.danger,
    disabled: options?.disabled,
    onPress: () => {
      close()
      action()
    }
  })
  const field = (
    op: Command,
    values: Record<string, unknown>,
    fixed: string[] = [],
    options?: boolean | { disabled?: boolean; icon?: Glyph; separate?: boolean; danger?: boolean; label?: string }
  ) => {
    const opts = typeof options === 'boolean' ? { disabled: options } : (options ?? {})
    add(op, opts.label ?? command(op), () => desk.form(op, values, fixed), {
      disabled: opts.disabled,
      icon: opts.icon,
      separate: opts.separate,
      danger: opts.danger
    })
  }
  const copy = (id: string, text: string, value: string, separate = false) =>
    add(id, text, () => void Clipboard.writeText(value), { icon: 'copy', separate })
  const browse = () => {
    desk.activate('history')
    const entry = ws.entries.find((item) => item.revision === target)
    if (entry) void controller.selectRevision(entry)
    else void controller.browse(target)
  }
  if (tag && !path) {
    // 对齐 Tauri `TagContextMenu`：定位与查看详情 | 编辑与删除 | 复制信息与名称
    header = {
      title: tag.name,
      subtitle: `${tag.branch} · ${tag.revision.slice(0, 8)}`
    }
    add('locate', t('locateRevisionInHistory'), browse, { disabled: !target, icon: 'history' })
    add('tag-details', t('viewTagDetails'), () => desk.popup.set({ kind: 'tagDetails', tag }), { icon: 'info' })
    field('lore_tag_update', { tagId: tag.id, name: tag.name, message: tag.message }, ['tagId'], {
      icon: 'pencil',
      separate: true
    })
    add(
      'delete-tag',
      command('lore_tag_delete'),
      () => void desk.execute('lore_tag_delete', { ...repo, tagId: tag.id }),
      { icon: 'trash-2', danger: true }
    )
    copy('copy-tag', t('copyTagName'), tag.name, true)
    copy('copy-revision', t('copyRevisionId'), target)
    copy(
      'copy-tag-info',
      t('copyTagInformation'),
      fmt('status.tagClipboardInfo', {
        name: tag.name,
        branch: tag.branch,
        revision: tag.revision,
        message: tag.message || t('noTagDescription')
      })
    )
  } else if (branch && !path) {
    // 对齐 Tauri `VersionContextMenu`（本地 / 远端 / 已归档分支）
    header = {
      title: branch.name,
      subtitle: `${t(branch.archived ? 'archivedBranches' : branch.remote ? 'remote' : 'local')}${target ? ' · ' + target.slice(0, 8) : ''}`
    }
    if (branch.archived) {
      add('locate', t('locateRevisionInHistory'), browse, { disabled: !target, icon: 'history' })
      field('lore_tag_create', { branch: source, revision: target }, source ? ['branch', 'revision'] : ['revision'], {
        disabled: !target,
        icon: 'tag'
      })
      add('unarchive-disabled', word('unarchiveUnavailable'), () => {}, {
        disabled: true,
        icon: 'archive',
        separate: true
      })
      copy('copy-branch', t('copyBranchName'), branch.name, true)
      if (target) copy('copy-revision', t('copyRevisionId'), target)
    } else {
      add(
        'checkout',
        branch.remote ? t('switchAndAttachRemoteBranch') : command('lore_branch_switch'),
        () => void desk.executeDirect('lore_branch_switch', { ...repo, branch: branch.name }),
        {
          disabled: !!conflict || branch.current,
          icon: branch.remote ? 'cloud' : 'git-branch',
          detail: branch.current ? t('current') : undefined
        }
      )
      add('locate', t('locateRevisionInHistory'), browse, { disabled: !target, icon: 'history' })
      add(
        'merge',
        `${command('lore_branch_merge')} → ${ws.branch}`,
        () => void desk.execute('lore_branch_merge', { ...repo, branch: branch.name }),
        { disabled: !!conflict || branch.current, icon: 'git-merge', separate: true }
      )
      field(
        'lore_branch_create_from',
        { branch: '', sourceRevision: target, sourceBranch: source },
        source ? ['sourceRevision', 'sourceBranch'] : ['sourceRevision'],
        { disabled: !!conflict || !ws.head || !target, icon: 'git-branch-plus' }
      )
      field('lore_tag_create', { branch: source, revision: target }, source ? ['branch', 'revision'] : ['revision'], {
        disabled: !target,
        icon: 'tag'
      })
      if (!branch.remote) {
        add(
          'push',
          `${command('lore_push')} (${branch.name})`,
          () => void desk.executeDirect('lore_push', { ...repo, branch: branch.name }),
          {
            icon: 'arrow-up',
            separate: true
          }
        )
        field('lore_branch_set_protected', { branch: branch.name }, ['branch'], { icon: 'shield-check' })
        field('lore_branch_reset', { branch: branch.name, expectedLatest: target }, ['branch'], {
          disabled: !branch.current || !target || !!conflict,
          icon: 'history'
        })
        field('lore_branch_archive', { branch: branch.name }, ['branch'], {
          disabled: branch.current || !!conflict,
          icon: 'archive',
          separate: true,
          danger: true
        })
      }
      field('lore_branch_info', { branch: branch.name }, ['branch'], { icon: 'info', separate: true })
      field('lore_branch_diff', { source: branch.name, target: ws.branch }, [], { icon: 'git-compare-arrows' })
      copy('copy-branch', t('copyBranchName'), branch.name, true)
      if (target) copy('copy-revision', t('copyRevisionId'), target)
    }
  } else if (revision && !path) {
    // 对齐 Tauri `VersionContextMenu`（Revision 菜单）：检查器打开 / 检出 / 拣选 / 撤销 / 新建分支与标签 / 高级修订工具 / 复制
    const isCurrentHead = target === ws.head
    const revTitle = revision.message.split('\n')[0] || t('nativeNoMessage')
    header = {
      title: revTitle,
      subtitle: `${target.slice(0, 8)} · ${revision.authorIdentity}`
    }
    add(
      'locate',
      t('openInInspector'),
      () => {
        desk.activate('history')
        void controller.selectRevision(revision)
      },
      { icon: 'file-search' }
    )
    if (source) {
      add(
        'lore_revision_checkout',
        command('lore_revision_checkout'),
        () => void desk.executeDirect('lore_revision_checkout', { ...repo, branch: source, revision: target }),
        { disabled: !!conflict || isCurrentHead, icon: 'git-branch', separate: true }
      )
    } else {
      field('lore_revision_checkout', { branch: source, revision: target }, ['revision'], {
        disabled: !!conflict || isCurrentHead,
        icon: 'git-branch',
        separate: true
      })
    }
    add(
      'cherry',
      fmt('status.cherryPickOnto', { branch: ws.branch || t('currentBranch') }),
      () => void desk.execute('lore_revision_cherry_pick', { ...repo, revision: target }),
      { disabled: !!conflict || isCurrentHead, icon: 'git-merge' }
    )
    add(
      'revert',
      command('lore_revision_revert'),
      () => void desk.execute('lore_revision_revert', { ...repo, revision: target }),
      { disabled: !!conflict, icon: 'history' }
    )
    field(
      'lore_branch_create_from',
      { branch: '', sourceRevision: target, sourceBranch: source },
      source ? ['sourceRevision', 'sourceBranch'] : ['sourceRevision'],
      { disabled: !!conflict || !ws.head, icon: 'git-branch-plus', separate: true }
    )
    field('lore_tag_create', { branch: source, revision: target }, source ? ['branch', 'revision'] : ['revision'], {
      icon: 'tag'
    })
    field('lore_revision_info', { revision: target, includeDelta: true, includeMetadata: true }, ['revision'], {
      icon: 'info',
      separate: true
    })
    field('lore_metadata_list', { scope: 'revision', revision: target }, ['scope', 'revision'], { icon: 'database' })
    field('lore_revision_amend', { branch: ws.branch, message: revision.message }, ['branch'], {
      disabled: !isCurrentHead || !!conflict || !ws.branches.some((b) => b.current && b.latest === target),
      icon: 'pencil'
    })
    field('lore_revision_bisect', { start: target, end: ws.head }, [], {
      disabled: !!conflict,
      icon: 'sliders-horizontal'
    })
    field('lore_revision_restore', { message: revision.message }, [], {
      disabled: !!conflict || !isCurrentHead || ws.remoteState !== 'online',
      icon: 'history'
    })
    copy('copy-revision', t('copyRevisionId'), target, true)
    copy(
      'copy-revision-info',
      t('copyInformation'),
      [
        `Revision: ${revision.revision}`,
        `Author: ${revision.authorIdentity}`,
        `Date: ${nativeTimestamp(revision.committedAt)}`,
        source ? `Branch: ${source}` : '',
        revision.message
      ]
        .filter(Boolean)
        .join('\n')
    )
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
      const changesLoaded =
        state().changes !== null && (!revision || state().changesRevision?.revision === revision.revision)
      const revChanges = changesLoaded ? (state().changes ?? []) : []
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
          void controller.inspector('changes').then(() => {
            const match = (state().changes ?? []).find((item) => item.path === primaryPath) ?? primaryChange
            if (match) return controller.selectFile(match)
          })
        },
        { disabled: changesLoaded && !primaryChange, icon: 'file-diff' }
      )
      if (primaryChange && revision) {
        const parent = revision.parentIds[state().compareParentIndex] ?? revision.parentIds[0]
        for (const [index, tool] of diffs.entries()) {
          add(
            index === 0 ? 'external' : 'external-' + tool.id,
            t('externalDiff') + ' · ' + tool.name,
            () =>
              void desk.executeDirect('lore_open_external_diff', {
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
      if (fileSource === 'revision-changes') {
        const available = new Set(revChanges.filter((item) => item.action !== 'delete').map((item) => item.path))
        const visible = paths.filter((item) => available.has(item))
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
          { disabled: visible.length === 0, icon: 'list-tree' }
        )
      }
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
      const diffRows: ActionRow[] = diffs.map((tool, index) =>
        subRow(
          index === 0 ? 'external' : 'external-' + tool.id,
          diffs.length === 1 ? t('externalDiff') + ' · ' + tool.name : tool.name,
          () =>
            void desk.executeDirect('lore_open_external_diff', {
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
      )
      if (diffRows.length === 1) rows.push(diffRows[0])
      else if (diffRows.length > 1) {
        add('external-diff-menu', t('externalDiff'), () => {}, { icon: 'external-link', submenu: diffRows })
      }
      if (conflict && file.conflict) {
        field('lore_write_conflict_resolution', { expectedSession: conflict, path: primaryRelPath }, ['path'], {
          disabled: conflict.kind === 'unknown',
          icon: 'git-merge'
        })
        if (conflict.incomingRevision) {
          const mergeRows: ActionRow[] = merges.map((tool, index) =>
            subRow(
              index === 0 ? 'merge-external' : 'merge-external-' + tool.id,
              merges.length === 1 ? t('externalMerge') + ' · ' + tool.name : tool.name,
              () =>
                void desk.executeDirect('lore_open_external_merge', {
                  ...repo,
                  path: primaryRelPath,
                  currentRevision: conflict.currentRevision,
                  incomingRevision: conflict.incomingRevision!,
                  tool,
                  labels: { local: word('mine'), remote: word('theirs'), base: word('before'), merged: word('after') }
                }),
              { icon: 'external-link' }
            )
          )
          if (mergeRows.length === 1) rows.push(mergeRows[0])
          else if (mergeRows.length > 1) {
            add('external-merge-menu', t('externalMerge'), () => {}, { icon: 'external-link', submenu: mergeRows })
          }
        }
      }
      add(
        'save-patch',
        t('saveAsPatch'),
        () => {
          void (async () => {
            try {
              const chunks: string[] = []
              for (const item of textFiles) {
                const result = await gateway.patchDirect(ws.root, item)
                if (result?.patch) chunks.push(result.patch)
              }
              const patch = chunks.join('\n')
              if (!patch) {
                desk.error.set('reader_missing_object')
                return
              }
              const destinationPath = await FileDialog.saveFile({ title: t('saveAsPatch') })
              if (destinationPath)
                await desk.executeDirect('lore_write_patch_file', { destinationPath, patch, replaceExisting: true })
            } catch (e) {
              desk.error.set(failure(e))
            }
          })()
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
      const primaryLock = desk.locks().get(primaryRelPath)
      add('lock-menu', t('collaborativeLocks'), () => {}, {
        icon: 'lock-keyhole',
        detail: primaryLock ? primaryLock.owner || t('unidentifiedFileLockOwner') : undefined,
        submenu: [
          subRow(
            'lore_lock_file_acquire',
            t('acquireCollaborativeLock'),
            () => void desk.executeDirect('lore_lock_file_acquire', { ...repo, branch: ws.branch, paths: selected }),
            { disabled: allDeleted || !ws.branch, icon: 'lock-keyhole' }
          ),
          subRow(
            'lore_lock_file_release',
            t('releaseMyCollaborativeLocks'),
            () => void desk.executeDirect('lore_lock_file_release', { ...repo, branch: ws.branch, paths: selected }),
            { disabled: !ws.branch, icon: 'lock-keyhole' }
          ),
          subRow(
            'lock-manager',
            t('openCollaborativeLockManager'),
            () => desk.popup.set({ kind: 'tools', initial: 4 }),
            {
              icon: 'settings-2',
              separate: true
            }
          )
        ]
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
      // 仅在打开菜单时做 O(1) 存在性探测，实际点击“全部暂存”时再收集未暂存数组，避免万级变更右键卡顿。
      const hasUnstaged = (desk.status()?.changes ?? []).some((item) => !item.staged)
      add(
        'stage-all',
        t('stageAll'),
        () => {
          const allUnstaged = (desk.status()?.changes ?? []).filter((item) => !item.staged)
          if (allUnstaged.length) void desk.stage(allUnstaged, false)
        },
        { disabled: !!conflict || !hasUnstaged, icon: 'download' }
      )
      add('ignore-menu', t('ignore'), () => {}, {
        disabled: !!conflict,
        icon: 'shield-alert',
        submenu: [
          subRow(
            'ignore-repo',
            t('ignoreSelectedPaths'),
            () =>
              void desk.executeDirect('lore_ignore_paths', {
                ...repo,
                paths: selected,
                byExtension: false,
                instanceOnly: false
              }),
            { disabled: !!conflict, icon: 'shield-alert' }
          ),
          subRow(
            'ignore-ext',
            t('ignoreSelectedExtensions'),
            () =>
              void desk.executeDirect('lore_ignore_paths', {
                ...repo,
                paths: selected,
                byExtension: true,
                instanceOnly: false
              }),
            { disabled: !!conflict || !allHaveExtension, icon: 'shield-alert' }
          ),
          subRow(
            'ignore-instance',
            t('ignoreSelectedPathsInstance'),
            () =>
              void desk.executeDirect('lore_ignore_paths', {
                ...repo,
                paths: selected,
                byExtension: false,
                instanceOnly: true
              }),
            { disabled: !!conflict, icon: 'shield-alert', separate: true }
          ),
          subRow(
            'ignore-instance-ext',
            t('ignoreSelectedExtensionsInstance'),
            () =>
              void desk.executeDirect('lore_ignore_paths', {
                ...repo,
                paths: selected,
                byExtension: true,
                instanceOnly: true
              }),
            { disabled: !!conflict || !allHaveExtension, icon: 'shield-alert' }
          )
        ]
      })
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
        const fileLock = desk.locks().get(path)
        add(
          'lore_lock_file_acquire',
          t('acquireCollaborativeLock'),
          () => void desk.executeDirect('lore_lock_file_acquire', { ...repo, branch: ws.branch, paths: [path] }),
          { disabled: !!deletedOnly || !ws.branch, icon: 'lock-keyhole', separate: true }
        )
        add(
          'lore_lock_file_release',
          t('releaseCollaborativeLock'),
          () => void desk.executeDirect('lore_lock_file_release', { ...repo, branch: ws.branch, paths: [path] }),
          {
            disabled: !ws.branch,
            icon: 'lock-keyhole',
            detail: fileLock ? fileLock.owner || t('unidentifiedFileLockOwner') : undefined
          }
        )
      }
      if (!deletedOnly) {
        add(
          'ignore-repo',
          t('ignoreFilePath'),
          () =>
            void desk.executeDirect('lore_ignore_paths', {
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
              void desk.executeDirect('lore_ignore_paths', {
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
  const toMenuItem = (row: ActionRow) => ({
    id: 'object-' + row.id,
    label: row.text,
    detail: row.detail,
    disabled: row.disabled,
    danger: row.danger,
    run: row.onPress,
    icon: row.icon,
    separate: row.separate,
    submenu: row.submenu?.map((child) => ({
      id: 'object-' + child.id,
      label: child.text,
      detail: child.detail,
      disabled: child.disabled,
      danger: child.danger,
      run: child.onPress,
      icon: child.icon,
      separate: child.separate
    }))
  })
  // 指针触发的菜单跟随点击位置并避开视口边缘。键盘和显式操作按钮也可打开同一套动作。
  if (p.point) {
    return (
      <Menu
        id="object-menu"
        anchor={p.point}
        align={p.align}
        header={header}
        width={p.ui.language() === 'zh-CN' ? 248 : 308}
        close={close}
        keyboard
        items={rows.map(toMenuItem)}
      />
    )
  }
  const flatRows = rows.flatMap((row) => (row.submenu?.length ? row.submenu : [row]))
  const focus = focusGroup(
    () => flatRows.length,
    (index) => !!flatRows[index].disabled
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
        <Each of={flatRows} key={(row) => row.id}>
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
  const entries = computed(() => state().workspace?.entries)
  const historyByRev = computed(() => {
    const map = new Map<string, { message: string; authorIdentity: string; committedAt: number | null }>()
    for (const entry of entries() ?? []) {
      map.set(entry.revision, entry)
    }
    return map
  })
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
                  disabled={!!desk.busy() || !!desk.status()?.conflict}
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
