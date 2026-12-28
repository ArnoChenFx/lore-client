import { mount } from 'nsh'
import { Window } from 'nsh/desktop'

import { DEFAULT_READER_PREFERENCES } from '../../../src/features/native-reader/model'
import { createGateway } from '../../../src/services/lore/nativeGateway'
import type { ReaderApi } from '../../../src/services/lore/nativeReader'
import type { NativeReaderWorkspace, NativeReaderChange } from '../../../src/types'
import icon from '../../assets/lore.png'
import { defaults } from '../../src/app/desk'
import { ReaderApp } from '../../src/app/ReaderApp'

// 仅由 NSH 测试运行器打开。固定快照同时包含同名远端指针和两个文件，用来回归
// 窄窗口、切换侧栏和跨标签定位。未声明的读取与所有写入都会失败，不能访问真实用户仓库。
const file: NativeReaderChange = {
  path: 'art/sun.ini',
  size: 7,
  action: 'add',
  sourcePath: null,
  contentClassification: { kind: 'text', source: 'utf8' }
}
const root = 'fixture'
const revision = 'a'.repeat(64)
const snapshot: NativeReaderWorkspace = {
  root,
  head: revision,
  anchor: revision,
  branch: 'main',
  remoteState: 'local',
  branches: [false, true].map((remote) => ({
    id: (remote ? 'remote:' : 'local:') + 'main',
    name: 'main',
    latest: revision,
    remote,
    archived: false,
    current: !remote
  })),
  tags: [
    { name: 'demo/one', id: 'tag-id', branch: 'main', revision, message: 'test release', createdAt: 0, updatedAt: 0 }
  ],
  entries: [
    {
      revision,
      parentIds: [],
      revisionNumber: 1,
      authorIdentity: 'Test Author',
      message: 'First scene',
      committedAt: 0
    }
  ]
}
const reader: ReaderApi = {
  preferences: async () => ({
    ...DEFAULT_READER_PREFERENCES,
    lastRoot: root,
    language: 'en-US',
    desktop: { ...defaults, openRoots: [root] }
  }),
  save: async () => null,
  open: async () => snapshot,
  history: async () => snapshot.entries,
  changes: async () => [file, { ...file, path: 'art/sky.ini' }],
  files: async () => [file, { ...file, path: 'art/sky.ini' }],
  diff: async (_, __, path) => ({ path, patch: '@@ -0,0 +1 @@\n+light=1', binary: false })
}
const reject = async (): Promise<never> => {
  throw new Error('Unexpected native call')
}
const gateway = createGateway({
  events: () => '[]',
  preview: reject,
  device: reject,
  modelFrame: reject,
  releaseModel: () => {},
  execute: async (request) => {
    const action = JSON.parse(request).action
    if (action.command !== 'lore_repository_status') return reject()
    return JSON.stringify({
      Ok: { status: 0, events: [{ tagName: 'repositoryStatusRevision', data: { branchName: 'main', revision } }] }
    })
  }
})
mount(() => <Window id="main">{() => <ReaderApp api={reader} gateway={gateway} icon={icon} />}</Window>)
