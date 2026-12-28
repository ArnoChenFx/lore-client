import type { MergeConflictResolution } from '@pierre/diffs'
import { UnresolvedFile, type FileContents } from '@pierre/diffs/react'
import { preloadUnresolvedFile } from '@pierre/diffs/ssr'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useColorSchemes } from '../../hooks/useColorSchemes'
import type { ResolvedTheme } from '../../types'
import { createDiffsLocalization } from '../lib'
import {
  normalizeLoreConflictContent,
  resolvePreparedConflict,
  type ConflictRegionAction,
  type NormalizedLoreConflictContent
} from '../portable'
import { TextButton } from './ControlPrimitives'

export {
  normalizeLoreConflictContent,
  resolvePreparedConflict,
  type ConflictRegionAction,
  type NormalizedLoreConflictContent
}

export interface ConflictResolutionResult {
  /** Diffs 生成解决内容时所基于的原始工作区正文。 */
  expectedContent: string
  /** 应写回工作区的解决后完整正文。 */
  resolvedContent: string
}

export interface ConflictResolutionViewProps {
  /** 带冲突标记的真实工作区文本内容。 */
  content: string
  /** 冲突文件名（用于语言识别与文件头展示）。 */
  fileName: string
  /** 当前应用的解析主题。 */
  themeType: ResolvedTheme
  /** 用户选择某个区域后给出读取时正文与解决后正文；调用方负责条件写回与刷新。 */
  onResolved: (result: ConflictResolutionResult) => void
}

const RESOLUTION_OPTIONS: Array<{ resolution: MergeConflictResolution; labelKey: string }> = [
  { resolution: 'current', labelKey: 'conflictAcceptCurrentChange' },
  { resolution: 'incoming', labelKey: 'conflictAcceptIncomingChange' },
  { resolution: 'both', labelKey: 'conflictAcceptBothChanges' }
]

type PreparedConflictResolution = Awaited<ReturnType<typeof preloadUnresolvedFile>>

/**
 * 使用 Diffs 自己的解析器预检冲突正文，并把所有解析异常收敛为稳定结果。
 *
 * Lore Status 与工作区文件读取不是同一个原子快照：外部编辑器可能在两者之间改写
 * 冲突标记。预检必须复用最终渲染器的解析规则，避免自建简化计数器错误放行嵌套、
 * diff3 基线段或第三方库不支持的边界组合。
 */
export async function prepareConflictResolution(
  file: FileContents,
  options: Parameters<typeof preloadUnresolvedFile>[0]['options']
): Promise<{ status: 'ready'; value: PreparedConflictResolution } | { status: 'invalid' }> {
  try {
    const normalizedFile = { ...file, contents: normalizeLoreConflictContent(file.contents).contents }
    return { status: 'ready', value: await preloadUnresolvedFile({ file: normalizedFile, options }) }
  } catch {
    return { status: 'invalid' }
  }
}

/**
 * 行内冲突解决视图：把带标记的冲突内容交给 Diffs 库的 UnresolvedFile 渲染。
 *
 * React 封装会统一接管默认按钮的 onMergeConflictAction，因此这里通过官方扩展点
 * `renderMergeConflictUtility` 渲染当前语言的接受按钮；点击后使用已预检正文和
 * Diffs action 的精确区域生成完整文件，由上层容器写回工作区并重新读取快照。
 * 组件不直接调用 Lore，避免把行内 UI 与写操作时序耦合。
 */
export function ConflictResolutionView({ content, fileName, themeType, onResolved }: ConflictResolutionViewProps) {
  const { i18n, t } = useTranslation()
  const { resolved: colorSchemes } = useColorSchemes()
  const language = i18n.resolvedLanguage
  const file = useMemo<FileContents>(() => ({ name: fileName, contents: content }), [content, fileName])
  const normalizedConflict = useMemo(() => normalizeLoreConflictContent(content), [content])
  const diffsLocalization = useMemo(
    () =>
      createDiffsLocalization({
        // 显式绑定本次渲染语言，避免 Diffs 的长生命周期回调在切换语言后保留旧文案。
        unmodifiedLines: (count) => t('status.diffUnmodifiedLines', { count, lng: language }),
        moreUnchangedContext: t('diffMoreUnchangedContext', { lng: language }),
        expandAll: t('diffExpandAll', { lng: language }),
        noNewlineAtEnd: t('diffNoNewlineAtEnd', { lng: language }),
        currentChangeMarker: t('diffCurrentChangeMarker', { lng: language }),
        incomingChangeMarker: t('diffIncomingChangeMarker', { lng: language }),
        acceptCurrentChange: t('conflictAcceptCurrentChange', { lng: language }),
        acceptIncomingChange: t('conflictAcceptIncomingChange', { lng: language }),
        acceptBothChanges: t('conflictAcceptBothChanges', { lng: language })
      }),
    [language, t]
  )
  const options = useMemo(
    () => ({
      ...diffsLocalization,
      theme: {
        dark: colorSchemes.dark,
        light: colorSchemes.light
      },
      themeType,
      mergeConflictActionsType: 'none' as const
    }),
    [colorSchemes.dark, colorSchemes.light, diffsLocalization, themeType]
  )
  const [prepared, setPrepared] = useState<
    | { file: FileContents; status: 'ready'; value: PreparedConflictResolution }
    | { file: FileContents; status: 'invalid' }
    | null
  >(null)

  useEffect(() => {
    let active = true
    void prepareConflictResolution(file, options).then((result) => {
      if (active) setPrepared({ file, ...result })
    })
    return () => {
      // 文件切换后丢弃旧预检结果，避免把上一个冲突文件的合法性套到新正文上；
      // 渲染期通过 prepared.file 与当前 file 的引用比较过滤过期结果。
      active = false
    }
  }, [file, options])

  const renderActions = useCallback(
    (action: ConflictRegionAction) => (
      <span className="conflict-resolution-actions">
        {RESOLUTION_OPTIONS.map(({ resolution, labelKey }) => (
          <TextButton
            key={resolution}
            onClick={() => {
              const resolvedFile = resolvePreparedConflict(
                { ...file, contents: normalizedConflict.contents },
                action,
                resolution,
                normalizedConflict.syntheticMarkerLineIndices
              )
              if (resolvedFile) {
                onResolved({ expectedContent: content, resolvedContent: resolvedFile.contents })
              }
            }}
          >
            {t(labelKey as never)}
          </TextButton>
        ))}
      </span>
    ),
    [content, file, normalizedConflict, onResolved, t]
  )

  if (prepared?.file !== file) {
    return (
      <div className="working-diff__empty" aria-busy="true">
        <strong>{t('conflictContentChecking')}</strong>
      </div>
    )
  }

  if (prepared.status === 'invalid') {
    return (
      <div className="working-diff__empty is-error" role="alert">
        <strong>{t('conflictContentInvalid')}</strong>
        <span>{t('conflictContentInvalidHint')}</span>
      </div>
    )
  }

  const usingDefaultScheme = themeType === 'dark' ? colorSchemes.isDarkDefault : colorSchemes.isLightDefault

  return (
    <div className="conflict-resolution-view" data-lore-default-scheme={usingDefaultScheme ? 'true' : 'false'}>
      <UnresolvedFile
        file={prepared.value.file}
        options={options}
        prerenderedHTML={prepared.value.prerenderedHTML}
        renderMergeConflictUtility={renderActions}
      />
    </div>
  )
}
