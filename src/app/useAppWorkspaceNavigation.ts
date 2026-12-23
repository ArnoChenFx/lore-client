import { useCallback, useEffect, useState } from 'react'

import { useAdjustFromProps } from '../hooks/useAdjustFromProps'
import type { InspectorTab, NavigationView, RevisionRevealRequest } from '../types'
import type { SearchResult } from './components/SearchDialog'

interface UseAppWorkspaceNavigationOptions {
  preferredInspectorTab: InspectorTab
  preferencesReady: boolean
  onInspectorTabPreferenceChange: (tab: InspectorTab) => void
  repositoryKey: string
  onBranchSelect: (branchId: string) => void
}

export interface SearchNavigationTarget {
  view: NavigationView
  inspectorTab?: InspectorTab
  revisionId?: string
  branchId?: string
}

/** 为重复定位同一 Revision 生成可观察的新请求。 */
export function nextRevisionRevealRequest(
  previous: RevisionRevealRequest | null,
  revisionId: string
): RevisionRevealRequest {
  return {
    revisionId,
    sequence: (previous?.sequence ?? 0) + 1
  }
}

/** 把搜索结果转换为不含副作用的联合导航目标，便于独立验证跨面板定位语义。 */
export function resolveSearchNavigation(result: SearchResult): SearchNavigationTarget {
  if (result.kind === 'revision') {
    return { view: 'history', revisionId: result.value.id }
  }
  if (result.kind === 'branch') {
    return { view: 'history', branchId: result.value.id, revisionId: result.value.latest }
  }
  return { view: 'changes', inspectorTab: 'changes' }
}

/**
 * 管理一级工作区与 Inspector 标签的联合导航。
 *
 * 搜索结果可能同时改变一级视图和 Inspector 标签，因此两者由同一控制器原子协调；
 * 仓库对象的精确选中态仍留在 Repository Session，不在这里复制。
 */
export function useAppWorkspaceNavigation({
  preferredInspectorTab,
  preferencesReady,
  onInspectorTabPreferenceChange,
  repositoryKey,
  onBranchSelect
}: UseAppWorkspaceNavigationOptions) {
  const [activeView, setActiveView] = useState<NavigationView>('history')
  const [inspectorTab, setInspectorTabState] = useState<InspectorTab>(preferredInspectorTab)
  const [revisionRevealRequest, setRevisionRevealRequest] = useState<RevisionRevealRequest | null>(null)

  // 定位请求属于当前会话，切换项目或离开历史时撤销尚未消费的目标。
  useAdjustFromProps(activeView, () => {
    if (activeView !== 'history') setRevisionRevealRequest(null)
  })
  useAdjustFromProps(repositoryKey, () => setRevisionRevealRequest(null))
  const consumeRevealRequest = useCallback((request: RevisionRevealRequest) => {
    setRevisionRevealRequest((current) => (current === request ? null : current))
  }, [])
  const setInspectorTab = useCallback(
    (tab: InspectorTab) => {
      setInspectorTabState(tab)
      onInspectorTabPreferenceChange(tab)
    },
    [onInspectorTabPreferenceChange]
  )

  // 偏好就绪后把持久化 Inspector 标签灌入本地状态；值相同时不会重复调整，用户手动切换不受影响。
  useAdjustFromProps(`${preferencesReady}:${preferredInspectorTab}`, () => {
    setInspectorTabState(preferredInspectorTab)
  })

  const revealRevision = useCallback((revisionId: string) => {
    /*
     * 视图、选中态与滚动事件必须来自同一入口。请求带递增序号，因此历史面板已
     * 选中该 Revision 时，用户再次点击来源对象仍能重新定位，而不会被状态去重。
     */
    setActiveView('history')
    // 选中态由历史面板在实际可见的行上提交，不能提前让 Inspector 跳到不在列表里的项。
    setRevisionRevealRequest((previous) => nextRevisionRevealRequest(previous, revisionId))
  }, [])

  const handleSearchResult = useCallback(
    (result: SearchResult) => {
      const target = resolveSearchNavigation(result)
      if (target.revisionId) revealRevision(target.revisionId)
      else setActiveView(target.view)
      if (target.branchId) onBranchSelect(target.branchId)
      if (target.inspectorTab) setInspectorTab(target.inspectorTab)
    },
    [onBranchSelect, revealRevision, setInspectorTab]
  )

  return {
    activeView,
    setActiveView,
    inspectorTab,
    setInspectorTab,
    revisionRevealRequest,
    consumeRevealRequest,
    revealRevision,
    handleSearchResult
  }
}
