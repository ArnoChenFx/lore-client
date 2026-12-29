import { describe, expect, test } from 'bun:test'

import {
  computeUpdatePercent,
  createUpdaterController,
  type AppUpdateInfo,
  type UpdaterAdapter,
  type UpdaterState
} from './updater'

function createAdapter(overrides: Partial<UpdaterAdapter> = {}): UpdaterAdapter {
  return {
    shellInfo: () => ({ version: '0.2.24', build: 1, nshVersion: '0.11.1', packages: false }),
    checkForUpdate: async () => null,
    downloadUpdate: async () => {},
    installAndRestart: async () => {},
    installOnQuit: async () => {},
    ...overrides
  }
}

const sampleUpdate: AppUpdateInfo = {
  version: '0.2.25',
  notes: '## Changes\n- Signed native updates',
  url: 'https://github.com/ArnoChenFx/lore-client/releases/download/v0.2.25/Lore-Client-0.2.25-windows-x86_64.zip',
  canInstall: true,
  shell: false
}

describe('native updater controller', () => {
  test('reports unsupported on manual check in development runs while staying silent on startup', async () => {
    const states: UpdaterState[] = []
    const controller = createUpdaterController(
      createAdapter({
        shellInfo: () => ({ version: null, build: null, nshVersion: '0.11.1', packages: false })
      }),
      (next) => states.push(next)
    )

    expect(controller.getState().supported).toBe(false)
    expect(await controller.check({ quiet: true })).toBeNull()
    expect(controller.getState().phase).toBe('idle')

    expect(await controller.check({ quiet: false })).toBeNull()
    expect(controller.getState().phase).toBe('unsupported')
    expect(states.at(-1)?.phase).toBe('unsupported')
  })

  test('stays silent on startup check failure and surfaces signature errors on manual check', async () => {
    const controller = createUpdaterController(
      createAdapter({
        checkForUpdate: async () => {
          throw new Error('update manifest: the signature does not match the app publicKey')
        }
      }),
      () => {}
    )

    expect(await controller.check({ quiet: true })).toBeNull()
    expect(controller.getState().phase).toBe('idle')

    expect(await controller.check({ quiet: false, locale: 'zh-CN' })).toBeNull()
    expect(controller.getState().phase).toBe('error')
    expect(controller.getState().errorPhase).toBe('check')
    expect(controller.getState().signatureInvalid).toBe(true)
  })

  test('streams download progress and supports install on quit as well as restart', async () => {
    let installedMode = ''
    const observedProgress: number[] = []
    const controller = createUpdaterController(
      createAdapter({
        checkForUpdate: async () => sampleUpdate,
        downloadUpdate: async (onProgress) => {
          onProgress?.({ received: 250, total: 1000 })
          onProgress?.({ received: 1000, total: 1000 })
        },
        installOnQuit: async () => {
          installedMode = 'quit'
        },
        installAndRestart: async () => {
          installedMode = 'restart'
        }
      }),
      (next) => {
        const pct = computeUpdatePercent(next.progress)
        if (pct !== null) observedProgress.push(pct)
      }
    )

    const found = await controller.check({ quiet: true, locale: 'en-US' })
    expect(found?.version).toBe('0.2.25')
    expect(controller.getState().phase).toBe('available')

    const staged = await controller.downloadAndInstall('quit')
    expect(staged).toBe(true)
    expect(installedMode).toBe('quit')
    expect(controller.getState().phase).toBe('staged-on-quit')
    expect(observedProgress).toEqual([25, 100])
  })

  test('returns cleanly to available when download is cancelled and keeps update for retry on failure', async () => {
    let shouldFail = false
    const controller = createUpdaterController(
      createAdapter({
        checkForUpdate: async () => sampleUpdate,
        downloadUpdate: async (_onProgress, options) => {
          if (shouldFail) throw new Error('network reset during download')
          await new Promise<void>((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            })
          })
        }
      }),
      () => {}
    )

    await controller.check({ quiet: false })
    const downloading = controller.downloadAndInstall('restart')
    expect(controller.getState().phase).toBe('downloading')
    controller.cancelDownload()
    expect(await downloading).toBe(false)
    expect(controller.getState().phase).toBe('available')
    expect(controller.getState().errorDetail).toBeNull()

    shouldFail = true
    expect(await controller.downloadAndInstall('restart')).toBe(false)
    expect(controller.getState().phase).toBe('error')
    expect(controller.getState().errorPhase).toBe('install')
    expect(controller.getState().update?.version).toBe('0.2.25')
  })

  test('returns to available when download resolves right after cancellation', async () => {
    let finishDownload!: () => void
    let installCalled = false
    const controller = createUpdaterController(
      createAdapter({
        checkForUpdate: async () => sampleUpdate,
        downloadUpdate: async () => {
          await new Promise<void>((resolve) => {
            finishDownload = resolve
          })
        },
        installAndRestart: async () => {
          installCalled = true
        }
      }),
      () => {}
    )

    await controller.check({ quiet: false })
    const downloading = controller.downloadAndInstall('restart')
    expect(controller.getState().phase).toBe('downloading')
    controller.cancelDownload()
    finishDownload()
    expect(await downloading).toBe(false)
    expect(installCalled).toBe(false)
    expect(controller.getState().phase).toBe('available')
  })

  test('upgrades an in-flight quiet startup check when a manual check joins it', async () => {
    let finishCheck!: () => void
    const controller = createUpdaterController(
      createAdapter({
        checkForUpdate: async () => {
          await new Promise<void>((resolve) => {
            finishCheck = resolve
          })
          return null
        }
      }),
      () => {}
    )

    const quietCheck = controller.check({ quiet: true })
    const manualCheck = controller.check({ quiet: false })
    expect(controller.getState().phase).toBe('checking')
    finishCheck()
    expect(await quietCheck).toBeNull()
    expect(await manualCheck).toBeNull()
    expect(controller.getState().phase).toBe('up-to-date')
  })
})
