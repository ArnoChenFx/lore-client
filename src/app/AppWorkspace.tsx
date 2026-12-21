import type { ReactNode, Ref } from 'react'

interface AppWorkspaceProps {
  workspaceRef: Ref<HTMLElement | null>
  repositoryOpen: boolean
  primaryWidth: number
  inspectorVisible: boolean
  children: ReactNode
}

/**
 * 主工作区的双栏组合：左侧为带顶部标签的主内容栏，右侧为上下文 Diff/Inspector/预览栏。
 *
 * 左侧主栏固定宽度、右侧内容区自适应窗口缩放；这里统一拥有 Grid 列模板，
 * 后续拆分单个领域视图时无需再次触碰窗口外壳。
 */
export function AppWorkspace({
  workspaceRef,
  repositoryOpen,
  primaryWidth,
  inspectorVisible,
  children
}: AppWorkspaceProps) {
  return (
    <main
      ref={workspaceRef}
      className="workspace"
      style={
        repositoryOpen
          ? {
              gridTemplateColumns: inspectorVisible ? `${primaryWidth}px 5px minmax(340px, 1fr)` : 'minmax(320px, 1fr)'
            }
          : undefined
      }
    >
      {children}
    </main>
  )
}
