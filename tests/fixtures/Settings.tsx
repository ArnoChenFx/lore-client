import { mount } from 'nsh'
import { Window } from 'nsh/desktop'

import icon from '../../assets/lore.png'
import { defaults } from '../../src/app/desk'
import { ReaderApp } from '../../src/app/ReaderApp'
import { DEFAULT_READER_PREFERENCES } from '../../src/features/native-reader/model'
import type { UpdaterAdapter } from '../../src/features/native-reader/updater'
import { createGateway } from '../../src/services/lore/nativeGateway'
import type { ReaderApi } from '../../src/services/lore/nativeReader'

// 独立的设置界面夹具。模拟一个身份根、多条资源授权和同号的另一认证服务，不读取用户设备或发起网络操作。
const reject = async (): Promise<never> => {
  throw Error('Unexpected settings call')
}
const reader: ReaderApi = {
  preferences: async () => ({
    ...DEFAULT_READER_PREFERENCES,
    language: 'zh-CN',
    theme: 'dark',
    desktop: { ...defaults, autoCheckUpdates: false, openRoots: ['C:/Projects/Forest', 'C:/Projects/Studio'] }
  }),
  save: async () => null,
  open: reject,
  changes: reject,
  history: reject,
  files: reject,
  diff: reject
}
const first = 'https://auth.studio.example',
  second = 'https://auth.world.example'
let useSharedStoreAutomatically = false
function identity(authUrl: string, resource: string, authorizedDomains: string) {
  return {
    tagName: 'authIdentity',
    data: { authUrl, userId: '2', resource, authorizedDomains, expires: 1893456000000 }
  }
}
const gateway = createGateway({
  device: async (name) =>
    name === 'application_log_info'
      ? JSON.stringify({ Ok: { directory: 'C:/Local/Lore Client/logs', size: 4096 } })
      : reject(),
  preview: reject,
  modelFrame: reject,
  releaseModel: () => {},
  events: () => '[]',
  execute: async (request) => {
    const { command, args } = JSON.parse(request).action
    const ok = (value: unknown) => JSON.stringify({ Ok: value })
    switch (command) {
      case 'lore_runtime_info':
        return ok({ libraryVersion: '0.16.1', sourceRevision: 'b878bc10' })
      case 'lore_auth_list':
        return ok({
          status: 0,
          events: [
            identity(first, '', 'studio.example'),
            identity(first, 'lore://studio/forest', 'studio.example'),
            identity(first, 'lore://studio/map', 'maps.example'),
            identity(first, 'lore://studio/map', 'maps.example'),
            identity(second, 'lore://world/sky', 'world.example')
          ]
        })
      case 'lore_auth_local_user_info':
        return ok({
          status: 0,
          events: [{ tagName: 'authUserInfo', data: { id: '2', name: args.authUrl === first ? 'Alex' : 'Morgan' } }]
        })
      case 'lore_detect_external_tools':
        return ok(
          args.tools
            .filter((tool: { executable: string }) => tool.executable === 'code')
            .map((tool: { id: string }) => ({ toolId: tool.id, resolvedExecutable: 'C:/Editor/code.exe' }))
        )
      case 'lore_shared_store_info':
        return ok({
          useAutomatically: useSharedStoreAutomatically,
          totalSizeBytes: 10485760,
          stores: [
            {
              remoteUrl: 'lore://studio.example:41337',
              path: 'C:/Studio/Shared',
              containerPath: 'C:/Studio',
              exists: true,
              fileCount: 12,
              sizeBytes: 10485760
            }
          ]
        })
      case 'lore_shared_store_set_use_automatically':
        useSharedStoreAutomatically = Boolean(args.enabled)
        return ok({ status: 0, events: [] })
      case 'lore_shared_store_list':
        return ok({ stores: [], instancesRequested: args.includeInstances })
      default:
        return reject()
    }
  }
})
const updater: UpdaterAdapter = {
  shellInfo: () => ({ version: '0.3.0', build: 1, nshVersion: '0.0.0-test', packages: false }),
  checkForUpdate: async () => ({
    version: '0.3.1',
    url: 'https://github.com/ArnoChenFx/lore-client/releases/tag/v0.3.1',
    canInstall: true,
    shell: false,
    notes:
      '## Highlights\n\n- **Resilient Repository Opening**: Bounded remote metadata reads.\n- **Cleaner Welcome Screen**: Removed legacy debug inputs.\n\n## Changes\n\n- fix(lore-core): bound remote metadata reads'
  }),
  downloadUpdate: async () => {},
  installAndRestart: async () => {},
  installOnQuit: async () => {}
}
mount(() => (
  <Window id="main" activate={false} titleBar={{ style: 'hidden', controls: 'app', height: 30 }}>
    {() => <ReaderApp api={reader} gateway={gateway} icon={icon} updater={updater} />}
  </Window>
))
