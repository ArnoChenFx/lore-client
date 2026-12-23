import { afterAll, beforeEach, describe, expect, it, vi } from 'bun:test'

const getVersionMock = vi.fn<() => Promise<string>>()
const logWarningMock = vi.fn()

// Bun 1.5 会提升 vi.mock。先初始化两个共享替身，再注册并动态加载版本读取模块。
vi.doMock('@tauri-apps/api/app', () => ({
  getVersion: getVersionMock
}))
vi.doMock('../services/logging', () => ({
  logWarning: logWarningMock
}))

afterAll(() => {
  vi.doUnmock('../services/logging')
  vi.doUnmock('@tauri-apps/api/app')
})

const { loadApplicationVersion } = await import('./appVersion')

describe('application version loader', () => {
  beforeEach(() => {
    getVersionMock.mockReset()
    logWarningMock.mockReset()
  })

  it('returns the trimmed version reported by Tauri', async () => {
    getVersionMock.mockResolvedValue(' 0.1.2 ')

    await expect(loadApplicationVersion()).resolves.toBe('0.1.2')
  })

  it('returns null when the native app API is unavailable', async () => {
    const error = new Error('native API unavailable')
    getVersionMock.mockRejectedValue(error)

    await expect(loadApplicationVersion()).resolves.toBeNull()
    expect(logWarningMock).toHaveBeenCalledWith('application-version', error)
  })
})
