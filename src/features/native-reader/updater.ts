/** 宿主无关的应用更新状态机，封装 NSH 原生更新器的检查、断点下载与安装流程。 */

export interface AppUpdateInfo {
  version: string
  notes?: string | null
  url: string
  canInstall: boolean
  shell: boolean
}

export interface UpdateProgressInfo {
  received: number
  total?: number | null
}

export interface UpdaterShellInfo {
  version?: string | null
  build?: number | null
  nshVersion: string
  packages: boolean
}

export interface UpdaterAdapter {
  shellInfo(): UpdaterShellInfo
  checkForUpdate(options?: { locale?: string | null }): Promise<AppUpdateInfo | null>
  downloadUpdate(
    onProgress?: ((progress: UpdateProgressInfo) => void) | null,
    options?: { signal?: AbortSignal | null }
  ): Promise<void>
  installAndRestart(): Promise<void>
  installOnQuit(): Promise<void>
}

export type UpdatePhase =
  | 'idle'
  | 'unsupported'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'staged-on-quit'
  | 'error'

export interface UpdaterState {
  phase: UpdatePhase
  supported: boolean
  update: AppUpdateInfo | null
  progress: UpdateProgressInfo | null
  errorPhase: 'check' | 'install' | null
  signatureInvalid: boolean
  errorDetail: string | null
}

export interface UpdaterController {
  getState(): UpdaterState
  check(options?: { quiet?: boolean; locale?: string | null }): Promise<AppUpdateInfo | null>
  downloadAndInstall(mode: 'restart' | 'quit'): Promise<boolean>
  cancelDownload(): void
  dispose(): void
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { name?: unknown; code?: unknown }
  return record.name === 'AbortError' || record.code === 'ABORT_ERR'
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : String(error)
}

function isSignatureError(message: string): boolean {
  const lower = message.toLowerCase()
  return lower.includes('signature') || lower.includes('publickey') || lower.includes('not signed')
}

export function computeUpdatePercent(progress: UpdateProgressInfo | null): number | null {
  if (!progress || !progress.total || progress.total <= 0) return null
  return Math.max(0, Math.min(100, Math.round((progress.received / progress.total) * 100)))
}

export function initialUpdaterState(supported: boolean): UpdaterState {
  return {
    phase: 'idle',
    supported,
    update: null,
    progress: null,
    errorPhase: null,
    signatureInvalid: false,
    errorDetail: null
  }
}

export function createUpdaterController(
  adapter: UpdaterAdapter,
  onChange: (next: UpdaterState) => void
): UpdaterController {
  const probeSupported = () => {
    try {
      const version = adapter.shellInfo().version
      return typeof version === 'string' && version.trim().length > 0
    } catch {
      return false
    }
  }

  let state = initialUpdaterState(probeSupported())
  let disposed = false
  let activeAbort: AbortController | null = null
  let inFlightCheck: Promise<AppUpdateInfo | null> | null = null
  let inFlightQuiet = true

  function emit(patch: Partial<UpdaterState>) {
    if (disposed) return
    state = { ...state, ...patch }
    onChange(state)
  }

  async function check(options?: { quiet?: boolean; locale?: string | null }): Promise<AppUpdateInfo | null> {
    const quiet = options?.quiet === true
    // 正在下载或安装期间不覆盖当前进度；若已就绪待退出安装也不重复触发网络检查。
    if (state.phase === 'downloading' || state.phase === 'installing') {
      return state.update
    }
    if (state.phase === 'staged-on-quit' && quiet) {
      return state.update
    }
    if (inFlightCheck) {
      // 启动静默检查在途时若用户手动触发检查，将本次在途任务升级为显式检查并立即切入 checking 态，
      // 避免无更新或失败结果被静默吞掉。
      if (!quiet && inFlightQuiet) {
        inFlightQuiet = false
        emit({
          supported: true,
          phase: 'checking',
          progress: null,
          errorPhase: null,
          signatureInvalid: false,
          errorDetail: null
        })
      }
      return inFlightCheck
    }

    const supported = probeSupported()
    if (!supported) {
      if (!quiet) {
        emit({
          supported: false,
          phase: 'unsupported',
          errorPhase: null,
          signatureInvalid: false,
          errorDetail: null
        })
      } else if (state.supported) {
        emit({ supported: false })
      }
      return null
    }

    inFlightQuiet = quiet
    if (!quiet) {
      emit({
        supported: true,
        phase: 'checking',
        progress: null,
        errorPhase: null,
        signatureInvalid: false,
        errorDetail: null
      })
    }

    const task = (async () => {
      try {
        const found = await adapter.checkForUpdate(options?.locale ? { locale: options.locale } : undefined)
        if (disposed) return null
        if (!found) {
          if (!inFlightQuiet) {
            emit({
              supported: true,
              phase: 'up-to-date',
              update: null,
              progress: null,
              errorPhase: null,
              signatureInvalid: false,
              errorDetail: null
            })
          }
          return null
        }
        emit({
          supported: true,
          phase: 'available',
          update: found,
          progress: null,
          errorPhase: null,
          signatureInvalid: false,
          errorDetail: null
        })
        return found
      } catch (error) {
        if (disposed) return null
        if (!inFlightQuiet) {
          const detail = extractErrorMessage(error)
          emit({
            supported: true,
            phase: 'error',
            progress: null,
            errorPhase: 'check',
            signatureInvalid: isSignatureError(detail),
            errorDetail: detail
          })
        }
        return null
      } finally {
        inFlightCheck = null
        inFlightQuiet = true
      }
    })()

    inFlightCheck = task
    return task
  }

  async function downloadAndInstall(mode: 'restart' | 'quit'): Promise<boolean> {
    const update = state.update
    if (!update || !update.canInstall) return false
    if (state.phase === 'downloading' || state.phase === 'installing') return false

    const abortController = new AbortController()
    activeAbort = abortController
    emit({
      phase: 'downloading',
      progress: { received: 0, total: null },
      errorPhase: null,
      signatureInvalid: false,
      errorDetail: null
    })

    try {
      // 节流高频下载进度回调（约 60ms 或百分比推进时发帧），避免高速网络下每 chunk 触发整页重绘。
      let lastEmitAt = 0
      let lastPercent: number | null = null
      await adapter.downloadUpdate(
        (progress) => {
          if (disposed || activeAbort !== abortController) return
          const now = Date.now()
          const pct = computeUpdatePercent(progress)
          const finished = progress.total != null && progress.total > 0 && progress.received >= progress.total
          if (!finished && lastEmitAt > 0 && now - lastEmitAt < 60 && pct === lastPercent) return
          lastEmitAt = now
          lastPercent = pct
          emit({ progress })
        },
        { signal: abortController.signal }
      )
      if (disposed) return false
      if (abortController.signal.aborted) {
        if (activeAbort === abortController) activeAbort = null
        emit({
          phase: 'available',
          progress: null,
          errorPhase: null,
          signatureInvalid: false,
          errorDetail: null
        })
        return false
      }
      activeAbort = null

      emit({ phase: 'installing', progress: null })
      if (mode === 'restart') {
        await adapter.installAndRestart()
      } else {
        await adapter.installOnQuit()
        if (!disposed) {
          emit({ phase: 'staged-on-quit', progress: null })
        }
      }
      return true
    } catch (error) {
      if (activeAbort === abortController) activeAbort = null
      if (disposed) return false
      if (isAbortError(error) || abortController.signal.aborted) {
        emit({
          phase: 'available',
          progress: null,
          errorPhase: null,
          signatureInvalid: false,
          errorDetail: null
        })
        return false
      }
      const detail = extractErrorMessage(error)
      emit({
        phase: 'error',
        progress: null,
        errorPhase: 'install',
        signatureInvalid: isSignatureError(detail),
        errorDetail: detail
      })
      return false
    }
  }

  function cancelDownload() {
    if (!activeAbort) return
    const controller = activeAbort
    activeAbort = null
    controller.abort()
  }

  function dispose() {
    disposed = true
    cancelDownload()
  }

  return {
    getState: () => state,
    check,
    downloadAndInstall,
    cancelDownload,
    dispose
  }
}
