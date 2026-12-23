import type { ReactNode, Ref } from 'react'

interface AppWorkspaceProps {
  workspaceRef: Ref<HTMLElement | null>
  repositoryOpen: boolean
  sidebarWidth: number
  primaryWidth: number
  inspectorVisible: boolean
  children: ReactNode
}

/**
 * 主工作区支持在双栏左侧固定导航树：左侧为带顶部标签的主内容栏，右侧为上下文 Diff/Inspector/预览栏。
 *
 * 左侧主栏固定宽度、右侧内容区自适应窗口缩放；这里统一拥有 Grid 列模板，
 * 后续拆分单个领域视图时无需再次触碰窗口外壳。
 */
export function AppWorkspace({
  workspaceRef,
  repositoryOpen,
  sidebarWidth,
  primaryWidth,
  inspectorVisible,
  children
}: AppWorkspaceProps) {
  // 标签和分支总览也可以收起右栏。没有侧栏时不额外保留宽度为零的网格轨道。
  const navigation = sidebarWidth > 0 ? `${sidebarWidth}px 5px ` : ''
  const content = inspectorVisible ? `${primaryWidth}px 5px minmax(340px, 1fr)` : 'minmax(320px, 1fr)'
  return (
    <main
      ref={workspaceRef}
      className="workspace"
      style={
        repositoryOpen
          ? {
              gridTemplateColumns: navigation + content
            }
          : undefined
      }
    >
      {children}
    </main>
  )
}
