import { File, type FileContents } from '@pierre/diffs/react'
import { useMemo } from 'react'

import { useColorSchemes } from '../../hooks/useColorSchemes'
import type { ResolvedTheme } from '../../types'

export interface TextCodeViewProps {
  /** 待展示的完整文本正文。 */
  content: string
  /** 仓库相对路径，用于 Diffs/Shiki 按扩展名识别语法语言。 */
  filePath: string
  /** 当前应用的解析主题（暗色或浅色）。 */
  themeType: ResolvedTheme
}

/**
 * 基于 Diffs 库 `<File>` 渲染的只读语法高亮代码视图，供工作区文件预览复用。
 *
 * 与 TextDiffView 共享同一套配色方案选择和按需加载边界，避免为纯文本预览引入
 * 第二套高亮引擎。
 */
export function TextCodeView({ content, filePath, themeType }: TextCodeViewProps) {
  const { resolved: colorSchemes } = useColorSchemes()
  const file = useMemo<FileContents>(() => ({ name: filePath, contents: content }), [content, filePath])
  const usingDefaultScheme = themeType === 'dark' ? colorSchemes.isDarkDefault : colorSchemes.isLightDefault

  return (
    <div className="text-code-view" data-lore-default-scheme={usingDefaultScheme ? 'true' : 'false'}>
      <File
        file={file}
        options={{
          theme: {
            dark: colorSchemes.dark,
            light: colorSchemes.light
          },
          themeType,
          disableFileHeader: true,
          disableLineNumbers: false,
          overflow: 'scroll'
        }}
      />
    </div>
  )
}
