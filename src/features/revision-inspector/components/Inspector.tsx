import { Copy, GitCommitHorizontal, PanelRightClose, PanelRightOpen } from 'lucide-react'
import { useCallback, useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { useClientPreferences } from '../../../hooks/useClientPreferences'
import { revisionPresentation, shouldDisplayRevisionAuthorEmail } from '../../../shared/lib'
import { IconButton, RevisionAuthorAvatar } from '../../../shared/ui'
import type {
  BinaryFilePreview,
  ChangeFile,
  ExternalDiffToolPreference,
  RepositoryFileReference,
  Revision,
  ToastMessage,
  WorkingTreeDiff
} from '../../../types'
import { RevisionChangesWorkspace, type RevisionWorkspaceSelectionRequest } from './RevisionChangesWorkspace'
import { RevisionFileContextMenu, type RevisionFileMenuRequest } from './RevisionFileContextMenu'

interface InspectorProps {
  revision: Revision | null
  files: ChangeFile[]
  diffs: WorkingTreeDiff[]
  changeListLoading: boolean
  changeListError: string | null
  /** 当前 Revision 变更相对的父节点；仅多父 Revision 需要显式展示。 */
  revisionDiffSource?: string | null
  onRevisionDiffSourceChange?: (sourceRevision: string) => void
  diffLoading: boolean
  diffError: string | null
  diffNotice: string | null
  repositoryPath: string
  onLoadBinaryPreview?: (path: string, revision?: string, metadataOnly?: boolean) => Promise<BinaryFilePreview>
  /** 按需读取指定 Revision 文本文件的真实加载器；未提供时展开全文保持部分视图。 */
  onLoadRevisionText?: (revision: string, path: string) => Promise<string>
  onPrimaryChangeFile?: (file: ChangeFile | null) => void
  onNotify: (title: string, detail: string, tone?: ToastMessage['tone']) => void
  onRevealFile: (file: RepositoryFileReference) => void
  onFileHistory: (file: RepositoryFileReference) => void
  onResetFile: (files: RepositoryFileReference[], targetRevision: string, targetLabel: string) => void
  externalDiffTools?: ExternalDiffToolPreference[]
  onExternalDiff?: (file: ChangeFile, tool: ExternalDiffToolPreference) => void
}

/**
 * Revision 提交说明来自仓库历史，按 Markdown 渲染但保持与更新说明一致的安全边界：
 * 禁用原始 HTML，链接在独立新窗口打开，图片仅展示替代文本避免触发外部请求。
 */
const revisionDescriptionMarkdownComponents: Components = {
  a({ children, href, title }) {
    return (
      <a href={href} title={title} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    )
  },
  img({ alt }) {
    return alt ? <span className="inspector__description-image-alt">{alt}</span> : null
  }
}

export function RevisionDescription({ revision }: { revision: Revision }) {
  const { t } = useTranslation()
  const presentation = revisionPresentation(revision, t)
  const message = revision.title.trim()

  return (
    <section className="inspector__description" aria-label={t('revision')}>
      {message ? (
        <div className="inspector__description-markdown">
          <Markdown remarkPlugins={[remarkGfm]} components={revisionDescriptionMarkdownComponents} skipHtml>
            {message}
          </Markdown>
        </div>
      ) : (
        <p className="inspector__description-fallback">{presentation.description}</p>
      )}
    </section>
  )
}

export function Inspector({
  revision,
  files,
  diffs,
  diffLoading,
  diffError,
  changeListLoading,
  changeListError,
  revisionDiffSource,
  onRevisionDiffSourceChange,
  diffNotice,
  repositoryPath,
  onLoadBinaryPreview,
  onLoadRevisionText,
  onPrimaryChangeFile,
  onNotify,
  onRevealFile,
  onFileHistory,
  onResetFile,
  externalDiffTools = [],
  onExternalDiff = () => undefined
}: InspectorProps) {
  /* 组件文案必须用 useTranslation 的响应式 t，避免语言切换后保留旧文案。 */
  const { t } = useTranslation()
  const { preferences, update: updatePreferences } = useClientPreferences()
  const [contextMenu, setContextMenu] = useState<RevisionFileMenuRequest | null>(null)
  const [selectionRequest, setSelectionRequest] = useState<RevisionWorkspaceSelectionRequest | null>(null)

  useEffect(() => {
    // 切换 Revision 后关闭残留菜单与定位请求，避免旧上下文操作落到新 Revision。
    queueMicrotask(() => {
      setContextMenu(null)
      setSelectionRequest(null)
    })
  }, [revision?.id])

  const closeContextMenu = useCallback(() => setContextMenu(null), [])

  const openBatchContextMenu = useCallback(
    (selectedFiles: ChangeFile[], primaryFile: ChangeFile, event: ReactMouseEvent<HTMLElement>) => {
      event.preventDefault()
      setContextMenu({
        files: selectedFiles,
        primaryFile,
        primaryChange: primaryFile,
        source: 'changes',
        x: event.clientX,
        y: event.clientY,
        anchor: event.currentTarget
      })
    },
    []
  )

  const openFileChange = useCallback(
    (file: ChangeFile) => {
      setSelectionRequest({
        nonce: Date.now(),
        repositoryPath,
        revisionId: revision?.id ?? '',
        fileIds: [file.id],
        primaryFileId: file.id
      })
    },
    [repositoryPath, revision?.id]
  )

  if (!revision) {
    return (
      <aside className="inspector inspector--empty" aria-label={t('revisionInspector')}>
        <div className="empty-state">
          <GitCommitHorizontal size={24} />
          <strong>{t('thisRepositoryHasNoRevisions')}</strong>
          <span>{t('stagingFilesCreatingFirstRevision_c33c')}</span>
        </div>
      </aside>
    )
  }

  const copyRevisionId = async () => {
    await navigator.clipboard?.writeText(revision.id)
    onNotify(t('revisionIdCopied'), revision.shortId)
  }
  const presentation = revisionPresentation(revision, t)
  const diffVisible = preferences.revisionChangesDiffVisible

  return (
    <>
      <aside className="inspector" aria-label={t('revisionInspector')}>
        <header className="inspector__identity">
          <RevisionAuthorAvatar
            identity={revision.authorEmail ?? presentation.author}
            initials={presentation.initials}
            variant="detail"
          />
          <div>
            <span className="inspector__author-line">
              <strong title={presentation.author}>{presentation.author}</strong>
              {/*
               * Inspector 使用同一份历史 DTO 展示邮箱；这里只渲染显式历史值，
               * 不从当前设置推断，避免改变旧 Revision 的作者事实。
               */}
              {shouldDisplayRevisionAuthorEmail(presentation.author, revision.authorEmail) && (
                <small title={revision.authorEmail}>{revision.authorEmail}</small>
              )}
            </span>
            <span className="inspector__revision-meta">
              <span>#{revision.revisionNumber}</span>
              <code>{revision.shortId}</code>
              <time dateTime={presentation.dateTime}>{presentation.timestamp}</time>
            </span>
          </div>
          <IconButton icon={<Copy size={14} />} label={t('copyFullRevisionId')} onClick={() => void copyRevisionId()} />
          <IconButton
            className="diff-visibility-toggle"
            icon={diffVisible ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
            label={t(diffVisible ? 'hideDiffView' : 'showDiffView')}
            aria-pressed={diffVisible}
            onClick={() =>
              updatePreferences({
                revisionChangesDiffVisible: !diffVisible
              })
            }
          />
        </header>

        <RevisionDescription revision={revision} />

        <div className="inspector__body">
          <RevisionChangesWorkspace
            repositoryPath={repositoryPath}
            revision={revision}
            files={files}
            diffs={diffs}
            loading={changeListLoading}
            error={changeListError}
            diffSourceRevision={revisionDiffSource}
            onDiffSourceRevisionChange={onRevisionDiffSourceChange}
            diffLoading={diffLoading}
            diffError={diffError}
            notice={diffNotice}
            onLoadBinaryPreview={onLoadBinaryPreview}
            onLoadRevisionText={onLoadRevisionText}
            onPrimaryFileChange={onPrimaryChangeFile}
            selectionRequest={selectionRequest}
            onOpenContextMenu={openBatchContextMenu}
          />
        </div>
      </aside>
      {contextMenu && (
        <RevisionFileContextMenu
          request={contextMenu}
          revision={revision}
          repositoryPath={repositoryPath}
          externalDiffTools={externalDiffTools}
          onClose={closeContextMenu}
          onOpenChange={openFileChange}
          onExternalDiff={onExternalDiff}
          onRevealFile={onRevealFile}
          onHistory={onFileHistory}
          onResetFile={onResetFile}
          onNotify={onNotify}
        />
      )}
    </>
  )
}
