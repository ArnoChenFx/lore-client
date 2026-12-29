import {
  ChevronDown,
  ChevronRight,
  ChevronsUp,
  Copy,
  EyeOff,
  File,
  FileCode2,
  FileImage,
  FileJson2,
  FileSliders,
  Folder,
  FolderOpen,
  History,
  LoaderCircle,
  LockKeyhole,
  LockKeyholeOpen,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search
} from 'lucide-react'
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import { LoreCommandClientError, loadRevisionFiles, loadWorkspaceDirectoryEntries } from '../../../services/lore'
import { changeFilePath, fileLockOwnerLabel, formatPreviewBytes, readErrorMessage } from '../../../shared/lib'
import { IconButton, TextInput, focusMenuItem, type ContextMenuPoint } from '../../../shared/ui'
import type {
  ApplicationMode,
  ChangeFile,
  LoreFileLock,
  RepositoryFileReference,
  ToastMessage,
  WorkspaceDirectoryEntry
} from '../../../types'
import type { WorkspaceLockState } from '../useWorkspaceFileLock'
import {
  buildDemoDirectoryEntries,
  collectDirectoriesWithChanges,
  createDirectoryProjection,
  indexTrackedPaths,
  matchingWorkspacePaths,
  indexWorkspaceChanges,
  resolveWorkspaceTrackingState,
  type WorkspaceFileNode,
  type WorkspaceTrackedIndex
} from '../workspaceFilesModel'

interface WorkspaceFilesPanelProps {
  applicationMode: ApplicationMode
  repositoryPath: string
  headRevision?: string
  changes: ChangeFile[]
  snapshotVersion: string
  refreshing: boolean
  onRefresh: () => Promise<void>
  busy: boolean
  conflictActive: boolean
  selectedLock?: LoreFileLock
  selectedLockState: WorkspaceLockState
  fileLocks?: LoreFileLock[]
  lockAvailable: boolean
  demoFiles?: RepositoryFileReference[]
  selectedFilePath: string | null
  onSelectFile: (entry: WorkspaceDirectoryEntry | null) => void
  onTrackedFilesChange?: (files: ReadonlySet<string> | null) => void
  onOpenFile: (relativePath: string) => void
  onRevealFile: (relativePath: string) => void
  onFileHistory: (relativePath: string) => void
  onStageFile?: (file: ChangeFile, staged: boolean) => void
  onDiscardFile?: (file: ChangeFile) => void
  onIgnorePath?: (relativePath: string, byExtension: boolean) => void
  onAcquireLock?: (relativePath: string) => void
  onReleaseLock?: (relativePath: string) => void
  onNotify: (title: string, detail: string, tone?: ToastMessage['tone']) => void
}

const statusBadges = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R'
} as const

type FileContextMenuRequest = {
  node: WorkspaceFileNode
  version: string
} & ContextMenuPoint

function workspaceEntryIcon(entry: WorkspaceDirectoryEntry) {
  const lower = entry.name.toLocaleLowerCase()
  if (lower.endsWith('.json') || lower.endsWith('.toml') || lower.endsWith('.yaml') || lower.endsWith('.yml')) {
    return <FileJson2 size={14} />
  }
  if (lower.endsWith('.ini') || lower.endsWith('.cfg') || lower.endsWith('.view') || lower.endsWith('.loreignore')) {
    return <FileSliders size={14} />
  }
  if (/\.(png|jpe?g|gif|webp|bmp|tga|dds|exr|svg)$/u.test(lower)) {
    return <FileImage size={14} />
  }
  if (/\.(ts|tsx|js|jsx|rs|cpp|cc|c|h|hpp|cs|py|md|txt|css|html)$/u.test(lower)) {
    return <FileCode2 size={14} />
  }
  return <File size={14} />
}

const VIEWPORT_GAP = 8
// 模块级空数组保持引用稳定，避免 Tauri 模式下每次渲染都重建依赖并循环重置目录加载。
const EMPTY_FILE_LOCKS: LoreFileLock[] = []
const EMPTY_DEMO_FILES: RepositoryFileReference[] = []

function WorkspaceFileContextMenu({
  request,
  lockAvailable,
  lock,
  lockState,
  busy,
  conflictActive,
  onClose,
  onOpenFile,
  onRevealFile,
  onFileHistory,
  onStageFile,
  onDiscardFile,
  onIgnorePath,
  onAcquireLock,
  onReleaseLock,
  onNotify
}: {
  request: FileContextMenuRequest
  lock?: LoreFileLock
  lockState: WorkspaceLockState
  busy: boolean
  conflictActive: boolean
  lockAvailable: boolean
  onClose: () => void
  onOpenFile: (path: string) => void
  onRevealFile: (path: string) => void
  onFileHistory: (path: string) => void
  onStageFile?: (file: ChangeFile, staged: boolean) => void
  onDiscardFile?: (file: ChangeFile) => void
  onIgnorePath?: (path: string, byExtension: boolean) => void
  onAcquireLock?: (path: string) => void
  onReleaseLock?: (path: string) => void
  onNotify: (title: string, detail: string, tone?: ToastMessage['tone']) => void
}) {
  const { t } = useTranslation()
  const menuRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: request.x, top: request.y, ready: false })
  const { node } = request
  const blockedReason = conflictActive
    ? t('workspaceMutationInConflict')
    : busy
      ? t('waitCurrentLoreCommandFinish_8cd5')
      : undefined
  const writeProps = { disabled: Boolean(blockedReason), title: blockedReason }
  const lockReason = busy
    ? t('waitCurrentLoreCommandFinish_8cd5')
    : lockState === 'loading'
      ? t('collaborativeLockStatusLoading')
      : lockState !== 'ready'
        ? t('collaborativeLockStatusUnavailable')
        : undefined
  const isFile = node.entry.kind === 'file'

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    const bounds = menu.getBoundingClientRect()
    setPosition({
      left: Math.max(VIEWPORT_GAP, Math.min(request.x, window.innerWidth - bounds.width - VIEWPORT_GAP)),
      top: Math.max(VIEWPORT_GAP, Math.min(request.y, window.innerHeight - bounds.height - VIEWPORT_GAP)),
      ready: true
    })
  }, [request.x, request.y, lock, lockState, t])
  useEffect(() => {
    const frame = requestAnimationFrame(() => focusMenuItem(menuRef.current, 'first'))
    return () => {
      cancelAnimationFrame(frame)
      if (request.anchor.isConnected) request.anchor.focus({ preventScroll: true })
    }
  }, [request.anchor])

  useEffect(() => {
    const handlePointer = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose()
    }
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault()
        onClose()
        return
      }
      const direction =
        event.key === 'Home'
          ? 'first'
          : event.key === 'End'
            ? 'last'
            : event.key === 'ArrowDown'
              ? 1
              : event.key === 'ArrowUp'
                ? -1
                : null
      if (direction) {
        event.preventDefault()
        focusMenuItem(menuRef.current, direction)
      }
    }
    document.addEventListener('pointerdown', handlePointer, true)
    document.addEventListener('keydown', handleKey)
    window.addEventListener('resize', onClose)
    const handleScroll = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose()
    }
    window.addEventListener('scroll', handleScroll, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointer, true)
      document.removeEventListener('keydown', handleKey)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('scroll', handleScroll, true)
    }
  }, [onClose])

  const run = (action: () => void) => {
    onClose()
    action()
  }

  return createPortal(
    <div
      ref={menuRef}
      className="revision-file-menu"
      role="menu"
      aria-label={node.entry.name}
      style={{ left: position.left, top: position.top, visibility: position.ready ? 'visible' : 'hidden' }}
    >
      <header>
        <strong title={node.entry.name}>{node.entry.name}</strong>
        <small title={node.entry.path}>{node.entry.path}</small>
      </header>
      {isFile && !node.deletedOnly && (
        <button type="button" role="menuitem" onClick={() => run(() => onOpenFile(node.entry.path))}>
          <File size={14} />
          <span>{t('openWithDefaultApp')}</span>
        </button>
      )}
      <button type="button" role="menuitem" onClick={() => run(() => onRevealFile(node.entry.path))}>
        <FolderOpen size={14} />
        <span>{t('showInFileManager')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() =>
          run(async () => {
            try {
              if (!navigator.clipboard?.writeText) throw new Error(t('currentRuntimeWriteClipboard_0377'))
              await navigator.clipboard.writeText(node.entry.path)
              onNotify(t('status.labelCopied', { label: t('relativePath') }), node.entry.path, 'success')
            } catch (error) {
              onNotify(t('status.labelCopyFailed', { label: t('relativePath') }), readErrorMessage(error), 'warning')
            }
          })
        }
      >
        <Copy size={14} />
        <span>{t('copyRelativePath')}</span>
      </button>
      {isFile && (
        <button type="button" role="menuitem" onClick={() => run(() => onFileHistory(node.entry.path))}>
          <History size={14} />
          <span>{t('fileHistory')}</span>
        </button>
      )}
      {node.change && onStageFile && (
        <>
          <hr />
          <button
            type="button"
            role="menuitem"
            {...writeProps}
            onClick={() => run(() => onStageFile(node.change!, !node.change!.staged))}
          >
            {node.change.staged ? <Minus size={14} /> : <Plus size={14} />}
            <span>{node.change.staged ? t('unstageFiles') : t('stageFiles')}</span>
          </button>
        </>
      )}
      {node.change && onDiscardFile && (
        <button type="button" role="menuitem" {...writeProps} onClick={() => run(() => onDiscardFile(node.change!))}>
          <RotateCcw size={14} />
          <span>{t('discardLocalChanges')}</span>
        </button>
      )}
      {isFile && lockAvailable && (onAcquireLock || onReleaseLock) && (
        <>
          <hr />
          {lock && onReleaseLock ? (
            <button
              type="button"
              role="menuitem"
              disabled={Boolean(lockReason)}
              title={lockReason}
              onClick={() => run(() => onReleaseLock(node.entry.path))}
            >
              <LockKeyholeOpen size={14} />
              <span>{t('releaseCollaborativeLock')}</span>
            </button>
          ) : (
            onAcquireLock && (
              <button
                type="button"
                role="menuitem"
                disabled={Boolean(lockReason)}
                title={lockReason}
                onClick={() => run(() => onAcquireLock(node.entry.path))}
              >
                <LockKeyhole size={14} />
                <span>{t('acquireCollaborativeLock')}</span>
              </button>
            )
          )}
        </>
      )}
      {onIgnorePath && !node.deletedOnly && (
        <>
          <hr />
          <button
            type="button"
            role="menuitem"
            {...writeProps}
            onClick={() => run(() => onIgnorePath(node.entry.path, false))}
          >
            <EyeOff size={14} />
            <span>{t('ignoreFilePath')}</span>
          </button>
          {isFile && node.entry.name.lastIndexOf('.') > 0 && !node.entry.name.endsWith('.') && (
            <button
              type="button"
              role="menuitem"
              {...writeProps}
              onClick={() => run(() => onIgnorePath(node.entry.path, true))}
            >
              <EyeOff size={14} />
              <span>{t('ignoreFileExtension')}</span>
            </button>
          )}
        </>
      )}
    </div>,
    document.body
  )
}

/**
 * 工作区本地文件树：按需展开本地目录，并叠加 Lore 变更状态与协作锁标记。
 */
export function WorkspaceFilesPanel({
  applicationMode,
  repositoryPath,
  headRevision,
  changes,
  snapshotVersion,
  onRefresh,
  refreshing,
  busy,
  conflictActive,
  selectedLock,
  selectedLockState,
  fileLocks = EMPTY_FILE_LOCKS,
  lockAvailable,
  demoFiles = EMPTY_DEMO_FILES,
  selectedFilePath,
  onSelectFile,
  onTrackedFilesChange,
  onOpenFile,
  onRevealFile,
  onFileHistory,
  onStageFile,
  onDiscardFile,
  onIgnorePath,
  onAcquireLock,
  onReleaseLock,
  onNotify
}: WorkspaceFilesPanelProps) {
  const { t } = useTranslation()
  const [filter, setFilter] = useState('')
  const [entriesByDir, setEntriesByDir] = useState<Record<string, WorkspaceDirectoryEntry[]>>({})
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set())
  const [errorsByDir, setErrorsByDir] = useState<Record<string, unknown>>({})
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set())
  const [contextMenu, setContextMenu] = useState<FileContextMenuRequest | null>(null)
  const [trackedIndexState, setTrackedIndexState] = useState<{
    key: string
    index: WorkspaceTrackedIndex | null
  } | null>(null)
  const requestEpochRef = useRef(0)
  const trackedKey = `${applicationMode}:${repositoryPath}:${headRevision ?? ''}`
  const trackedIndex = useMemo(() => {
    if (applicationMode === 'browser-demo') return indexTrackedPaths(demoFiles.map(changeFilePath))
    if (!repositoryPath) return null
    if (!headRevision) return indexTrackedPaths([])
    return trackedIndexState?.key === trackedKey ? trackedIndexState.index : null
  }, [applicationMode, demoFiles, headRevision, repositoryPath, trackedIndexState, trackedKey])

  // 按 (repositoryPath, headRevision) 惰性读取一次 HEAD 不可变文件树，用于区分“与 Lore 一致”和“仅本地/已忽略”。
  useEffect(() => {
    if (applicationMode === 'browser-demo' || !repositoryPath || !headRevision) return
    let cancelled = false
    void loadRevisionFiles(repositoryPath, headRevision)
      .then((files) => {
        if (cancelled) return
        setTrackedIndexState({ key: trackedKey, index: indexTrackedPaths(files.map(changeFilePath)) })
      })
      .catch(() => {
        if (cancelled) return
        setTrackedIndexState({ key: trackedKey, index: null })
      })
    return () => {
      cancelled = true
    }
  }, [applicationMode, headRevision, repositoryPath, trackedKey])

  useEffect(() => {
    onTrackedFilesChange?.(trackedIndex?.files ?? null)
  }, [onTrackedFilesChange, trackedIndex])

  const locksByPath = useMemo(() => {
    const map = new Map(fileLocks.map((lock) => [lock.path, lock] as const))
    if (selectedFilePath) {
      if (selectedLock) map.set(selectedFilePath, selectedLock)
      else map.delete(selectedFilePath)
    }
    return map
  }, [fileLocks, selectedFilePath, selectedLock])
  const changeIndex = useMemo(() => indexWorkspaceChanges(changes), [changes])
  const directoryNodes = useMemo(() => createDirectoryProjection(changeIndex), [changeIndex])
  const paths = useMemo(
    () => matchingWorkspacePaths(filter, entriesByDir, changeIndex),
    [filter, entriesByDir, changeIndex]
  )
  const directoriesWithChanges = useMemo(() => collectDirectoriesWithChanges(changes), [changes])

  // 目录请求按当前仓库的快照代次去重；刷新与快速切换时旧请求丢弃，不能污染新选区。
  const pending = useRef(new Set<string>())
  const reconcileSelection = useEffectEvent((directory: string, entries: WorkspaceDirectoryEntry[]) => {
    if (!selectedFilePath) return
    const slash = selectedFilePath.lastIndexOf('/')
    if ((slash < 0 ? '' : selectedFilePath.slice(0, slash)) !== directory) return
    const node = directoryNodes(directory, entries).find(
      (item) => item.entry.path === selectedFilePath && item.entry.kind === 'file'
    )
    // 即使大小和时间相同也重新交给预览面板，确保用户手动刷新后读到新内容。
    onSelectFile(node?.entry ?? null)
  })
  const loadDirectory = async (directoryPath: string, epoch: number) => {
    const request = JSON.stringify([epoch, directoryPath])
    if (!repositoryPath || epoch !== requestEpochRef.current || pending.current.has(request)) return
    pending.current.add(request)
    setLoadingDirs((current) => new Set(current).add(directoryPath))
    try {
      const entries =
        applicationMode === 'browser-demo'
          ? buildDemoDirectoryEntries(directoryPath, demoFiles)
          : await loadWorkspaceDirectoryEntries(repositoryPath, directoryPath)
      if (epoch !== requestEpochRef.current) return
      setEntriesByDir((current) => ({ ...current, [directoryPath]: entries }))
      setErrorsByDir((current) => {
        if (!Object.hasOwn(current, directoryPath)) return current
        const next = { ...current }
        delete next[directoryPath]
        return next
      })
      return entries
    } catch (error) {
      if (epoch !== requestEpochRef.current) return
      // 已删除的父目录可能在扫描与展开之间消失。虚拟目录仍可显示删除清单。
      if (
        error instanceof LoreCommandClientError &&
        error.code === 'workspace_directory_missing' &&
        changeIndex.removedChildren.has(directoryPath)
      )
        return []
      setErrorsByDir((current) => ({ ...current, [directoryPath]: error }))
      // 刷新失败不能继续展示上一次已读取的文件正文。
      return []
    } finally {
      pending.current.delete(request)
      if (epoch === requestEpochRef.current) {
        setLoadingDirs((current) => {
          const next = new Set(current)
          next.delete(directoryPath)
          return next
        })
      }
    }
  }
  const reloadTree = useEffectEvent(async (epoch: number) => {
    // 只刷新已展开的真实目录和当前文件的父目录。父级不存在时从删除清单恢复虚拟树。
    const realDirs = new Set([''])
    for (const dir of expandedDirs) {
      const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : ''
      if (
        Object.hasOwn(entriesByDir, parent) &&
        entriesByDir[parent].some((e) => e.path === dir && e.kind === 'directory')
      )
        realDirs.add(dir)
    }
    if (selectedFilePath?.includes('/') && changeIndex.changesByPath.get(selectedFilePath)?.status !== 'deleted') {
      realDirs.add(selectedFilePath.slice(0, selectedFilePath.lastIndexOf('/')))
    }
    setContextMenu(null)
    setEntriesByDir({})
    setErrorsByDir({})
    setLoadingDirs(new Set())
    // 同时最多两个读取任务，避免展开很多目录后刷新时占满原生工作线程。
    const iterator = realDirs.values()
    const worker = async () => {
      for (const dir of iterator) {
        if (epoch !== requestEpochRef.current) return
        const entries = await loadDirectory(dir, epoch)
        if (epoch === requestEpochRef.current && entries) reconcileSelection(dir, entries)
      }
    }
    await Promise.all([worker(), worker()])
  })
  const [manualRefresh, setManualRefresh] = useState(0)
  useEffect(() => {
    const epoch = requestEpochRef.current + 1
    requestEpochRef.current = epoch
    queueMicrotask(() => {
      if (requestEpochRef.current === epoch) void reloadTree(epoch)
    })
    return () => {
      requestEpochRef.current = epoch + 1
    }
  }, [repositoryPath, snapshotVersion, manualRefresh])
  const refreshTree = () => {
    if (applicationMode === 'browser-demo') setManualRefresh((current) => current + 1)
    else void onRefresh()
  }
  const toggleDirectory = (node: WorkspaceFileNode) => {
    const path = node.entry.path
    const expand = !expandedDirs.has(path)
    setExpandedDirs((current) => {
      const next = new Set(current)
      if (expand) next.add(path)
      else next.delete(path)
      return next
    })
    if (expand && !node.deletedOnly && !Object.hasOwn(entriesByDir, path))
      void loadDirectory(path, requestEpochRef.current)
  }

  const openNodeContextMenu = (
    node: WorkspaceFileNode,
    event: ReactMouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>
  ) => {
    if ('key' in event && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
    event.preventDefault()
    event.stopPropagation()
    if (node.entry.kind === 'file') onSelectFile(node.entry)
    const anchor = event.currentTarget
    const bounds = anchor.getBoundingClientRect()
    const pointer = 'clientX' in event && (event.clientX || event.clientY)
    setContextMenu({
      node,
      version: snapshotVersion,
      x: pointer ? event.clientX : bounds.left + 20,
      y: pointer ? event.clientY : bounds.bottom,
      anchor
    })
  }

  const renderDirectoryChildren = (directoryPath: string, depth: number) => {
    const isLoading = loadingDirs.has(directoryPath)
    // 对象原型上的 constructor 等名称同样是合法目录名。
    const error = Object.hasOwn(errorsByDir, directoryPath) ? errorsByDir[directoryPath] : undefined
    const rawEntries = Object.hasOwn(entriesByDir, directoryPath) ? entriesByDir[directoryPath] : undefined

    if (error) {
      return (
        <div className="workspace-files__notice is-error" style={{ '--tree-depth': depth } as CSSProperties}>
          <span>
            {error instanceof LoreCommandClientError
              ? readErrorMessage(new LoreCommandClientError(error, error.command))
              : readErrorMessage(error)}
          </span>
        </div>
      )
    }

    if (isLoading && !rawEntries) {
      return (
        <div className="workspace-files__notice" style={{ '--tree-depth': depth } as CSSProperties}>
          <LoaderCircle size={13} className="is-spinning" />
          <span>{t('loadingDirectory')}</span>
        </div>
      )
    }

    const mergedNodes = directoryNodes(directoryPath, rawEntries)
    const visibleNodes = paths ? mergedNodes.filter((node) => paths.has(node.entry.path)) : mergedNodes

    if (visibleNodes.length === 0) {
      if (depth === 0) {
        return (
          <div className="workspace-files__empty">
            <Folder size={22} />
            <strong>{paths ? t('noLoadedFilesMatch') : t('emptyDirectory')}</strong>
          </div>
        )
      }
      return (
        <div className="workspace-files__notice" style={{ '--tree-depth': depth } as CSSProperties}>
          <span>{paths ? t('noLoadedFilesMatch') : t('emptyDirectory')}</span>
        </div>
      )
    }

    return visibleNodes.map((node) => {
      const { entry, change } = node
      const tracking = resolveWorkspaceTrackingState(node, trackedIndex, directoriesWithChanges)
      const isLocal = tracking === 'local'
      const trackingHint = change
        ? t('workspaceStateChangedHint')
        : tracking === 'changed'
          ? t('workspaceStateChangedHint')
          : tracking === 'local'
            ? t('workspaceStateLocalHint')
            : tracking === 'tracked'
              ? t('workspaceStateTrackedHint')
              : ''
      const rowTitle = trackingHint ? `${entry.path}\n${trackingHint}` : entry.path
      const depthStyle = { '--tree-depth': depth } as CSSProperties
      if (entry.kind === 'directory') {
        const expanded = expandedDirs.has(entry.path)
        const dirLoading = loadingDirs.has(entry.path)
        const hasChangesInside = directoriesWithChanges.has(entry.path)
        return (
          <div key={`dir:${entry.path}`} className="workspace-files__group">
            <button
              type="button"
              className={['workspace-files__row', 'is-directory', isLocal ? 'is-local' : ''].filter(Boolean).join(' ')}
              style={depthStyle}
              aria-expanded={expanded}
              title={rowTitle}
              onClick={() => toggleDirectory(node)}
              onContextMenu={(event) => openNodeContextMenu(node, event)}
              onKeyDown={(event) => openNodeContextMenu(node, event)}
            >
              {dirLoading ? (
                <LoaderCircle size={12} className="is-spinning" />
              ) : expanded ? (
                <ChevronDown size={12} />
              ) : (
                <ChevronRight size={12} />
              )}
              {expanded ? <FolderOpen size={14} /> : <Folder size={14} />}
              <span className="workspace-files__name">{entry.name}</span>
              {hasChangesInside && <i className="workspace-files__change-dot" aria-hidden="true" />}
              {isLocal && <em className="workspace-files__local-tag">{t('workspaceStateLocal')}</em>}
            </button>
            {expanded && renderDirectoryChildren(entry.path, depth + 1)}
          </div>
        )
      }

      const selected = selectedFilePath === entry.path
      const lock = locksByPath.get(entry.path)
      return (
        <button
          key={`file:${entry.path}`}
          type="button"
          className={[
            'workspace-files__row',
            'is-file',
            selected ? 'is-selected' : '',
            change ? `is-${change.status}` : isLocal ? 'is-local' : ''
          ]
            .filter(Boolean)
            .join(' ')}
          style={depthStyle}
          aria-pressed={selected}
          title={rowTitle}
          onClick={() => onSelectFile(entry)}
          onDoubleClick={() => {
            if (!node.deletedOnly) onOpenFile(entry.path)
          }}
          onContextMenu={(event) => openNodeContextMenu(node, event)}
          onKeyDown={(event) => openNodeContextMenu(node, event)}
        >
          <span className="workspace-files__spacer" aria-hidden="true" />
          {workspaceEntryIcon(entry)}
          <span className="workspace-files__name">{entry.name}</span>
          {lock && (
            <span className="workspace-files__lock" title={fileLockOwnerLabel(lock.owner)}>
              <LockKeyhole size={12} />
            </span>
          )}
          {change && <em className={`workspace-files__status is-${change.status}`}>{statusBadges[change.status]}</em>}
          {isLocal && <em className="workspace-files__local-tag">{t('workspaceStateLocal')}</em>}
          {!node.deletedOnly && <small className="workspace-files__size">{formatPreviewBytes(entry.size)}</small>}
        </button>
      )
    })
  }

  return (
    <section className="workspace-files" aria-label={t('workspaceFiles')}>
      <header className="workspace-files__header">
        <label className="workspace-files__filter composite-input">
          <Search size={13} aria-hidden="true" />
          <TextInput
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={t('filterLoadedWorkspaceFiles')}
            aria-label={t('filterLoadedWorkspaceFiles')}
          />
        </label>
        <div className="workspace-files__actions">
          <IconButton
            icon={<RefreshCw size={14} className={loadingDirs.has('') ? 'is-spinning' : ''} />}
            label={t('refresh')}
            disabled={busy || refreshing || loadingDirs.has('')}
            onClick={refreshTree}
          />
          <IconButton
            icon={<ChevronsUp size={14} />}
            label={t('collapseAllFolders')}
            disabled={expandedDirs.size === 0}
            onClick={() => setExpandedDirs(new Set())}
          />
        </div>
      </header>

      <div className="workspace-files__tree" role="group" aria-label={t('localFiles')}>
        {renderDirectoryChildren('', 0)}
      </div>

      {contextMenu && contextMenu.version === snapshotVersion && (
        <WorkspaceFileContextMenu
          request={contextMenu}
          busy={busy || refreshing}
          conflictActive={conflictActive}
          lock={selectedLock}
          lockState={selectedFilePath === contextMenu.node.entry.path ? selectedLockState : 'loading'}
          lockAvailable={lockAvailable}
          onClose={() => setContextMenu(null)}
          onOpenFile={onOpenFile}
          onRevealFile={onRevealFile}
          onFileHistory={onFileHistory}
          onStageFile={onStageFile}
          onDiscardFile={onDiscardFile}
          onIgnorePath={onIgnorePath}
          onAcquireLock={onAcquireLock}
          onReleaseLock={onReleaseLock}
          onNotify={onNotify}
        />
      )}
    </section>
  )
}
