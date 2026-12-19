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
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import { loadWorkspaceDirectoryEntries } from '../../../services/lore'
import { fileLockOwnerLabel, formatPreviewBytes, readErrorMessage } from '../../../shared/lib'
import { IconButton, type ContextMenuPoint } from '../../../shared/ui'
import type {
  ApplicationMode,
  ChangeFile,
  LoreFileLock,
  RepositoryFileReference,
  ToastMessage,
  WorkspaceDirectoryEntry
} from '../../../types'
import {
  buildDemoDirectoryEntries,
  collectDirectoriesWithChanges,
  mergeDirectoryEntriesWithChanges,
  type WorkspaceFileNode
} from '../workspaceFilesModel'

interface WorkspaceFilesPanelProps {
  applicationMode: ApplicationMode
  repositoryPath: string
  changes: ChangeFile[]
  fileLocks?: LoreFileLock[]
  lockAvailable: boolean
  demoFiles?: RepositoryFileReference[]
  selectedFilePath: string | null
  onSelectFile: (entry: WorkspaceDirectoryEntry | null) => void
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
  lock?: LoreFileLock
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
  const { node, lock } = request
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
  }, [request.x, request.y])

  useEffect(() => {
    const handlePointer = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose()
    }
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('pointerdown', handlePointer, true)
    document.addEventListener('keydown', handleKey)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('pointerdown', handlePointer, true)
      document.removeEventListener('keydown', handleKey)
      window.removeEventListener('resize', onClose)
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
          run(() => {
            void navigator.clipboard?.writeText(node.entry.path)
            onNotify(t('userCodeCopied'), node.entry.path)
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
            onClick={() => run(() => onStageFile(node.change!, !node.change!.staged))}
          >
            {node.change.staged ? <Minus size={14} /> : <Plus size={14} />}
            <span>{node.change.staged ? t('unstageFiles') : t('stageFiles')}</span>
          </button>
        </>
      )}
      {node.change && onDiscardFile && (
        <button type="button" role="menuitem" onClick={() => run(() => onDiscardFile(node.change!))}>
          <RotateCcw size={14} />
          <span>{t('discardLocalChanges')}</span>
        </button>
      )}
      {isFile && lockAvailable && (onAcquireLock || onReleaseLock) && (
        <>
          <hr />
          {lock && onReleaseLock ? (
            <button type="button" role="menuitem" onClick={() => run(() => onReleaseLock(node.entry.path))}>
              <LockKeyholeOpen size={14} />
              <span>{t('releaseCollaborativeLock')}</span>
            </button>
          ) : (
            onAcquireLock && (
              <button type="button" role="menuitem" onClick={() => run(() => onAcquireLock(node.entry.path))}>
                <LockKeyhole size={14} />
                <span>{t('acquireCollaborativeLock')}</span>
              </button>
            )
          )}
        </>
      )}
      {onIgnorePath && (
        <>
          <hr />
          <button type="button" role="menuitem" onClick={() => run(() => onIgnorePath(node.entry.path, false))}>
            <EyeOff size={14} />
            <span>{t('ignoreFilePath')}</span>
          </button>
          {isFile && node.entry.name.includes('.') && (
            <button type="button" role="menuitem" onClick={() => run(() => onIgnorePath(node.entry.path, true))}>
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
  changes,
  fileLocks = EMPTY_FILE_LOCKS,
  lockAvailable,
  demoFiles = EMPTY_DEMO_FILES,
  selectedFilePath,
  onSelectFile,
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
  const [errorsByDir, setErrorsByDir] = useState<Record<string, string>>({})
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set())
  const [contextMenu, setContextMenu] = useState<FileContextMenuRequest | null>(null)
  const requestEpochRef = useRef(0)

  const locksByPath = useMemo(() => new Map(fileLocks.map((lock) => [lock.path, lock] as const)), [fileLocks])
  const directoriesWithChanges = useMemo(() => collectDirectoriesWithChanges(changes), [changes])

  const loadDirectory = useCallback(
    async (directoryPath: string, epoch: number) => {
      if (!repositoryPath) return
      if (applicationMode === 'browser-demo') {
        const demoEntries = buildDemoDirectoryEntries(directoryPath, demoFiles)
        if (epoch !== requestEpochRef.current) return
        setEntriesByDir((current) => ({ ...current, [directoryPath]: demoEntries }))
        setErrorsByDir((current) => {
          if (!(directoryPath in current)) return current
          const next = { ...current }
          delete next[directoryPath]
          return next
        })
        return
      }

      setLoadingDirs((current) => {
        const next = new Set(current)
        next.add(directoryPath)
        return next
      })
      try {
        const entries = await loadWorkspaceDirectoryEntries(repositoryPath, directoryPath)
        if (epoch !== requestEpochRef.current) return
        setEntriesByDir((current) => ({ ...current, [directoryPath]: entries }))
        setErrorsByDir((current) => {
          if (!(directoryPath in current)) return current
          const next = { ...current }
          delete next[directoryPath]
          return next
        })
      } catch (error) {
        if (epoch !== requestEpochRef.current) return
        setErrorsByDir((current) => ({ ...current, [directoryPath]: readErrorMessage(error) }))
      } finally {
        if (epoch === requestEpochRef.current) {
          setLoadingDirs((current) => {
            if (!current.has(directoryPath)) return current
            const next = new Set(current)
            next.delete(directoryPath)
            return next
          })
        }
      }
    },
    [applicationMode, demoFiles, repositoryPath]
  )

  useEffect(() => {
    requestEpochRef.current += 1
    const epoch = requestEpochRef.current
    // 状态重置放在内联 async 函数中，确保切换仓库时与首次异步读取保持一致时序。
    void (async () => {
      setEntriesByDir({})
      setErrorsByDir({})
      setLoadingDirs(new Set())
      setExpandedDirs(new Set())
      setContextMenu(null)
      await loadDirectory('', epoch)
    })()
  }, [loadDirectory, repositoryPath])

  const refreshTree = () => {
    requestEpochRef.current += 1
    const epoch = requestEpochRef.current
    const directoriesToReload = ['', ...expandedDirs]
    setEntriesByDir({})
    setErrorsByDir({})
    for (const dir of directoriesToReload) {
      void loadDirectory(dir, epoch)
    }
  }

  const toggleDirectory = (directoryPath: string) => {
    const willExpand = !expandedDirs.has(directoryPath)
    setExpandedDirs((current) => {
      const next = new Set(current)
      if (willExpand) next.add(directoryPath)
      else next.delete(directoryPath)
      return next
    })
    if (willExpand && !(directoryPath in entriesByDir) && !loadingDirs.has(directoryPath)) {
      void loadDirectory(directoryPath, requestEpochRef.current)
    }
  }

  const normalizedFilter = filter.trim().toLocaleLowerCase()

  const matchesFilter = (node: WorkspaceFileNode): boolean => {
    if (!normalizedFilter) return true
    if (
      node.entry.name.toLocaleLowerCase().includes(normalizedFilter) ||
      node.entry.path.toLocaleLowerCase().includes(normalizedFilter)
    ) {
      return true
    }
    if (node.entry.kind === 'directory' && node.entry.path in entriesByDir) {
      const children = mergeDirectoryEntriesWithChanges(node.entry.path, entriesByDir[node.entry.path], changes)
      return children.some((child) => matchesFilter(child))
    }
    return false
  }

  const openNodeContextMenu = (node: WorkspaceFileNode, event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setContextMenu({
      node,
      lock: node.entry.kind === 'file' ? locksByPath.get(node.entry.path) : undefined,
      x: event.clientX,
      y: event.clientY,
      anchor: event.currentTarget
    })
  }

  const renderDirectoryChildren = (directoryPath: string, depth: number) => {
    const isLoading = loadingDirs.has(directoryPath)
    const error = errorsByDir[directoryPath]
    const rawEntries = entriesByDir[directoryPath]

    if (error) {
      return (
        <div className="workspace-files__notice is-error" style={{ '--tree-depth': depth } as CSSProperties}>
          <span>{error}</span>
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

    const mergedNodes = mergeDirectoryEntriesWithChanges(directoryPath, rawEntries ?? [], changes)
    const visibleNodes = mergedNodes.filter(matchesFilter)

    if (visibleNodes.length === 0) {
      if (depth === 0) {
        return (
          <div className="workspace-files__empty">
            <Folder size={22} />
            <strong>{normalizedFilter ? t('noMatchingFiles') : t('emptyDirectory')}</strong>
          </div>
        )
      }
      return (
        <div className="workspace-files__notice" style={{ '--tree-depth': depth } as CSSProperties}>
          <span>{normalizedFilter ? t('noMatchingFiles') : t('emptyDirectory')}</span>
        </div>
      )
    }

    return visibleNodes.map((node) => {
      const { entry, change } = node
      const depthStyle = { '--tree-depth': depth } as CSSProperties
      if (entry.kind === 'directory') {
        const expanded = expandedDirs.has(entry.path)
        const dirLoading = loadingDirs.has(entry.path)
        const hasChangesInside = directoriesWithChanges.has(entry.path)
        return (
          <div key={`dir:${entry.path}`} className="workspace-files__group">
            <button
              type="button"
              className="workspace-files__row is-directory"
              style={depthStyle}
              aria-expanded={expanded}
              title={entry.path}
              onClick={() => toggleDirectory(entry.path)}
              onContextMenu={(event) => openNodeContextMenu(node, event)}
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
            change ? `is-${change.status}` : ''
          ]
            .filter(Boolean)
            .join(' ')}
          style={depthStyle}
          aria-pressed={selected}
          title={entry.path}
          onClick={() => onSelectFile(entry)}
          onDoubleClick={() => {
            if (!node.deletedOnly) onOpenFile(entry.path)
          }}
          onContextMenu={(event) => openNodeContextMenu(node, event)}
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
          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={t('filterPathsOrFiles')}
            aria-label={t('filterPathsOrFiles')}
          />
        </label>
        <div className="workspace-files__actions">
          <IconButton
            icon={<RefreshCw size={14} className={loadingDirs.has('') ? 'is-spinning' : ''} />}
            label={t('refresh')}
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

      <div className="workspace-files__tree" role="tree" aria-label={t('localFiles')}>
        {renderDirectoryChildren('', 0)}
      </div>

      {contextMenu && (
        <WorkspaceFileContextMenu
          request={contextMenu}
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
