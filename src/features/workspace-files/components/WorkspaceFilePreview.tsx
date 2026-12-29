import {
  Code,
  Eye,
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
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { useClientPreferences } from '../../../hooks/useClientPreferences'
import { resolveTheme } from '../../../hooks/useTheme'
import { LoreCommandClientError, loadBinaryFilePreview, loadWorkspaceText } from '../../../services/lore'
import {
  binaryPreviewKind,
  fileLockOwnerLabel,
  formatPreviewBytes,
  LatestTaskQueue,
  readErrorMessage
} from '../../../shared/lib'
import {
  IconButton,
  LazyViewBoundary,
  loadTextCodeView,
  TextButton,
  BinaryDiffPreview,
  createBinaryDiffPreviewView,
  type BinaryDiffPreviewView
} from '../../../shared/ui'
import type { ApplicationMode, ChangeFile, LoreFileLock, WorkspaceDirectoryEntry } from '../../../types'
import { isMarkdownFilePath, type WorkspaceTrackingState } from '../workspaceFilesModel'

/** Markdown 文件预览保持与修订说明相同的安全边界：禁用原始 HTML，图片不发起外部请求。 */
const workspaceMarkdownComponents: Components = {
  a({ children, href, title }) {
    return (
      <a href={href} title={title} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    )
  },
  img({ alt }) {
    return alt ? <span className="workspace-file-preview__markdown-image-alt">[{alt}]</span> : null
  }
}

interface WorkspaceFilePreviewProps {
  applicationMode: ApplicationMode
  repositoryPath: string
  file: WorkspaceDirectoryEntry | null
  change?: ChangeFile
  trackingState?: WorkspaceTrackingState
  fileLock?: LoreFileLock
  onOpenFile: (relativePath: string) => void
  onRevealFile: (relativePath: string) => void
  onFileHistory: (relativePath: string) => void
  onViewInChanges?: (file: ChangeFile) => void
}

type LoadedPreview =
  | { kind: 'text'; content: string }
  | { kind: 'binary'; preview: BinaryDiffPreviewView }
  | { kind: 'demo' | 'deleted' | 'tooLarge' | 'unsupported' }

/**
 * 工作区本地文件右侧预览面板：自动在文本正文与二进制/引擎资产预览之间切换。
 */
export function WorkspaceFilePreview({
  applicationMode,
  repositoryPath,
  file,
  change,
  trackingState = 'unknown',
  fileLock,
  onOpenFile,
  onRevealFile,
  onFileHistory,
  onViewInChanges
}: WorkspaceFilePreviewProps) {
  const { t } = useTranslation()
  const { preferences } = useClientPreferences()
  const [markdownRendered, setMarkdownRendered] = useState(true)
  const [loaded, setLoaded] = useState<LoadedPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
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
        setLoaded({ kind: 'demo' })
        setLoading(false)
        return
      }

      setLoading(true)
      const preferBinary = binaryPreviewKind(file.path) !== null
      await taskQueue.current
        .run(async () => {
          const readBinary = async () => {
            const binary = await loadBinaryFilePreview(
              repositoryPath,
              file.path,
              undefined,
              false,
              preferences.binaryPreviewLimitMib
            )
            return { kind: 'binary' as const, preview: createBinaryDiffPreviewView({ after: binary }) }
          }
          if (preferBinary) return readBinary()
          try {
            const content = await loadWorkspaceText(repositoryPath, file.path)
            return { kind: 'text' as const, content }
          } catch (textError) {
            // IPC 消息会被本地化，只按稳定错误码决定是否退回受限二进制预览。
            if (textError instanceof LoreCommandClientError && textError.code === 'workspace_text_unavailable') {
              // 用户已切换文件时不再为过期的文本请求启动第二次大文件读取。
              if (requestId !== requestCounter.current) throw textError
              return readBinary()
            }
            if (textError instanceof LoreCommandClientError && textError.code === 'workspace_text_too_large')
              return { kind: 'tooLarge' as const }
            if (textError instanceof LoreCommandClientError && textError.code === 'workspace_text_decode_failed')
              return { kind: 'unsupported' as const }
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
            setError(loadError)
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

  const statusLabel = change
    ? t(
        change.status === 'added'
          ? 'nativeAdded'
          : change.status === 'deleted'
            ? 'nativeDeleted'
            : change.status === 'renamed'
              ? 'nativeMoved'
              : 'nativeModified'
      )
    : trackingState === 'tracked'
      ? t('workspaceStateTracked')
      : trackingState === 'local'
        ? t('workspaceStateLocal')
        : null
  const statusClass = change
    ? `is-${change.status}`
    : trackingState === 'tracked'
      ? 'is-tracked'
      : trackingState === 'local'
        ? 'is-local'
        : ''
  const isMarkdown = isMarkdownFilePath(file.path)
  const canToggleMarkdown = isMarkdown && change?.status !== 'deleted' && loaded?.kind === 'text'

  return (
    <aside className="workspace-file-preview" aria-label={file.name}>
      <header className="workspace-file-preview__header">
        <div className="workspace-file-preview__identity">
          <div className="workspace-file-preview__title-row">
            <strong title={file.name}>{file.name}</strong>
            {statusLabel && (
              <span className={`workspace-file-preview__tracking-pill ${statusClass}`}>{statusLabel}</span>
            )}
          </div>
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
          {canToggleMarkdown && (
            <TextButton
              title={t(markdownRendered ? 'switchToMarkdownSource' : 'switchToMarkdownPreview')}
              aria-label={t(markdownRendered ? 'switchToMarkdownSource' : 'switchToMarkdownPreview')}
              aria-pressed={markdownRendered}
              className={markdownRendered ? 'is-active' : undefined}
              onClick={() => setMarkdownRendered((value) => !value)}
            >
              {markdownRendered ? <Code size={13} /> : <Eye size={13} />}
              <span>{t(markdownRendered ? 'markdownSourceMode' : 'markdownPreviewMode')}</span>
            </TextButton>
          )}
          {change && onViewInChanges && (
            <TextButton
              title={t('viewInChanges')}
              aria-label={t('viewInChanges')}
              onClick={() => onViewInChanges(change)}
            >
              <GitCompareArrows size={13} />
              <span>{t('viewInChanges')}</span>
            </TextButton>
          )}
          {change?.status !== 'deleted' && (
            <TextButton
              title={t('openWithDefaultApp')}
              aria-label={t('openWithDefaultApp')}
              onClick={() => onOpenFile(file.path)}
            >
              <FileCode2 size={13} />
              <span>{t('open')}</span>
            </TextButton>
          )}
          <IconButton
            icon={<FolderOpen size={13} />}
            label={t('showInFileManager')}
            onClick={() => onRevealFile(file.path)}
          />
          <IconButton icon={<History size={13} />} label={t('fileHistory')} onClick={() => onFileHistory(file.path)} />
        </div>
      </header>

      <div className="workspace-file-preview__body">
        {loading && (
          <div className="empty-state">
            <LoaderCircle size={22} className="is-spinning" />
            <span>{t('loading')}</span>
          </div>
        )}

        {!loading && error != null && (
          <div className="empty-state is-error" role="alert">
            <FileWarning size={24} />
            <strong>{t('unableToLoadFilePreview')}</strong>
            <span>{readErrorMessage(error)}</span>
          </div>
        )}

        {!loading &&
          loaded &&
          (loaded.kind === 'demo' || loaded.kind === 'tooLarge' || loaded.kind === 'unsupported') && (
            <div className="empty-state">
              <FileWarning size={22} />
              <span>
                {loaded.kind === 'demo'
                  ? t('workspaceFilePreviewDemo')
                  : loaded.kind === 'tooLarge'
                    ? t('workspacePreviewTextLimit')
                    : t('workspacePreviewUnsupported')}
              </span>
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
            {isMarkdown && markdownRendered ? (
              <article className="workspace-file-preview__markdown">
                <Markdown remarkPlugins={[remarkGfm]} components={workspaceMarkdownComponents} skipHtml>
                  {loaded.content}
                </Markdown>
              </article>
            ) : (
              <LazyViewBoundary
                load={loadTextCodeView}
                resetKey={file.path}
                viewProps={{
                  content: loaded.content,
                  filePath: file.path,
                  themeType: resolveTheme(preferences.theme)
                }}
              />
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
