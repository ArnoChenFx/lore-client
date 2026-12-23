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

/**
 * 图标选项没有可见名称或 Tooltip；稳定英文短名只作为 radiogroup 内的可访问名称，
 * 避免为纯图形选项维护一整套不会展示给用户的双语资源。
 */
export const REPOSITORY_ICON_ACCESSIBLE_NAMES = {
  boxes: 'Default',
  'folder-git': 'Source',
  code: 'Code',
  gamepad: 'Game',
  globe: 'Web',
  database: 'Data',
  package: 'Package',
  book: 'Documentation',
  palette: 'Design',
  image: 'Image',
  music: 'Audio',
  film: 'Video',
  flask: 'Experiment',
  cpu: 'System',
  terminal: 'Tooling',
  rocket: 'Release'
} satisfies Record<RepositoryIconId, string>

interface RepositoryIconGlyphProps {
  icon: RepositoryIconId
  size?: number
}

/** 所有工作区图标统一经过此组件渲染，未知字符串无法进入组件映射。 */
export function RepositoryIconGlyph({ icon, size = 16 }: RepositoryIconGlyphProps) {
  const Glyph = REPOSITORY_ICON_COMPONENTS[icon]
  return <Glyph size={size} />
}
