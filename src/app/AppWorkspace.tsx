import type { ReactNode, Ref } from 'react'

interface AppWorkspaceProps {
  workspaceRef: Ref<HTMLElement | null>
  repositoryOpen: boolean
  inspectorWidth: number
  inspectorVisible: boolean
  children: ReactNode
}

/**
 * 主工作区的双栏组合：左侧为带顶部标签的主内容栏，右侧为上下文 Diff/Inspector/预览栏。
 *
 * 这里统一拥有 Grid 列模板；左右内容和分割线仍由 App 作为明确的工作区插槽传入，
 * 后续拆分单个领域视图时无需再次触碰窗口外壳。
 */
export function AppWorkspace({
  workspaceRef,
  repositoryOpen,
  inspectorWidth,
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
              gridTemplateColumns: inspectorVisible
                ? `minmax(320px, 1fr) 5px ${inspectorWidth}px`
                : 'minmax(320px, 1fr)'
            }
          : undefined
      }
    >
      {children}
    </main>
  )
}
