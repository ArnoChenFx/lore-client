import { useEffect, useRef, useState } from 'react'

import { useAdjustFromProps } from '../../hooks/useAdjustFromProps'
import { loadFileLockStatus } from '../../services/lore'
import { LatestTaskQueue } from '../../shared/lib'
import type { LoreFileLock } from '../../types'

export type WorkspaceLockState = 'loading' | 'ready' | 'unavailable'

/**
 * 普通快照只包含变更文件的锁。浏览其他文件时只查询当前主选择，不触发全仓查询。
 * 结果同时绑定仓库、分支、路径和快照代次，旧请求完成不能把“未查到”冒充为“未锁定”。
 */
export function useWorkspaceFileLock(
  repositoryPath: string,
  branch: string,
  path: string | undefined,
  version: string | undefined,
  enabled: boolean
) {
  const key = enabled && path ? JSON.stringify([repositoryPath, branch, path, version]) : null
  const queue = useRef(new LatestTaskQueue())
  const [result, setResult] = useState<{ key: string; state: WorkspaceLockState; lock?: LoreFileLock }>()
  // 从 A 跳至 B 再迅速返回 A 时，不能临时复用上次 A 的“未锁定”结论。
  useAdjustFromProps(key ?? '', () => setResult(undefined))
  useEffect(() => {
    const current = queue.current
    current.activate()
    if (!key || !path) return
    let active = true
    // 连续切换文件只保留最后一个等待请求，严格模式下也不重复进入 IPC。
    const timer = setTimeout(() => {
      void current
        .run(() => loadFileLockStatus(repositoryPath, branch, [path]))
        .then(
          (locks) => {
            if (active)
              setResult({
                key,
                state: 'ready',
                lock: locks.find((lock) => lock.path === path && lock.branch === branch)
              })
          },
          () => {
            if (active) setResult({ key, state: 'unavailable' })
          }
        )
    }, 80)
    return () => {
      active = false
      clearTimeout(timer)
      current.dispose()
    }
  }, [branch, key, path, repositoryPath])
  if (!key) return { state: 'unavailable' as const, lock: undefined }
  if (result?.key !== key) return { state: 'loading' as const, lock: undefined }
  return result
}
