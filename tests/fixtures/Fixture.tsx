import { mount } from 'nsh'
import { Window } from 'nsh/desktop'

import icon from '../../assets/lore.png'
import { defaults } from '../../src/app/desk'
import { ReaderApp } from '../../src/app/ReaderApp'
import { repositories, branches, revisions, tags, initialChanges, inspectorFiles } from '../../src/demo/repositoryData'
import { DEFAULT_READER_PREFERENCES } from '../../src/features/native-reader/model'
import { createGateway, type NativeBinding } from '../../src/services/lore/nativeGateway'
import type { ReaderApi } from '../../src/services/lore/nativeReader'
import { changeFilePath } from '../../src/shared/portable'
import type {
  NativeDesktopOptions,
  NativeReaderWorkspace,
  NativeReaderChange,
  WorkspaceDirectoryEntry
} from '../../src/types'

// 与原客户端的截图使用同一份固定数据。测试入口不导入原生服务模块，所有写入和未知读取都拒绝。
const root = repositories[0].name
const repo = repositories[0]
const snapshot: NativeReaderWorkspace = {
  root,
  head: repo.revision,
  anchor: repo.revision,
  branch: repo.branch,
  remoteState: 'local',
  ahead: repo.ahead,
  behind: repo.behind,
  branches: branches.map((b) => ({
    id: b.id,
    name: b.name,
    latest: b.latest ?? null,
    current: !!b.current,
    archived: !!b.archived,
    remote: !!b.remote
  })),
  tags,
  entries: revisions.map((r) => ({
    revision: r.id,
    parentIds: r.parentIds,
    revisionNumber: r.revisionNumber,
    message: r.title,
    authorIdentity: r.author,
    committedAt: r.committedAt
  }))
}
const files: NativeReaderChange[] = inspectorFiles
  .map((f): NativeReaderChange => ({
    path: changeFilePath(f),
    sourcePath: f.previousPath ?? null,
    action: f.status === 'renamed' ? 'move' : f.status === 'added' ? 'add' : 'modify',
    size: 241,
    contentClassification: f.contentClassification
  }))
  .sort((a, b) => a.path.localeCompare(b.path))
const patch =
  '@@ -1,3 +1,3 @@\n-  "streamingBudget": 768,\n-  "lightingProfile": "GoldenHour"\n-  "enableDistanceFog": false\n+  "streamingBudget": 896,\n+  "lightingProfile": "GoldenHourReview"\n+  "enableDistanceFog": true'
// 为不同路径分别提供与动作相符的测试内容。新增文件没有可伪装成删除块的旧版本。
const layer = '{"name":"Meridian_Lighting",\n "world":"Meridian",\n "layers":["GoldenHour","DistanceFog"]}'
const layerPatch =
  '@@ -0,0 +1,3 @@\n' +
  layer
    .split('\n')
    .map((line) => '+' + line)
    .join('\n')
function filePatch(path: string) {
  if (path.endsWith('StreamingBudget.ini')) return patch
  if (path.endsWith('Meridian_Lighting.layer.json')) return layerPatch
  return ''
}
/** 每个测试窗口只创建自己的网关。数据样本可以替换只读响应，不能导入生产绑定或读写本机偏好。 */
export function mountSample(
  focusable: boolean,
  sample?: {
    desktop: Partial<NativeDesktopOptions>
    execute: NativeBinding['execute']
    device: NativeBinding['device']
  }
) {
  const reader: ReaderApi = {
    preferences: async () => ({
      ...DEFAULT_READER_PREFERENCES,
      lastRoot: sample?.desktop.openRoots?.[0] ?? root,
      theme: 'dark',
      language: 'zh-CN',
      desktop: { ...defaults, openRoots: repositories.map((r) => r.name), ...sample?.desktop }
    }),
    save: async () => null,
    open: async (path) => ({ ...snapshot, root: path }),
    history: async () => snapshot.entries,
    changes: async () => files,
    files: async () => files,
    diff: async (_, __, path) => ({ path, patch: filePatch(path), binary: path.endsWith('.uasset') })
  }
  const reject = async (): Promise<never> => {
    throw Error('Unexpected test operation')
  }
  const activeLocks = new Map<string, { path: string; owner: string; lockedAt: number }>()
  const gateway = createGateway({
    events: () => '[]',
    preview: reject,
    device: sample?.device ?? reject,
    modelFrame: reject,
    releaseModel: () => {},
    execute:
      sample?.execute ??
      (async (q) => {
        const { command, args } = JSON.parse(q).action
        if (command === 'lore_runtime_info')
          return JSON.stringify({ Ok: { libraryVersion: '0.16.1', sourceRevision: 'b878bc10' } })
        const result = (events: unknown[] = []) => JSON.stringify({ Ok: { status: 0, events } })
        if (command === 'lore_detect_external_tools') return JSON.stringify({ Ok: [] })
        if (command === 'lore_lock_file_query') {
          return result([...activeLocks.values()].map((entry) => ({ tagName: 'lockFileQuery', data: entry })))
        }
        if (command === 'lore_lock_file_acquire') {
          for (const path of (args.paths as string[]) ?? []) {
            activeLocks.set(path, { path, owner: 'arno', lockedAt: 1735560000000 })
          }
          return result()
        }
        if (command === 'lore_lock_file_release') {
          for (const path of (args.paths as string[]) ?? []) {
            activeLocks.delete(path)
          }
          return result()
        }
        if (
          [
            'lore_auth_list',
            'lore_layer_list',
            'lore_link_list',
            'lore_branch_protection_info',
            'lore_metadata_list',
            'lore_push',
            'lore_sync',
            'lore_file_unmergeable_set',
            'lore_ignore_paths',
            'lore_repository_config_update'
          ].includes(command)
        )
          return result()
        if (command === 'lore_repository_config_get')
          return result([{ tagName: 'repositoryConfigGet', data: { key: args.key, value: '' } }])
        if (command === 'lore_repository_view_get')
          return JSON.stringify({
            Ok: {
              path: '.lore/view',
              content: '',
              exists: false,
              valid: true,
              diagnostics: [],
              ruleCount: 0,
              inclusionCount: 0,
              exclusionCount: 0
            }
          })
        if (command === 'lore_repository_view_preview')
          return JSON.stringify({
            Ok: {
              revision: args.revision,
              valid: true,
              includedFiles: 4,
              materializeFiles: 0,
              dematerializeFiles: 0,
              materializeBytes: 0,
              impactFiles: []
            }
          })
        if (command === 'lore_revision_files') return JSON.stringify({ Ok: files })
        if (command === 'lore_branch_info')
          return result([{ tagName: 'branchInfo', data: { name: args.branch, latest: repo.revision } }])
        if (command === 'lore_branch_latest_list')
          return result([{ tagName: 'branchLatestListEntry', data: { branch: args.branch, revision: repo.revision } }])
        if (command === 'lore_repository_verify' && args.heal === false) return result()
        if (command === 'lore_file_dependency_list')
          return result([
            { tagName: 'fileDependencyListFile', data: { path: args.paths[0] } },
            { tagName: 'fileDependencyListFileEnd', data: {} }
          ])
        return reject()
      })
  })
  gateway.status = async (path) => ({
    root: path,
    head: repo.revision,
    branch: repo.branch,
    changes: initialChanges,
    conflict: null,
    stagedRevision: ''
  })
  gateway.patch = async (_, file) => ({
    action: file.status,
    path: changeFilePath(file),
    patch: filePatch(changeFilePath(file))
  })
  gateway.content = async (_, path) =>
    path.endsWith('.layer.json')
      ? layer
      : '  "streamingBudget": 896,\n  "lightingProfile": "GoldenHourReview"\n  "enableDistanceFog": true'
  gateway.contentPair = async (root, before, after) => ({
    oldText: before ? await gateway.content(root, before.path, before.revision) : '',
    newText: after ? await gateway.content(root, after.path, after.revision) : ''
  })
  gateway.directory = async (_, parent) => {
    const items = new Map<string, WorkspaceDirectoryEntry>()
    for (const file of initialChanges) {
      const path = changeFilePath(file)
      const prefix = parent ? parent + '/' : ''
      if (!path.startsWith(prefix)) continue
      const name = path.slice(prefix.length).split('/')[0]
      items.set(name, { name, path: prefix + name, kind: prefix + name === path ? 'file' : 'directory', size: 241 })
    }
    return [...items.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** 测试根节点复用相同的控件、数据与拒绝写入的服务。只有指针压力测试不接管系统焦点，
   * 这样桌面切窗不会在一组模拟点击之间插入额外的窗口外点击。键盘及 Esc 回归必须保留系统焦点。
   */
  mount(() => (
    <Window
      id="main"
      activate={focusable}
      focusable={focusable}
      titleBar={{ style: 'hidden', controls: 'app', height: 30 }}
    >
      {() => <ReaderApp api={reader} gateway={gateway} icon={icon} />}
    </Window>
  ))
}
