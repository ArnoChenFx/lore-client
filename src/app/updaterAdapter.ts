import { checkForUpdate, downloadUpdate, installAndRestart, installOnQuit, shellInfo } from 'nsh/updater'

import type { UpdaterAdapter } from '../features/native-reader/updater'

/** 连接 NSH 内置签名更新器的宿主适配层；开发或无头测试环境下 `shellInfo().version` 自动为空。 */
export function createNativeUpdaterAdapter(): UpdaterAdapter {
  return {
    shellInfo: () => shellInfo(),
    checkForUpdate: (options) => checkForUpdate(options),
    downloadUpdate: (onProgress, options) => downloadUpdate(onProgress, options),
    installAndRestart: () => installAndRestart(),
    installOnQuit: () => installOnQuit()
  }
}
