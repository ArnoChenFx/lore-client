import {
  BookOpen,
  Boxes,
  Code2,
  Cpu,
  Database,
  Film,
  FlaskConical,
  FolderGit2,
  Gamepad2,
  Globe2,
  Image as ImageIcon,
  Music2,
  Package,
  Palette,
  Rocket,
  Terminal,
  type LucideIcon
} from 'lucide-react'

import type { RepositoryIconId } from '../../types'

/** 图标组件只在渲染边界映射，偏好文件始终保存左侧的稳定语义 ID。 */
export const REPOSITORY_ICON_COMPONENTS = {
  boxes: Boxes,
  'folder-git': FolderGit2,
  code: Code2,
  gamepad: Gamepad2,
  globe: Globe2,
  database: Database,
  package: Package,
  book: BookOpen,
  palette: Palette,
  image: ImageIcon,
  music: Music2,
  film: Film,
  flask: FlaskConical,
  cpu: Cpu,
  terminal: Terminal,
  rocket: Rocket
} satisfies Record<RepositoryIconId, LucideIcon>

interface RepositoryIconGlyphProps {
  icon: RepositoryIconId
  size?: number
}

/** 所有工作区图标统一经过此组件渲染，未知字符串无法进入组件映射。 */
export function RepositoryIconGlyph({ icon, size = 16 }: RepositoryIconGlyphProps) {
  const Glyph = REPOSITORY_ICON_COMPONENTS[icon]
  return <Glyph size={size} />
}
