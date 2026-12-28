import { repositories, revisions } from '../../../src/demo/repositoryData'
import type { Command } from '../../../src/services/lore/nativeGateway'
import { mountSample } from './Fixture'

// 只连接测试窗口。保留本地离线状态，避免头像、凭据、偏好和目录选择器接触真实系统。
// 这里使用与适配器相同的事件边界，窗口必须经过正常的异步查询和投影才能显示结果。
const roots = [
  'E:/Production/Meridian/Environment/meridian-world',
  'E:/Tools/solstice-tools',
  'E:/Materials/atlas-materials'
]
const remote = 'lore://assets.production.studio.example:41337'
const authUrl = 'https://identity.production.studio.example:50051'
const identity = 'Alex Tan <alex.tan@studio.example>'
const head = repositories[0].revision
const rock = 'Content/Materials/Cliffs/M_Basalt.uasset'
const sky = 'Content/Lighting/Sky/T_GoldenHour.hdr'
const map = 'Content/Maps/Meridian.umap'
const longPath =
  'Content/Environments/Meridian/WorldPartition/Streaming/CoastalRegion/Cliffs/Materials/MI_Basalt_Wet_DistanceField_Variation_03.uasset'
const stores = ['Studio', 'Archive'].map((name, i) => ({
  remoteUrl: i ? 'lore://archive.studio.example:41337' : remote,
  path: `E:/Production/Shared/${name}/.lore/store`,
  containerPath: `E:/Production/Shared/${name}`,
  exists: true,
  fileCount: i ? 1258 : 86041,
  sizeBytes: i ? 52428800 : 13207024435
}))
const event = (tagName: string, data: Record<string, unknown>) => ({ tagName, data })
const ok = (value: unknown) => JSON.stringify({ Ok: value })
const events = (...items: ReturnType<typeof event>[]) => ok({ status: 0, events: items })
const metadata = (key: string, data: string | number | boolean) => event('metadata', { key, value: { data } })
const assets = ['Lighting', 'Materials', 'Characters'].map((name, i) => ({
  linkPath: `Content/Shared/${name}`,
  link: repositories[(i + 1) % 3].revision,
  sourcePath: `/Production/${name}`,
  branchName: i ? 'release/2.4' : 'main',
  tracking: i === 0,
  revision: revisions[i + 1].id
}))
const counts = { valid: true, ruleCount: 3, exclusionCount: 1, inclusionCount: 2, diagnostics: [] }

mountSample(true, {
  desktop: {
    openRoots: roots,
    identity,
    server: remote,
    watch: false,
    bindings: [{ repositoryPath: roots[0], userId: '2', authUrl }],
    mergeTool: 'C:/Program Files/Beyond Compare 5/BCompare.exe',
    diffTool: 'C:/Program Files/Microsoft VS Code/bin/code.cmd'
  },
  device: async (cmd) => {
    if (cmd === 'application_log_info')
      return ok({ directory: 'C:/Users/Studio/AppData/Roaming/Lore Native/Application Logs', size: 8345312 })
    throw Error('Unexpected device operation')
  },
  execute: async (request) => {
    const action = JSON.parse(request).action
    const command: Command = action.command
    const args = action.args
    switch (command) {
      case 'lore_runtime_info':
        return ok({ libraryVersion: '0.16.1', sourceRevision: 'b878bc10' })
      case 'lore_auth_list':
        return events(
          ...['', 'forest', 'maps', 'materials', 'cinematics', 'lighting', 'models', 'review', 'archive'].map(
            (name, i) =>
              event('authIdentity', {
                authUrl: i < 6 ? authUrl : `https://auth.${name}.example`,
                userId: i < 6 ? '2' : String(i + 1),
                resource: name ? `${remote}/${name}` : '',
                authorizedDomains: `${name || 'assets'}.studio.example`,
                expires: 1893456000000
              })
          )
        )
      case 'lore_auth_local_user_info':
        return events(
          ...args.userIds.map((id: string) =>
            event('authUserInfo', {
              id,
              name:
                id === '2'
                  ? 'Alex Tan'
                  : id === '7'
                    ? 'Morgan Duarte · Environment Art and Lighting'
                    : id === '8'
                      ? 'Lin Zhang'
                      : 'Taylor Reed'
            })
          )
        )
      case 'lore_detect_external_tools':
        return ok(
          args.tools
            .filter((tool: { executable: string }) => /code|BCompare/i.test(tool.executable))
            .map((tool: { id: string; executable: string }) => ({
              toolId: tool.id,
              resolvedExecutable: tool.executable
            }))
        )
      case 'lore_shared_store_info':
        return ok({
          useAutomatically: true,
          totalSizeBytes: stores.reduce((sum, row) => sum + row.sizeBytes, 0),
          stores
        })
      case 'lore_repository_list':
        return events(
          event('repositoryListEntry', { id: 'remote-meridian', name: 'meridian-world' }),
          event('repositoryListEntry', { id: 'remote-solstice', name: 'solstice-tools' }),
          event('repositoryListEntry', { id: 'remote-atlas', name: 'atlas-materials' })
        )
      case 'lore_shared_store_list':
        return ok({
          instancesRequested: args.includeInstances,
          stores: stores.map((s, i) => ({
            ...s,
            instancePaths: args.includeInstances ? roots.slice(i, i + 2) : [],
            instanceIds: args.includeInstances ? revisions.slice(i, i + 2).map((r) => r.id) : []
          }))
        })
      case 'lore_repository_config_get':
        return events(
          event('repositoryConfigGet', { key: args.key, value: args.key === 'identity' ? identity : remote })
        )
      case 'lore_repository_view_get':
        return ok({
          ...counts,
          path: roots[0] + '/.lore/view',
          exists: true,
          content: '**\n!Content/Maps/\n!Content/Lighting/'
        })
      case 'lore_repository_view_preview':
        return ok({
          ...counts,
          revision: args.revision,
          includedFiles: 421,
          totalFiles: 500,
          excludedFiles: 79,
          materializeFiles: 2,
          dematerializeFiles: 1,
          unchangedFiles: 497,
          materializeBytes: 98304,
          dematerializeBytes: 512,
          includedBytes: 10485760,
          impactFiles: [
            { action: 'materialize', path: sky, size: 65536 },
            { action: 'materialize', path: map, size: 32768 },
            { action: 'dematerialize', path: longPath, size: 512 }
          ]
        })
      case 'lore_layer_list':
        return events(
          ...assets.map((row) =>
            event('layerEntry', {
              targetPath: row.linkPath,
              sourceRepository: row.link,
              sourcePath: row.sourcePath,
              revision: row.revision,
              metadata: 'milestone'
            })
          )
        )
      case 'lore_link_list':
        return events(...assets.map((row) => event('linkEntry', row)))
      case 'lore_link_info':
        return events(
          event('linkInfo', { entry: assets.find((row) => row.linkPath === args.linkPath), remoteLatest: head })
        )
      case 'lore_lock_file_query':
        return events(
          ...[map, longPath, sky, rock].map((path, i) =>
            event('lockFileQuery', {
              path,
              owner: i % 2 ? 'morgan.duarte@environment.art.studio.example' : 'alex.tan@studio.example'
            })
          )
        )
      case 'lore_file_dependency_list':
        return events(
          ...args.paths.flatMap((path: string) => [
            event('fileDependencyListFile', { path }),
            ...(path === map ? [rock, sky] : path === rock ? [longPath] : []).map((target) =>
              event('fileDependencyListEntry', { path: target, tags: ['render', 'lighting'], depth: 1 })
            ),
            event('fileDependencyListFileEnd', {})
          ])
        )
      case 'lore_branch_info':
        return events(event('branchInfo', { name: args.branch, latest: head }))
      case 'lore_branch_protection_info':
        return events(metadata('protect', true))
      case 'lore_branch_latest_list':
        return events(
          ...revisions
            .slice(0, 6)
            .map((row) => event('branchLatestListEntry', { branch: args.branch, revision: row.id }))
        )
      case 'lore_branch_diff':
        return events(
          ...[map, rock, longPath].map((path) =>
            event('branchDiffChange', { change: { path, action: 'modify', automerged: false, fromPath: '' } })
          )
        )
      case 'lore_metadata_list':
        return events(
          metadata('milestone', 'Golden Hour'),
          metadata('release.candidate', 23),
          metadata('environment.production.render.streaming.distanceField.variation', longPath),
          metadata('approved', true),
          metadata('review.owner', 'alex.tan@studio.example')
        )
      case 'lore_revision_info':
        return events(
          event('revisionInfo', {
            revision: args.revision,
            revisionNumber: 1042,
            repository: head,
            parent: [revisions[1].id]
          }),
          metadata('milestone', 'Golden Hour'),
          ...[map, longPath].map((path) =>
            event('revisionInfoDelta', { path, size: 32768, action: 'modify', flagFile: true })
          )
        )
      case 'lore_revision_find':
        return events(event('revisionFind', { signature: head }))
      case 'lore_repository_instance_list':
        return events(
          ...roots.map((path, i) =>
            event('repositoryInstance', {
              instanceId: { data: Array.from({ length: 16 }, (_, n) => 16 * i + n) },
              path,
              branchName: repositories[i].branch,
              revision: repositories[i].revision,
              stale: i === 2 ? 1 : 0
            })
          )
        )
      case 'lore_repository_verify':
        if (args.heal === false)
          return events(
            event('repositoryVerifyStateBegin', {}),
            event('repositoryVerifyStateEnd', { healedStagedState: '0'.repeat(32) })
          )
    }
    // 不向未知命令返回空成功，以便测试捕获签名变化或误触发的写入。
    throw Error('Unexpected sample command: ' + command)
  }
})
