import { useCallback, useEffect, useReducer, useState } from 'react'

import type { WorkspaceLayout } from '../types'
import { useClientPreferences } from './useClientPreferences'

export const DEFAULT_WORKSPACE_LAYOUT: WorkspaceLayout = {
  sidebarWidth: 224,
  inspectorWidth: 620
}
const SIDEBAR_MIN = 190
const SIDEBAR_MAX = 390
const INSPECTOR_MIN = 340
const CONTENT_MIN = 320
const RESIZER_TOTAL = 5
// 分隔条宽 5px 且 1px 基准线居中于第 3 像素；与工具栏右边框（width - 1）对齐需减去 3px。
const RESIZER_LINE_OFFSET = 3
const DEFAULT_PRIMARY_WIDTH = 736
const WORKSPACE_FRAME = 2

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), Math.max(minimum, maximum))
}

/** 侧栏和中栏各保留独立的偏好宽度。只在显示时扣除侧栏，收起时能恢复原来拖动的位置。 */
export function resolveWorkspaceColumns(
  layout: WorkspaceLayout,
  containerWidth: number,
  alignedWidth: number,
  pinned: boolean
) {
  const sidebarWidth = pinned
    ? clamp(
        layout.sidebarWidth,
        SIDEBAR_MIN,
        Math.min(SIDEBAR_MAX, containerWidth - CONTENT_MIN - INSPECTOR_MIN - 2 * RESIZER_TOTAL)
      )
    : 0
  const available = containerWidth - (pinned ? sidebarWidth + RESIZER_TOTAL : 0)
  // 固定后顶部不再展示分支选择器，不能用缩短后的工具栏宽度挤压中栏。
  // 小窗口优先给右栏留出文件树和 Diff 的空间，宽窗口仍让历史标题有完整的默认列宽。
  const preferred = pinned
    ? Math.min(
        DEFAULT_PRIMARY_WIDTH,
        Math.max(
          DEFAULT_PRIMARY_WIDTH - sidebarWidth - RESIZER_TOTAL,
          available - DEFAULT_WORKSPACE_LAYOUT.inspectorWidth - RESIZER_TOTAL
        )
      )
    : alignedWidth
  const primaryWidth = clampPrimaryWidth(layout.primaryWidth ?? preferred, available)
  return { sidebarWidth, primaryWidth }
}

function clampPrimaryWidth(width: number, containerWidth: number): number {
  return clamp(width, CONTENT_MIN, containerWidth - INSPECTOR_MIN - RESIZER_TOTAL)
}

/**
 * 读取顶部主工具栏最后一个按钮（Push）的右边缘位置，供默认布局把分隔线对齐到 Push 右边框。
 * 不能测量整个 `.toolbar__segments`，因为它在网格 `1fr` 列中会拉伸至右侧按钮组。
 */
function measureToolbarAlignedPrimaryWidth(): number {
  if (typeof document === 'undefined') {
    return DEFAULT_PRIMARY_WIDTH
  }
  const syncSegment = document.querySelector<HTMLElement>('.toolbar__sync-segment')
  if (!syncSegment) {
    return DEFAULT_PRIMARY_WIDTH
  }
  const toolbar = syncSegment.closest<HTMLElement>('.toolbar')
  const leftEdge = toolbar ? toolbar.getBoundingClientRect().left : 0
  const rightEdge = syncSegment.getBoundingClientRect().right - leftEdge
  return rightEdge > 0 ? Math.round(rightEdge) - RESIZER_LINE_OFFSET : DEFAULT_PRIMARY_WIDTH
}

/**
 * 首次渲染时工作区节点尚未挂载，使用视口宽度扣除应用外框估算可用宽度。
 * 后续真实拖拽仍由 PaneResizer 传入 workspace.clientWidth，不依赖该估算。
 */
function readInitialContainerWidth(): number {
  if (typeof document === 'undefined') {
    return DEFAULT_WORKSPACE_LAYOUT.inspectorWidth + CONTENT_MIN + RESIZER_TOTAL
  }
  return Math.max(0, document.documentElement.clientWidth - WORKSPACE_FRAME)
}

/**
 * 将已保存布局重新放进当前双栏窗口。
 *
 * 左侧主栏按 GitHub Desktop 模式固定宽度并保留 `CONTENT_MIN`，右侧 Inspector/Diff
 * 至少保留 `INSPECTOR_MIN` 并吸收窗口缩放。保留旧字段以维持偏好文件向后兼容。
 */
function fitLayoutToContainer(layout: WorkspaceLayout, containerWidth: number): WorkspaceLayout {
  const sidebarWidth = clamp(layout.sidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX)
  const inspectorMaximum = containerWidth - CONTENT_MIN - RESIZER_TOTAL

  return {
    sidebarWidth,
    inspectorWidth: clamp(layout.inspectorWidth, INSPECTOR_MIN, inspectorMaximum),
    ...(layout.primaryWidth !== undefined
      ? { primaryWidth: clampPrimaryWidth(layout.primaryWidth, containerWidth) }
      : undefined)
  }
}

export interface WorkspaceLayoutState {
  layout: WorkspaceLayout
  committedLayout: WorkspaceLayout
}

type WorkspaceLayoutAction =
  | { type: 'hydrate'; layout: WorkspaceLayout; containerWidth: number }
  | { type: 'fit' | 'reset'; containerWidth: number }
  | { type: 'sidebar' | 'inspector' | 'primary'; width: number; containerWidth: number; commit: boolean }

/** 拖动只更新预览；提交边界才更新偏好订阅者可见的布局。 */
export function workspaceLayoutReducer(
  state: WorkspaceLayoutState,
  action: WorkspaceLayoutAction
): WorkspaceLayoutState {
  const current = state.layout
  let layout: WorkspaceLayout
  switch (action.type) {
    case 'hydrate':
      layout = fitLayoutToContainer(action.layout, action.containerWidth)
      break
    case 'fit':
      layout = fitLayoutToContainer(current, action.containerWidth)
      break
    case 'reset':
      layout = fitLayoutToContainer(DEFAULT_WORKSPACE_LAYOUT, action.containerWidth)
      break
    case 'sidebar':
      layout = {
        ...current,
        sidebarWidth: clamp(
          action.width,
          SIDEBAR_MIN,
          Math.min(SIDEBAR_MAX, action.containerWidth - INSPECTOR_MIN - CONTENT_MIN - 2 * RESIZER_TOTAL)
        )
      }
      break
    case 'inspector':
      layout = {
        ...current,
        inspectorWidth: clamp(action.width, INSPECTOR_MIN, action.containerWidth - CONTENT_MIN - RESIZER_TOTAL)
      }
      break
    case 'primary':
      layout = {
        ...current,
        primaryWidth: clampPrimaryWidth(action.width, action.containerWidth)
      }
      break
  }
  if (
    layout.sidebarWidth === current.sidebarWidth &&
    layout.inspectorWidth === current.inspectorWidth &&
    layout.primaryWidth === current.primaryWidth
  ) {
    layout = current
  }
  const commit = !('commit' in action) || action.commit
  const saved = state.committedLayout
  const committedLayout =
    commit &&
    (layout.sidebarWidth !== saved.sidebarWidth ||
      layout.inspectorWidth !== saved.inspectorWidth ||
      layout.primaryWidth !== saved.primaryWidth)
      ? layout
      : saved
  return layout === current && committedLayout === saved ? state : { layout, committedLayout }
}

/**
 * 管理双栏工作区尺寸：左侧主栏默认对齐主工具栏末段右边缘，缩放窗口时由右侧 Inspector/Diff 吸收变化。
 */
export function useWorkspaceLayout() {
  const { preferences, ready, update } = useClientPreferences()
  /*
   * 原生偏好文件是启动快照，不是布局拖动期间的第二个实时状态源。
   *
   * Tauri 初始化完成前这里为 false；完成后只把磁盘值灌入一次。若持续监听
   * preferences.workspaceLayout，每次拖动都会形成
   * “本地布局 → 全局偏好 → 重新夹紧本地布局”的双向更新环。两次夹紧所处的
   * 渲染时机不同，分割条到达最小/最大宽度时便可能在相邻边界值间反复覆盖。
   */
  const [hydrated, setHydrated] = useState(ready)
  const [alignedPrimaryWidth, setAlignedPrimaryWidth] = useState(measureToolbarAlignedPrimaryWidth)
  const [containerWidth, setContainerWidth] = useState(readInitialContainerWidth)
  const [{ layout, committedLayout }, dispatch] = useReducer(
    workspaceLayoutReducer,
    preferences.workspaceLayout,
    (initial) => {
      const fitted = fitLayoutToContainer(initial, readInitialContainerWidth())
      return { layout: fitted, committedLayout: fitted }
    }
  )

  /*
   * 偏好就绪后把磁盘值灌入一次。水合通常发生在挂载之后（偏好文件异步读取完成），
   * 此时 .workspace 已挂载，优先读取真实宽度与原 effect 语义一致；无 DOM 环境或
   * 节点缺失时回退到视口估算，由下方挂载时的 resize 校正兜底。
   */
  if (ready && !hydrated) {
    setHydrated(true)
    dispatch({
      type: 'hydrate',
      layout: preferences.workspaceLayout,
      containerWidth:
        typeof document === 'undefined'
          ? readInitialContainerWidth()
          : (document.querySelector<HTMLElement>('.workspace')?.clientWidth ?? readInitialContainerWidth())
    })
  }

  useEffect(() => {
    // 水合前不能把内存默认值写回磁盘，否则会覆盖尚未读取完成的用户布局。
    if (ready && hydrated) update({ workspaceLayout: committedLayout })
  }, [committedLayout, hydrated, ready, update])

  useEffect(() => {
    /**
     * 监听工作区与主工具栏分段区的真实尺寸变化。
     * 窗口缩小时重新夹紧已保存列宽，未自定义列宽时则持续对齐 Push 按钮右边缘。
     */
    const syncViewportBounds = () => {
      const nextContainerWidth =
        document.querySelector<HTMLElement>('.workspace')?.clientWidth ?? readInitialContainerWidth()
      setContainerWidth(nextContainerWidth)
      setAlignedPrimaryWidth(measureToolbarAlignedPrimaryWidth())
      dispatch({ type: 'fit', containerWidth: nextContainerWidth })
    }

    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncViewportBounds) : null
    const segments = document.querySelector<HTMLElement>('.toolbar__segments')
    const syncSegment = document.querySelector<HTMLElement>('.toolbar__sync-segment')
    const workspace = document.querySelector<HTMLElement>('.workspace')
    if (observer && segments) observer.observe(segments)
    if (observer && syncSegment) observer.observe(syncSegment)
    if (observer && workspace) observer.observe(workspace)

    window.addEventListener('resize', syncViewportBounds)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', syncViewportBounds)
    }
  }, [])

  const resizeSidebar = useCallback((nextWidth: number, nextContainerWidth: number, commit = true) => {
    dispatch({ type: 'sidebar', width: nextWidth, containerWidth: nextContainerWidth, commit })
  }, [])

  const resizeInspector = useCallback((nextWidth: number, nextContainerWidth: number, commit = true) => {
    dispatch({ type: 'inspector', width: nextWidth, containerWidth: nextContainerWidth, commit })
  }, [])

  const { sidebarWidth, primaryWidth } = resolveWorkspaceColumns(
    layout,
    containerWidth,
    alignedPrimaryWidth,
    preferences.branchSidebarVisible
  )
  const resizePrimary = useCallback(
    (nextWidth: number, nextContainerWidth: number, commit = true) => {
      // 拖动的起点是中栏本身的可见宽度，约束时只计算一次侧栏和它的分割线。
      dispatch({
        type: 'primary',
        width: nextWidth,
        containerWidth: nextContainerWidth - (sidebarWidth ? sidebarWidth + RESIZER_TOTAL : 0),
        commit
      })
    },
    [sidebarWidth]
  )

  const resetLayout = useCallback(() => {
    const nextContainerWidth =
      document.querySelector<HTMLElement>('.workspace')?.clientWidth ?? readInitialContainerWidth()
    setContainerWidth(nextContainerWidth)
    setAlignedPrimaryWidth(measureToolbarAlignedPrimaryWidth())
    dispatch({ type: 'reset', containerWidth: nextContainerWidth })
  }, [])

  return {
    sidebarWidth,
    layout,
    primaryWidth,
    resizeSidebar,
    resizeInspector,
    resizePrimary,
    resetLayout
  }
}
