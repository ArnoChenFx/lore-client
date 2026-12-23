import { AlignJustify, Columns3, Filter, GitGraph, GitMerge, ListFilter, LoaderCircle, Search } from 'lucide-react'
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useAdjustFromProps } from '../../../hooks/useAdjustFromProps'
import { useClientPreferences } from '../../../hooks/useClientPreferences'
import { useCurrentTime } from '../../../hooks/useCurrentTime'
import { useDismissiblePopover } from '../../../hooks/useDismissiblePopover'
import { t } from '../../../i18n'
import { revisionPresentation, shouldDisplayRevisionAuthorEmail } from '../../../shared/lib'
import {
  CheckboxInput,
  ControlInput,
  NumberInput,
  RevisionAuthorAvatar,
  SelectInput,
  TextButton,
  TextInput,
  type ContextMenuPoint
} from '../../../shared/ui'
import type { Branch, LoreTag, Repository, Revision, RevisionHistoryQuery, RevisionRevealRequest } from '../../../types'
import { filterRevisions } from '../revisionFilter'
import {
  resolveHistoryTarget,
  branchPointersForLaneMode,
  revisionIdsAheadOfHead,
  revisionsForLaneMode
} from '../revisionHistoryMode'
import { RevisionGraph } from './RevisionGraph'
import { calculateFlatRevisionGraphLayout, calculateRevisionGraphLayout } from './revisionGraphLayout'

interface HistoryPanelProps {
  repository: Repository
  revisions: Revision[]
  tags: LoreTag[]
  branches: Branch[]
  historyQuery: RevisionHistoryQuery
  historyLoading: boolean
  selectedId: string
  revealRequest: RevisionRevealRequest | null
  onRevealConsumed: (request: RevisionRevealRequest) => void
  notify: (title: string, detail: string, tone: 'warning') => void
  onLoadTarget?: (id: string) => Promise<void>
  onSelect: (revision: Revision) => void
  onCheckout: (revision: Revision) => void
  onContextMenu: (revision: Revision, point: ContextMenuPoint) => void
  onTagSelect: (tag: LoreTag) => void
  onTagContextMenu: (tag: LoreTag, point: ContextMenuPoint) => void
  onHistoryQuery: (query: RevisionHistoryQuery) => void
}

/** Revision 徽标使用原生 title 提示，避免 hover 时引入会遮挡密集历史行的浮层状态。 */
export function revisionTagTooltip(tag: LoreTag): string {
  const message = tag.message.trim() || t('noTagDescription')
  return [
    tag.name,
    t('status.tagDescription', { message }),
    t('status.tagSourceBranch', { branch: tag.branch }),
    t('status.tagTargetRevision', { revision: tag.revision.slice(0, 8) }),
    t('clickSelectTagRightClick_5323')
  ].join('\n')
}

export function HistoryPanel({
  repository,
  revisions,
  tags,
  branches,
  historyQuery,
  historyLoading,
  selectedId,
  revealRequest,
  onRevealConsumed,
  notify,
  onLoadTarget,
  onSelect,
  onCheckout,
  onContextMenu,
  onTagSelect,
  onTagContextMenu,
  onHistoryQuery
}: HistoryPanelProps) {
  /*
   * 面板文案必须用 useTranslation 的响应式 t：模块级 t 不订阅语言变化，
   * 若首帧渲染早于 setAppLanguage 生效，aria-label/title 会永久冻结为
   * 默认语言，且后续任何 state 变化都不会再读取当前语言。
   */
  const { t } = useTranslation()
  const now = useCurrentTime()
  const [query, setQuery] = useState('')
  const [filterOpen, setFilterOpen] = useState(false)
  const [columnsOpen, setColumnsOpen] = useState(false)
  const [mergesOnly, setMergesOnly] = useState(false)
  const selectedRowRef = useRef<HTMLDivElement>(null)
  const [blockedTarget, setBlockedTarget] = useState<{ id: string; missing: boolean } | null>(null)
  // 临时查看筛选之外的修订不覆盖持久化的平铺/拓扑偏好，也不清空已有搜索条件。
  const [targetId, setTargetId] = useState<string | null>(null)
  const [scrollRequest, setScrollRequest] = useState<RevisionRevealRequest | null>(null)
  const historyOptionsRef = useDismissiblePopover<HTMLDivElement>(filterOpen || columnsOpen, () => {
    setFilterOpen(false)
    setColumnsOpen(false)
  })
  const { preferences, update: updatePreferences } = useClientPreferences()
  const showAuthor = preferences.revisionHistoryShowAuthor
  const showTime = preferences.revisionHistoryShowTime
  const [historyRevision, setHistoryRevision] = useState(historyQuery.revision ?? '')
  const [historyBranch, setHistoryBranch] = useState(historyQuery.branch ?? '')
  const [historyBeforeDate, setHistoryBeforeDate] = useState(() =>
    // `beforeDate` 是 Unix 纪元毫秒，直接交给 Date 即可，不得再乘 1_000。
    historyQuery.beforeDate ? new Date(historyQuery.beforeDate).toISOString().slice(0, 10) : ''
  )
  const [historyOnlyBranch, setHistoryOnlyBranch] = useState(historyQuery.onlyBranch)
  const [historyLimit, setHistoryLimit] = useState(historyQuery.limit)

  // 查询参数变化时重置草稿；key 使用固定字段的内容签名，不依赖父级对
  // historyQuery 对象引用的稳定性，也避免每次渲染对查询对象做 JSON 序列化。
  const historyQueryKey = `${historyQuery.revision ?? ''}|${historyQuery.branch ?? ''}|${historyQuery.beforeDate ?? ''}|${historyQuery.onlyBranch}|${historyQuery.limit}`
  useAdjustFromProps(historyQueryKey, () => {
    setHistoryRevision(historyQuery.revision ?? '')
    setHistoryBranch(historyQuery.branch ?? '')
    setHistoryBeforeDate(historyQuery.beforeDate ? new Date(historyQuery.beforeDate).toISOString().slice(0, 10) : '')
    setHistoryOnlyBranch(historyQuery.onlyBranch)
    setHistoryLimit(historyQuery.limit)
  })

  // 一个修订可以指向多个标签。按精确 ID 一次分组，避免每一行重复扫描全部标签。
  const tagsByRevision = useMemo(() => {
    const byId = new Map<string, LoreTag[]>()
    for (const tag of tags) {
      const group = byId.get(tag.revision)
      if (group) group.push(tag)
      else byId.set(tag.revision, [tag])
    }
    return byId
  }, [tags])
  const laneModeRevisions = useMemo(
    () => revisionsForLaneMode(revisions, repository, branches, preferences.revisionHistoryLaneMode),
    [branches, preferences.revisionHistoryLaneMode, repository, revisions]
  )
  /*
   * 相对 HEAD 状态基于搜索前的完整 Lane 投影计算。若在 filteredRevisions
   * 上寻找 HEAD，用户输入筛选词隐藏 HEAD 后，较新行会错误地丢失背景。
   */
  const revisionsAheadOfHead = useMemo(
    () => revisionIdsAheadOfHead(laneModeRevisions, repository.revision),
    [laneModeRevisions, repository.revision]
  )
  const visibleRevisions = useMemo(
    () => filterRevisions(laneModeRevisions, query).filter((revision) => !mergesOnly || revision.parentCount > 1),
    [laneModeRevisions, mergesOnly, query]
  )
  const target = targetId ? revisions.find((item) => item.id === targetId) : undefined
  const filteredRevisions = useMemo(() => (target ? [target] : visibleRevisions), [target, visibleRevisions])
  const processRequest = useEffectEvent((request: RevisionRevealRequest) => {
    onRevealConsumed(request)
    setTargetId(null)
    const result = resolveHistoryTarget(request.revisionId, revisions, visibleRevisions)
    if (result.kind === 'visible') {
      setBlockedTarget(null)
      onSelect(result.revision)
      setScrollRequest(request)
      return
    }
    const missing = result.kind === 'missing'
    setBlockedTarget({ id: request.revisionId, missing })
    notify(
      t(missing ? 'historyTargetUnavailable' : 'hiddenHistoryTarget'),
      t(missing ? 'status.historyTargetMissing' : 'status.historyTargetHidden', { id: request.revisionId.slice(0, 8) }),
      'warning'
    )
  })
  useEffect(() => {
    if (!revealRequest) return
    // 在表格提交后处理定位。切换仓库、离开历史或被更新的定位取代时取消旧一帧。
    const frame = requestAnimationFrame(() => processRequest(revealRequest))
    return () => cancelAnimationFrame(frame)
  }, [revealRequest])
  /*
   * 底部统计与分页条移除后，过滤结果直接交给列表自身的滚动区完整呈现。
   * 图谱必须在最终结果上一次性计算。逐行把 `track` 传给 SVG 无法
   * 知道相邻行仍有哪些活跃 lane，也就无法正确表达跨行分叉与汇合。
   */
  const revisionGraphLayout = useMemo(
    () =>
      preferences.revisionHistoryLaneMode === 'flat'
        ? calculateFlatRevisionGraphLayout(filteredRevisions)
        : calculateRevisionGraphLayout(filteredRevisions),
    [filteredRevisions, preferences.revisionHistoryLaneMode]
  )

  useEffect(() => {
    if (!scrollRequest || scrollRequest.revisionId !== selectedId) return
    selectedRowRef.current?.scrollIntoView({
      block: 'center',
      inline: 'nearest',
      behavior: 'smooth'
    })
  }, [scrollRequest, selectedId])

  return (
    <section className="history-panel" aria-label={t('revisionHistory')}>
      <header className="panel-header">
        {target ? (
          <TextButton
            className="history-target-action"
            onClick={() => {
              setTargetId(null)
              if (visibleRevisions.length && !visibleRevisions.some((row) => row.id === selectedId))
                onSelect(visibleRevisions[0])
            }}
          >
            {t('backToHistory')}
          </TextButton>
        ) : (
          <label className="inline-search composite-input">
            <Search size={13} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('filterRevisions')}
              aria-label={t('filterRevisions')}
            />
          </label>
        )}
        <div className="history-options-control" ref={historyOptionsRef}>
          {blockedTarget && (!blockedTarget.missing || onLoadTarget) && (
            <TextButton
              className="history-target-action"
              disabled={historyLoading}
              title={blockedTarget.id}
              onClick={() => {
                const id = blockedTarget.id
                const row = revisions.find((item) => item.id === id)
                if (row) onSelect(row)
                else void onLoadTarget?.(id)
                setTargetId(id)
                setBlockedTarget(null)
              }}
            >
              {t('showHistoryTarget')} · {blockedTarget.id.slice(0, 8)}
            </TextButton>
          )}
          <button
            type="button"
            className={
              filterOpen ||
              mergesOnly ||
              historyQuery.revision ||
              historyQuery.branch ||
              historyQuery.beforeDate ||
              historyQuery.onlyBranch
                ? 'is-active'
                : ''
            }
            aria-label={t('filterOptions')}
            aria-expanded={filterOpen}
            title={t('filterOptions')}
            onClick={() => {
              setFilterOpen((value) => !value)
              setColumnsOpen(false)
            }}
          >
            <ListFilter size={15} />
          </button>
          <button
            type="button"
            className={columnsOpen || !showAuthor || !showTime ? 'is-active' : ''}
            aria-label={t('historyDisplayOptions')}
            aria-expanded={columnsOpen}
            title={t('historyDisplayOptions')}
            onClick={() => {
              setColumnsOpen((value) => !value)
              setFilterOpen(false)
            }}
          >
            <Columns3 size={15} />
          </button>
          {(filterOpen || columnsOpen) && (
            <div className="history-options">
              {filterOpen ? (
                <>
                  <div className="tool-popover__heading">
                    <ListFilter size={13} />
                    <strong>{t('filterOptions')}</strong>
                  </div>
                  <div className="history-options__checks">
                    <label className="tool-check">
                      <CheckboxInput checked={mergesOnly} onChange={(event) => setMergesOnly(event.target.checked)} />
                      <span>{t('mergeRevisionsOnly')}</span>
                    </label>
                  </div>
                  <span className="tool-popover__divider" />
                  <div className="history-options__fields">
                    <label className="tool-field tool-field--horizontal">
                      <span>{t('historyStartingRevision')}</span>
                      <TextInput
                        value={historyRevision}
                        spellCheck={false}
                        placeholder={t('revisionId')}
                        title={t('historyStartingRevisionPlaceholder')}
                        onChange={(event) => setHistoryRevision(event.target.value)}
                      />
                    </label>
                    <label className="tool-field tool-field--horizontal">
                      <span>{t('historyBranch')}</span>
                      <SelectInput
                        chevronSize={12}
                        value={historyBranch}
                        onChange={(event) => setHistoryBranch(event.target.value)}
                      >
                        <option value="">{t('currentBranch')}</option>
                        {branches
                          .filter((branch) => !branch.remote && !branch.archived)
                          .map((branch) => (
                            <option key={branch.id} value={branch.name}>
                              {branch.name}
                            </option>
                          ))}
                      </SelectInput>
                    </label>
                    <label className="tool-field tool-field--horizontal">
                      <span>{t('historyBeforeDate')}</span>
                      <ControlInput
                        type="date"
                        value={historyBeforeDate}
                        onChange={(event) => setHistoryBeforeDate(event.target.value)}
                      />
                    </label>
                    <label className="tool-field tool-field--horizontal">
                      <span>{t('historyLimit')}</span>
                      <NumberInput
                        min={1}
                        max={1000}
                        value={historyLimit}
                        onChange={(event) =>
                          setHistoryLimit(Math.max(1, Math.min(1000, Number(event.target.value) || 100)))
                        }
                      />
                    </label>
                  </div>
                  <label className="tool-check history-options__branch-check">
                    <CheckboxInput
                      checked={historyOnlyBranch}
                      onChange={(event) => setHistoryOnlyBranch(event.target.checked)}
                    />
                    <span>{t('historyOnlySelectedBranch')}</span>
                  </label>
                  <footer className="history-options__footer">
                    <TextButton
                      variant="primary"
                      className="history-options__apply"
                      disabled={historyLoading}
                      onClick={() =>
                        onHistoryQuery({
                          revision: historyRevision.trim() || undefined,
                          branch: historyBranch || undefined,
                          beforeDate: historyBeforeDate
                            ? new Date(`${historyBeforeDate}T23:59:59.999`).getTime()
                            : undefined,
                          onlyBranch: historyOnlyBranch,
                          limit: historyLimit
                        })
                      }
                    >
                      {historyLoading && <LoaderCircle className="is-spinning" size={13} />}
                      {t('applyHistoryFilter')}
                    </TextButton>
                  </footer>
                </>
              ) : (
                <>
                  <div className="tool-popover__heading">
                    <Columns3 size={13} />
                    <strong>{t('visibleColumns')}</strong>
                  </div>
                  <div className="history-options__checks">
                    <label className="tool-check">
                      <CheckboxInput
                        checked={showAuthor}
                        onChange={(event) => updatePreferences({ revisionHistoryShowAuthor: event.target.checked })}
                      />
                      <span>{t('showAuthor')}</span>
                    </label>
                    <label className="tool-check">
                      <CheckboxInput
                        checked={showTime}
                        onChange={(event) => updatePreferences({ revisionHistoryShowTime: event.target.checked })}
                      />
                      <span>{t('showTime')}</span>
                    </label>
                  </div>
                  <span className="tool-popover__divider" />
                  <div className="tool-popover__heading" id="revision-lane-presentation-label">
                    <GitGraph size={13} />
                    <strong>{t('revisionLanePresentation')}</strong>
                  </div>
                  <div
                    className="history-options__lane-modes"
                    role="radiogroup"
                    aria-labelledby="revision-lane-presentation-label"
                  >
                    <label className="history-lane-option">
                      <input
                        type="radio"
                        name="revision-lane-mode"
                        value="topology"
                        checked={preferences.revisionHistoryLaneMode === 'topology'}
                        onChange={() => updatePreferences({ revisionHistoryLaneMode: 'topology' })}
                      />
                      <GitGraph aria-hidden="true" size={14} />
                      <span>
                        <strong>{t('revisionLaneTopology')}</strong>
                        <small>{t('revisionLaneTopologyDescription')}</small>
                      </span>
                    </label>
                    <label className="history-lane-option">
                      <input
                        type="radio"
                        name="revision-lane-mode"
                        value="flat"
                        checked={preferences.revisionHistoryLaneMode === 'flat'}
                        onChange={() => updatePreferences({ revisionHistoryLaneMode: 'flat' })}
                      />
                      <AlignJustify aria-hidden="true" size={14} />
                      <span>
                        <strong>{t('revisionLaneFlat')}</strong>
                        <small>{t('revisionLaneFlatDescription')}</small>
                      </span>
                    </label>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </header>

      <div
        className={`history-columns ${!showAuthor ? 'hide-author' : ''} ${!showTime ? 'hide-time' : ''}`}
        aria-hidden="true"
      >
        <span>{t('revisions')}</span>
        <span>{t('author')}</span>
        <span>{t('time')}</span>
      </div>

      <div className="history-list" data-lane-mode={preferences.revisionHistoryLaneMode}>
        {filteredRevisions.length === 0 ? (
          <div className="empty-state">
            <Filter size={22} />
            <strong>{t('noMatchingRevisions')}</strong>
            <span>{t('trySearchingTitleAuthorHash_a3ab')}</span>
          </div>
        ) : (
          filteredRevisions.map((revision, revisionIndex) => {
            const presentation = revisionPresentation(revision, t, now)
            const selected = revision.id === selectedId
            const attachedTags = tagsByRevision.get(revision.id) ?? []
            const visibleBranchPointers = branchPointersForLaneMode(
              revision.branchPointers,
              repository,
              branches,
              preferences.revisionHistoryLaneMode
            )
            return (
              <div
                key={revision.id}
                ref={selected ? selectedRowRef : undefined}
                role="button"
                tabIndex={0}
                className={`revision-row ${revisionsAheadOfHead.has(revision.id) ? 'is-ahead-of-head' : ''} ${selected ? 'is-selected' : ''} ${!showAuthor ? 'hide-author' : ''} ${!showTime ? 'hide-time' : ''}`}
                onClick={() => {
                  setBlockedTarget(null)
                  onSelect(revision)
                }}
                onDoubleClick={() => onCheckout(revision)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onSelect(revision)
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  onContextMenu(revision, {
                    x: event.clientX,
                    y: event.clientY,
                    anchor: event.currentTarget
                  })
                }}
                title={t('clickSelectRevisionDoubleClick_03c5')}
              >
                <RevisionGraph
                  layout={revisionGraphLayout.rows[revisionIndex]}
                  laneCount={revisionGraphLayout.laneCount}
                  selected={selected}
                />
                <span className="revision-row__content">
                  <span className="revision-row__title">
                    {revision.parentCount > 1 && <GitMerge size={12} />}
                    <strong>{presentation.title}</strong>
                  </span>
                  <span className="revision-row__meta">
                    <code>{revision.shortId}</code>
                    {visibleBranchPointers.map((pointer) => {
                      return (
                        <em key={pointer.id} className={pointer.kind === 'local' ? undefined : `is-${pointer.kind}`}>
                          {pointer.name}
                        </em>
                      )
                    })}
                    {attachedTags.map((tag) => (
                      <button
                        key={tag.id}
                        type="button"
                        className="revision-row__tag"
                        title={revisionTagTooltip(tag)}
                        onClick={(event) => {
                          event.stopPropagation()
                          onTagSelect(tag)
                        }}
                        onDoubleClick={(event) => event.stopPropagation()}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          onTagContextMenu(tag, {
                            x: event.clientX,
                            y: event.clientY,
                            anchor: event.currentTarget
                          })
                        }}
                      >
                        {tag.name}
                      </button>
                    ))}
                  </span>
                </span>
                <span className="revision-row__author">
                  <RevisionAuthorAvatar
                    identity={revision.authorEmail ?? presentation.author}
                    initials={presentation.initials}
                    variant="compact"
                  />
                  <span className="revision-row__author-copy">
                    <strong title={presentation.author}>{presentation.author}</strong>
                    {/*
                     * 历史身份的邮箱只在该 Revision 自身明确携带时展示，绝不能用
                     * 当前仓库身份补齐旧历史。列表列宽有限，因此视觉上允许省略，
                     * 但 title 始终保留完整邮箱供鼠标用户核对。
                     */}
                    {shouldDisplayRevisionAuthorEmail(presentation.author, revision.authorEmail) && (
                      <small title={revision.authorEmail}>{revision.authorEmail}</small>
                    )}
                  </span>
                </span>
                <time dateTime={presentation.dateTime}>
                  {presentation.relativeTime}
                  <small>{presentation.shortTimestamp}</small>
                </time>
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}
