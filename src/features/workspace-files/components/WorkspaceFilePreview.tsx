import {
  FileCode2,
  FileWarning,
  FolderOpen,
  FolderTree,
  GitCompareArrows,
  History,
  LoaderCircle,
  LockKeyhole
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useClientPreferences } from '../../../hooks/useClientPreferences'
import { loadBinaryFilePreview, loadWorkspaceText } from '../../../services/lore'
import {
  binaryPreviewKind,
  fileLockOwnerLabel,
  formatPreviewBytes,
  LatestTaskQueue,
  readErrorMessage
} from '../../../shared/lib'
import { BinaryDiffPreview, createBinaryDiffPreviewView, type BinaryDiffPreviewView } from '../../../shared/ui'
import type { ApplicationMode, ChangeFile, LoreFileLock, WorkspaceDirectoryEntry } from '../../../types'

interface WorkspaceFilePreviewProps {
  applicationMode: ApplicationMode
  repositoryPath: string
  file: WorkspaceDirectoryEntry | null
  change?: ChangeFile
  fileLock?: LoreFileLock
  onOpenFile: (relativePath: string) => void
  onRevealFile: (relativePath: string) => void
  onFileHistory: (relativePath: string) => void
  onViewInChanges?: (file: ChangeFile) => void
}

type LoadedPreview =
  | { kind: 'text'; content: string }
  | { kind: 'binary'; preview: BinaryDiffPreviewView }
  | { kind: 'deleted' }

/**
 * 工作区本地文件右侧预览面板：自动在文本正文与二进制/引擎资产预览之间切换。
 */
export function WorkspaceFilePreview({
  applicationMode,
  repositoryPath,
  file,
  change,
  fileLock,
  onOpenFile,
  onRevealFile,
  onFileHistory,
  onViewInChanges
}: WorkspaceFilePreviewProps) {
  const { t } = useTranslation()
  const { preferences } = useClientPreferences()
  const [loaded, setLoaded] = useState<LoadedPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestCounter = useRef(0)
  const taskQueue = useRef(new LatestTaskQueue())

  useEffect(() => {
    const queue = taskQueue.current
    queue.activate()
    return () => {
      requestCounter.current += 1
      queue.dispose()
    }
  }, [])

  useEffect(() => {
    requestCounter.current += 1
    const requestId = requestCounter.current
    taskQueue.current.cancelPending()

    void (async () => {
      setLoaded(null)
      setError(null)

      if (!file || !repositoryPath) {
        setLoading(false)
        return
      }

      if (change?.status === 'deleted') {
        setLoaded({ kind: 'deleted' })
        setLoading(false)
        return
      }

      if (applicationMode === 'browser-demo') {
        setLoaded({
          kind: 'text',
          content: `// Browser demo preview for ${file.path}\n`
        })
        setLoading(false)
        return
      }

      setLoading(true)
      const preferBinary = binaryPreviewKind(file.path) !== null
      await taskQueue.current
        .run(async () => {
          if (preferBinary) {
            const binary = await loadBinaryFilePreview(
              repositoryPath,
              file.path,
              undefined,
              false,
              preferences.binaryPreviewLimitMib
            )
            return {
              kind: 'binary' as const,
              preview: createBinaryDiffPreviewView({ after: binary })
            }
          }
          try {
            const content = await loadWorkspaceText(repositoryPath, file.path)
            return { kind: 'text' as const, content }
          } catch (textError) {
            const message = readErrorMessage(textError)
            if (message.includes('not classified as text')) {
              const binary = await loadBinaryFilePreview(
                repositoryPath,
                file.path,
                undefined,
                false,
                preferences.binaryPreviewLimitMib
              )
              return {
                kind: 'binary' as const,
                preview: createBinaryDiffPreviewView({ after: binary })
              }
            }
            throw textError
          }
        })
        .then((result) => {
          if (requestId === requestCounter.current) {
            setLoaded(result)
          }
        })
        .catch((loadError) => {
          if (requestId === requestCounter.current) {
            setError(readErrorMessage(loadError))
          }
        })
        .finally(() => {
          if (requestId === requestCounter.current) {
            setLoading(false)
          }
        })
    })()
  }, [applicationMode, change?.status, file, preferences.binaryPreviewLimitMib, repositoryPath])

  if (!file) {
    return (
      <aside className="workspace-file-preview" aria-label={t('workspaceFiles')}>
        <div className="empty-state">
          <FolderTree size={26} />
          <strong>{t('selectFileToPreview')}</strong>
          <span>{t('selectFileFromTreeHint')}</span>
        </div>
      </aside>
    )
  }

  return (
    <aside className="workspace-file-preview" aria-label={file.name}>
      <header className="workspace-file-preview__header">
        <div className="workspace-file-preview__identity">
          <strong title={file.name}>{file.name}</strong>
          <small title={file.path}>
            {file.path}
            {change?.status !== 'deleted' && ` · ${formatPreviewBytes(file.size)}`}
          </small>
        </div>

        <div className="workspace-file-preview__actions">
          {fileLock && (
            <span className="workspace-file-preview__lock-pill" title={fileLockOwnerLabel(fileLock.owner)}>
              <LockKeyhole size={12} />
              <span>{fileLockOwnerLabel(fileLock.owner)}</span>
            </span>
          )}
          {change && onViewInChanges && (
            <button type="button" onClick={() => onViewInChanges(change)}>
              <GitCompareArrows size={13} />
              <span>{t('viewInChanges')}</span>
            </button>
          )}
          {change?.status !== 'deleted' && (
            <button type="button" onClick={() => onOpenFile(file.path)}>
              <FileCode2 size={13} />
              <span>{t('open')}</span>
            </button>
          )}
          <button type="button" onClick={() => onRevealFile(file.path)} title={t('showInFileManager')}>
            <FolderOpen size={13} />
          </button>
          <button type="button" onClick={() => onFileHistory(file.path)} title={t('fileHistory')}>
            <History size={13} />
          </button>
        </div>
      </header>

      <div className="workspace-file-preview__body">
        {loading && (
          <div className="empty-state">
            <LoaderCircle size={22} className="is-spinning" />
            <span>{t('loading')}</span>
          </div>
        )}

        {!loading && error && (
          <div className="empty-state is-error" role="alert">
            <FileWarning size={24} />
            <strong>{t('unableToLoadFilePreview')}</strong>
            <span>{error}</span>
          </div>
        )}

        {!loading && !error && loaded?.kind === 'deleted' && (
          <div className="empty-state">
            <FileWarning size={24} />
            <strong>{file.name}</strong>
            <span>{t('deleted')}</span>
          </div>
        )}

        {!loading && !error && loaded?.kind === 'binary' && (
          <BinaryDiffPreview
            fileName={file.name}
            preview={loaded.preview}
            loading={false}
            error={null}
            size={file.size}
          />
        )}

        {!loading && !error && loaded?.kind === 'text' && (
          <div className="workspace-file-preview__code-wrap">
            <pre className="workspace-file-preview__code">{loaded.content}</pre>
          </div>
        )}
      </div>
    </aside>
  )
}
