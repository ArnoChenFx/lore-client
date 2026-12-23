import { afterAll, beforeEach, describe, expect, it, vi } from 'bun:test'

import i18n from '../i18n'
import type {
  LinkPinConflict,
  LoreOperationResult,
  LoreRevisionHistoryEntry,
  LoreRevisionHistoryResult,
  OperationContext,
  Repository
} from '../types'

/*
 * Bun 1.5 会把 vi.mock 提升到顶层变量初始化之前。这里先读取真实 Tauri 导出，
 * 再按执行顺序用 vi.doMock 替换 IPC，最后动态导入依赖这些导出的服务。
 */
interface MockIpcArgs extends Record<string, unknown> {
  operationContext: OperationContext
}

const invokeMock = vi.fn()
const tauriCore = await import('@tauri-apps/api/core')
let repositoryStatusEvents: Array<{ tagName: string; data: Record<string, unknown> }> = []
let branchListEvents: Array<{ tagName: string; data: Record<string, unknown> }> = []
// mock 的冲突会话响应只覆盖断言需要的字段，保留"任意响应"的 mock 语义。
interface MockConflictSessionResponse {
  linkConflicts?: LinkPinConflict[]
  kind: string
  currentRevision: string
  stagedRevision: string
  incomingRevision: string
}
let conflictSessionResponse: MockConflictSessionResponse | null = null

vi.doMock('@tauri-apps/api/core', () => ({
  // 保留 Resource 等未替换导出；裸 bun test 共享模块注册表时其他插件仍可正确加载。
  ...tauriCore,
  // lore.ts 同时导出二进制流式预览；即使本文件不触发该路径，Bun 也要求 mock
  // 提供模块导入时引用的全部具名导出。
  Channel: class {
    constructor(_listener?: (message: unknown) => void) {}
  },
  invoke: invokeMock,
  isTauri: () => true,
  // lore.ts 同时导出通知订阅能力；独立运行本文件时 Event API 需要看到该命名导出。
  transformCallback: vi.fn()
}))

vi.doMock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: vi.fn()
}))

afterAll(() => {
  vi.doUnmock('@tauri-apps/plugin-dialog')
  vi.doUnmock('@tauri-apps/api/core')
})

const {
  cloneRepository,
  createBranchFromSource,
  runScopeRequest,
  hydrateRemoteRepositoryDetails,
  initializeRepository,
  isAuthenticationRequiredError,
  LoreOperationError,
  loadFileHistory,
  loadRepositorySnapshot,
  RepositoryAuthorNameResolver,
  loadRemoteRepositoryInfo,
  loadRevisionChanges,
  loadRevisionDiff,
  loadRevisionHistory,
  loadRevisionText,
  loadWorkspaceText,
  listAuthIdentities,
  listRemoteRepositories,
  listRepositoryInstances,
  loadSharedStoreRegistry,
  publishRepository,
  runConflictAction,
  stageMove,
  switchBranch,
  writeConflictResolution
} = await import('./lore')
const { parseRepository } = await import('./lore/repositories')

function historyEntry(
  revision: string,
  fields: Partial<Omit<LoreRevisionHistoryEntry, 'revision'>> = {}
): LoreRevisionHistoryEntry {
  return { revision, revisionNumber: 1, parentIds: [], message: '', authorIdentity: '', committedAt: null, ...fields }
}

function historyResult(
  context: OperationContext,
  entries: LoreRevisionHistoryEntry[],
  fields: Partial<Omit<LoreRevisionHistoryResult, 'entries'>> = {}
): LoreRevisionHistoryResult {
  return {
    ...context,
    operation: 'revision.history',
    status: 0,
    durationMs: 1,
    events: [],
    entries,
    ...fields
  }
}

function ipcArgs(args: Record<string, unknown>) {
  return {
    ...args,
    operationContext: {
      requestId: expect.any(String),
      workspaceKey: typeof args.repositoryPath === 'string' ? args.repositoryPath : null
    }
  }
}

async function hydrateAuthors(repository: Repository, identities: readonly string[]): Promise<Map<string, string>> {
  const resolver = new RepositoryAuthorNameResolver(repository, 'snapshot-test-auth-scope')
  let resolved = new Map<string, string>()
  try {
    await resolver.hydrate(identities, (names) => {
      resolved = new Map(names)
    })
    return resolved
  } finally {
    resolver.dispose()
  }
}

describe('repository snapshot branch loading', () => {
  beforeEach(async () => {
    // 结构化错误映射断言依赖当前界面语言，显式隔离其他测试文件对全局 i18n 的切换。
    await i18n.changeLanguage('en-US')
    invokeMock.mockReset()
    repositoryStatusEvents = [
      {
        tagName: 'repositoryStatusRevision',
        data: {
          repository: 'repository-id',
          branchName: 'main',
          revision: 'old-revision'
        }
      }
    ]
    branchListEvents = [
      {
        tagName: 'branchListEntry',
        data: {
          id: 'main-id',
          name: 'main',
          latest: 'main-tip',
          location: 'local',
          isCurrent: true
        }
      }
    ]
    conflictSessionResponse = null
    invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_repository_status') {
        return {
          ...args.operationContext,
          operation: 'repository.status',
          status: 0,
          durationMs: 1,
          events: repositoryStatusEvents
        }
      }
      if (command === 'lore_revision_history') {
        return historyResult(args.operationContext, [
          historyEntry('main-tip', { revisionNumber: 2, parentIds: ['old-revision'] }),
          historyEntry('old-revision')
        ])
      }
      if (command === 'lore_conflict_session') {
        return conflictSessionResponse
      }
      if (command === 'lore_conflict_action') {
        return {
          ...args.operationContext,
          operation: 'branch.merge-resolve-mine',
          status: 0,
          durationMs: 1,
          events: []
        }
      }
      if (command === 'lore_branch_list') {
        return {
          ...args.operationContext,
          operation: 'branch.list',
          status: 0,
          durationMs: 1,
          events: branchListEvents
        }
      }
      if (command === 'lore_branch_switch') {
        return {
          ...args.operationContext,
          operation: 'branch.switch',
          status: 0,
          durationMs: 1,
          events: []
        }
      }
      if (command === 'lore_tag_list') {
        return []
      }
      if (command === 'lore_file_history') {
        return {
          ...args.operationContext,
          operation: 'file.history',
          status: 0,
          durationMs: 1,
          events: []
        }
      }
      if (command === 'lore_revision_changes') {
        return [
          {
            path: 'Scenes/Main.tscn',
            action: 'add',
            size: 128,
            contentClassification: { kind: 'unknown', source: 'deferred' }
          },
          {
            path: 'assets/hero.glb',
            sourcePath: 'assets/legacy-hero.glb',
            action: 'move',
            size: 2048,
            contentClassification: { kind: 'unknown', source: 'deferred' }
          }
        ]
      }
      if (command === 'lore_revision_diff') {
        return {
          ...args.operationContext,
          operation: 'file.diff.revision',
          status: 0,
          durationMs: 1,
          events: [
            {
              tagName: 'fileDiff',
              data: {
                path: 'Scenes/Main.tscn',
                action: 'add',
                patch: '+[node name="Main"]'
              }
            }
          ]
        }
      }
      if (command === 'lore_repository_info_remote') {
        return {
          ...args.operationContext,
          operation: 'repository.info',
          status: 0,
          durationMs: 1,
          events: [
            {
              tagName: 'repositoryData',
              data: {
                id: 'remote-id',
                name: 'world',
                remoteUrl: 'lore://127.0.0.1:41337',
                description: 'Open world assets',
                defaultBranchName: 'main',
                defaultBranch: 'branch-id',
                creator: 'Artist <artist@example.com>',
                created: 1_743_724_799,
                permissions: 'read',
                targetRevision: 'latest-revision'
              }
            }
          ]
        }
      }
      if (command === 'lore_repository_clone') {
        return {
          destinationPath: 'E:\\Worlds\\world',
          result: {
            ...args.operationContext,
            operation: 'repository.clone',
            status: 0,
            durationMs: 1,
            events: []
          }
        }
      }
      if (command === 'lore_repository_config_get') {
        return {
          ...args.operationContext,
          operation: 'repository.config-get',
          status: 0,
          durationMs: 1,
          events: [
            {
              tagName: 'repositoryConfigGet',
              data: { key: args.key, value: '' }
            }
          ]
        }
      }
      throw new Error(`The test does not handle command: ${command}`)
    })
  })

  it('enriches stored authentication identities with Auth-issued display names', async () => {
    invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_auth_list') {
        return {
          ...args.operationContext,
          operation: 'auth.list',
          status: 0,
          durationMs: 1,
          events: [
            {
              tagName: 'authIdentity',
              data: {
                authUrl: 'https://auth.example.com',
                resource: '',
                userId: '2',
                authorizedDomains: 'example.com',
                expires: 1_800_000_000_000
              }
            },
            {
              tagName: 'authIdentity',
              data: {
                authUrl: 'https://auth.example.com',
                resource: 'lore://example.com/repository',
                userId: '2',
                authorizedDomains: 'example.com',
                expires: 1_800_000_000_000
              }
            }
          ]
        }
      }
      if (command === 'lore_auth_local_user_info') {
        expect(args).toEqual(
          ipcArgs({
            authUrl: 'https://auth.example.com',
            userIds: ['2']
          })
        )
        return {
          ...args.operationContext,
          operation: 'auth.local-user-info',
          status: 0,
          durationMs: 1,
          events: [
            {
              tagName: 'authUserInfo',
              data: { id: '2', name: 'Arno' }
            }
          ]
        }
      }
      throw new Error(`The test does not handle command: ${command}`)
    })

    await expect(listAuthIdentities()).resolves.toEqual([
      {
        authUrl: 'https://auth.example.com',
        resource: '',
        userId: '2',
        authorizedDomains: ['example.com'],
        expiresAt: 1_800_000_000_000,
        displayName: 'Arno'
      },
      {
        authUrl: 'https://auth.example.com',
        resource: 'lore://example.com/repository',
        userId: '2',
        authorizedDomains: ['example.com'],
        expiresAt: 1_800_000_000_000,
        displayName: 'Arno'
      }
    ])
  })

  it('returns branch creator facts before optional Auth enrichment', async () => {
    repositoryStatusEvents = [
      {
        tagName: 'repositoryStatusRevision',
        data: {
          repository: 'repository-id',
          branchName: 'main',
          revision: 'old-revision',
          remoteAvailable: true,
          remoteAuthorized: true
        }
      }
    ]
    branchListEvents = [
      {
        tagName: 'branchListEntry',
        data: {
          id: 'main-id',
          name: 'main',
          latest: 'main-tip',
          location: 'local',
          isCurrent: true,
          creator: 'user-42'
        }
      }
    ]
    const fallbackInvoke = invokeMock.getMockImplementation()
    invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_auth_user_info') {
        expect(args).toEqual(ipcArgs({ repositoryPath: 'E:\\Worlds\\RealLore', userIds: ['user-42'] }))
        return {
          ...args.operationContext,
          operation: 'auth.user-info',
          status: 0,
          durationMs: 1,
          events: [{ tagName: 'authUserInfo', data: { id: 'user-42', name: 'Arno Chen' } }]
        }
      }
      if (command === 'lore_revision_author_cache_get') return []
      if (command === 'lore_revision_author_cache_store') return null
      if (!fallbackInvoke) throw new Error(`The test does not handle command: ${command}`)
      return fallbackInvoke(command, args)
    })

    const snapshot = await loadRepositorySnapshot('E:\\Worlds\\RealLore')

    expect(snapshot.branches[0]).toMatchObject({ name: 'main', author: 'user-42', creatorIdentity: 'user-42' })
    expect(invokeMock).not.toHaveBeenCalledWith('lore_auth_user_info', expect.anything())
    expect(await hydrateAuthors(snapshot.repository, ['user-42'])).toEqual(new Map([['user-42', 'Arno Chen']]))
  })

  it.each(['snapshot', 'history'] as const)(
    'loads core %s while author cache and Auth responses are deferred',
    async (kind) => {
      branchListEvents[0].data.creator = 'user-42'
      const fallbackInvoke = invokeMock.getMockImplementation()
      const blocked = new Promise<never>(() => undefined)
      invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
        if (command.includes('author_cache') || command.startsWith('lore_auth_')) return blocked
        if (command === 'lore_revision_history') {
          return historyResult(args.operationContext, [historyEntry('tip', { authorIdentity: 'user-42' })])
        }
        if (!fallbackInvoke) throw new Error(`The test does not handle command: ${command}`)
        return fallbackInvoke(command, args)
      })
      const repository = parseRepository('E:\\Worlds\\RealLore', repositoryStatusEvents)
      const pending =
        kind === 'snapshot'
          ? loadRepositorySnapshot(repository.path).then((snapshot) => snapshot.revisions)
          : loadRevisionHistory(repository, [], { onlyBranch: false, limit: 100 })
      const result = await Promise.race([
        pending,
        new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 100))
      ])

      expect(result).toEqual([expect.objectContaining({ id: 'tip', author: 'user-42', authorIdentity: 'user-42' })])
      expect(invokeMock.mock.calls.some(([command]) => String(command).includes('author_cache'))).toBe(false)
      expect(invokeMock).not.toHaveBeenCalledWith('lore_auth_user_info', expect.anything())
    }
  )

  it('uses cached Auth user names for branch creators while the repository is offline', async () => {
    branchListEvents = [
      {
        tagName: 'branchListEntry',
        data: {
          id: 'main-id',
          name: 'main',
          latest: 'main-tip',
          location: 'local',
          isCurrent: true,
          creator: 'user-42'
        }
      }
    ]
    const fallbackInvoke = invokeMock.getMockImplementation()
    invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_revision_author_cache_get') {
        expect(args).toEqual(
          ipcArgs({
            repositoryId: expect.stringMatching(/^author-scope-v1:[a-f0-9]{64}$/),
            userIds: ['user-42']
          })
        )
        return [{ userId: 'user-42', displayName: 'Cached Arno' }]
      }
      if (command === 'lore_auth_repository_local_user_info') {
        throw new Error('No bound local Auth profile')
      }
      if (!fallbackInvoke) throw new Error(`The test does not handle command: ${command}`)
      return fallbackInvoke(command, args)
    })

    const snapshot = await loadRepositorySnapshot('E:\\Worlds\\RealLore')

    expect(snapshot.branches[0]).toMatchObject({ name: 'main', author: 'user-42', creatorIdentity: 'user-42' })
    expect(await hydrateAuthors(snapshot.repository, ['user-42'])).toEqual(new Map([['user-42', 'Cached Arno']]))
    expect(invokeMock).not.toHaveBeenCalledWith('lore_auth_user_info', expect.anything())
  })

  it('keeps account identities when display-name resolution fails', async () => {
    invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_auth_list') {
        return {
          ...args.operationContext,
          operation: 'auth.list',
          status: 0,
          durationMs: 1,
          events: [
            {
              tagName: 'authIdentity',
              data: {
                authUrl: 'https://auth.example.com',
                resource: '',
                userId: '2',
                authorizedDomains: '',
                expires: 0
              }
            }
          ]
        }
      }
      if (command === 'lore_auth_local_user_info') {
        throw new Error('Local credential is unavailable')
      }
      throw new Error(`The test does not handle command: ${command}`)
    })

    await expect(listAuthIdentities()).resolves.toEqual([
      {
        authUrl: 'https://auth.example.com',
        resource: '',
        userId: '2',
        authorizedDomains: [],
        expiresAt: undefined,
        displayName: undefined
      }
    ])
  })

  it('uses server scope IDs for lifecycle changes and forwards an explicit creation scope', async () => {
    const request = { action: 'archive', id: 'scope-id' } as const
    invokeMock.mockResolvedValueOnce({
      operation: 'scope.archive',
      status: 0,
      events: [{ tagName: 'scopeArchive', data: { id: 'scope-id', name: '', archived: true } }]
    })
    expect(await runScopeRequest('/repo', request)).toEqual({ id: 'scope-id', name: '', archived: true })
    expect(invokeMock).toHaveBeenCalledWith('lore_scope', ipcArgs({ repositoryPath: '/repo', request }))
    invokeMock.mockResolvedValueOnce({ operation: 'branch.create-from', status: 0, events: [] })
    await createBranchFromSource('/repo', 'lighting', 'main', 'rev-a', 'work', 'rev-b', ' art ')
    expect(invokeMock).toHaveBeenCalledWith(
      'lore_branch_create_from',
      ipcArgs({
        repositoryPath: '/repo',
        branch: 'lighting',
        sourceBranch: 'main',
        sourceRevision: 'rev-a',
        previousBranch: 'work',
        previousRevision: 'rev-b',
        scope: 'art'
      })
    )
  })

  it('requests complete status and archived local branches without a scan mode', async () => {
    await loadRepositorySnapshot('E:\\Worlds\\RealLore')

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_repository_status',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore'
      })
    )
    expect(invokeMock).toHaveBeenCalledWith(
      'lore_branch_list',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        includeArchived: true,
        includeRemote: false
      })
    )
  })

  it('anchors history at the current branch tip while keeping HEAD on the older workspace revision', async () => {
    const snapshot = await loadRepositorySnapshot('E:\\Worlds\\RealLore')

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_revision_history',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        limit: 100,
        revision: 'main-tip',
        branch: null,
        date: null,
        onlyBranch: false
      })
    )
    expect(snapshot.repository.revision).toBe('old-revision')
    expect(snapshot.revisions[0]?.branchPointers).toEqual([{ id: 'local:main-id', name: 'main', kind: 'local' }])
    expect(snapshot.revisions[1]?.branchPointers).toEqual([{ id: 'head', name: 'HEAD', kind: 'head' }])
  })

  it('uses the status branch name when an offline Branch list omits the current marker', async () => {
    branchListEvents[0]!.data.isCurrent = false

    await loadRepositorySnapshot('E:\\Worlds\\RealLore')

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_revision_history',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        limit: 100,
        revision: 'main-tip',
        branch: null,
        date: null,
        onlyBranch: false
      })
    )
  })

  it('opens a newly initialized repository without querying the zero Revision', async () => {
    const zeroRevision = '0'.repeat(64)
    repositoryStatusEvents[0]!.data.revision = zeroRevision
    branchListEvents[0]!.data.latest = zeroRevision
    invokeMock.mockImplementationOnce(async (_command: string, args: MockIpcArgs) => ({
      ...args.operationContext,
      operation: 'repository.status',
      status: 0,
      durationMs: 1,
      events: repositoryStatusEvents
    }))
    invokeMock.mockImplementationOnce(async (_command: string, args: MockIpcArgs) => ({
      ...args.operationContext,
      operation: 'branch.list',
      status: 0,
      durationMs: 1,
      events: branchListEvents
    }))
    invokeMock.mockImplementationOnce(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_revision_history' && args.revision === zeroRevision) {
        throw new Error(`revision not found: ${zeroRevision}`)
      }
      return historyResult(args.operationContext, [])
    })

    await expect(loadRepositorySnapshot('E:\\Worlds\\NewLore')).resolves.toMatchObject({
      repository: {
        revision: ''
      },
      revisions: []
    })
    expect(invokeMock).toHaveBeenCalledWith(
      'lore_revision_history',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\NewLore',
        limit: 100,
        revision: null,
        branch: null,
        date: null,
        onlyBranch: false
      })
    )
  })

  it('passes the exact branch tip when checking out the current branch again', async () => {
    await switchBranch('E:\\Worlds\\RealLore', 'main', 'main-tip')

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_branch_switch',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        branch: 'main',
        revision: 'main-tip'
      })
    )
  })

  it('queries file history from an exact revision without also passing a branch', async () => {
    await loadFileHistory('E:\\Worlds\\RealLore', 'Content/Committed.txt', {
      branch: 'main',
      revision: 'abcdef1234567890'
    })

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_file_history',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        path: 'Content/Committed.txt',
        branch: null,
        revision: 'abcdef1234567890',
        length: 100
      })
    )
  })

  it('requests only tree metadata for a revision change list and maps stable file DTOs', async () => {
    const changes = await loadRevisionChanges(
      'E:\\Worlds\\RealLore',
      null,
      'cff2660aab177e854f14902a03f1f95b7ca21c85d756b430cd38f4ceab6a6b46'
    )

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_revision_changes',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        sourceRevision: null,
        targetRevision: 'cff2660aab177e854f14902a03f1f95b7ca21c85d756b430cd38f4ceab6a6b46'
      })
    )
    expect(changes).toEqual([
      expect.objectContaining({
        id: 'Scenes/Main.tscn',
        path: 'Scenes',
        name: 'Main.tscn',
        status: 'added',
        contentClassification: { kind: 'unknown', source: 'deferred' }
      }),
      expect.objectContaining({
        id: 'assets/hero.glb',
        path: 'assets',
        name: 'hero.glb',
        status: 'renamed',
        contentClassification: { kind: 'unknown', source: 'deferred' },
        previousPath: 'assets/legacy-hero.glb'
      })
    ])
  })

  it('passes only the current primary path to the complete revision diff command', async () => {
    const diffs = await loadRevisionDiff(
      'E:\\Worlds\\RealLore',
      null,
      'cff2660aab177e854f14902a03f1f95b7ca21c85d756b430cd38f4ceab6a6b46',
      ['Scenes/Main.tscn']
    )

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_revision_diff',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        sourceRevision: null,
        targetRevision: 'cff2660aab177e854f14902a03f1f95b7ca21c85d756b430cd38f4ceab6a6b46',
        paths: ['Scenes/Main.tscn'],
        contextLines: 3,
        ignoreWhitespaceEol: false,
        ignoreWhitespaceInline: false
      })
    )
    expect(diffs).toEqual([
      {
        path: 'Scenes/Main.tscn',
        action: 'add',
        patch: '+[node name="Main"]',
        contentClassification: { kind: 'text', source: 'loreDiff' }
      }
    ])
  })

  it('passes persisted whitespace and context options to Lore Diff', async () => {
    await loadRevisionDiff('E:\\Worlds\\RealLore', null, 'target', ['Scenes/Main.tscn'], {
      contextLines: 12,
      ignoreWhitespaceEol: true,
      ignoreWhitespaceInline: true
    })

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_revision_diff',
      expect.objectContaining({
        contextLines: 12,
        ignoreWhitespaceEol: true,
        ignoreWhitespaceInline: true
      })
    )
  })

  for (const readKind of ['snapshot', 'history'] as const) {
    for (const source of ['primary history', 'merge parent side-2']) {
      it(`preserves ${source} authentication diagnostics when loading ${readKind}`, async () => {
        const repository = parseRepository('E:\\Worlds\\RealLore', repositoryStatusEvents)
        const detail = `Unable to read ${source}`
        const events = [
          { tagName: 'error', data: { errorInner: detail } },
          {
            tagName: 'complete',
            data: { error: { message: 'The request does not have valid authentication credentials' } }
          }
        ]
        const fallbackInvoke = invokeMock.getMockImplementation()
        invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
          if (command === 'lore_revision_history') {
            // 连接建立阶段缺少可用凭据时，Lore 以 NotConnected(29) 终止并附带认证文案；17 自 0.10.0 起是
            // NotAuthorized，会得到本地化的权限提示，不再是这里要保留的原始诊断。
            return historyResult(args.operationContext, [], { status: 29, events })
          }
          if (!fallbackInvoke) throw new Error(`The test does not handle command: ${command}`)
          return fallbackInvoke(command, args)
        })

        const request =
          readKind === 'snapshot'
            ? loadRepositorySnapshot(repository.path)
            : loadRevisionHistory(repository, [], { onlyBranch: false, limit: 100 })
        const error: unknown = await request.then(
          () => {
            throw new Error('A failed history query must not resolve with a successful result')
          },
          (cause: unknown) => cause
        )

        expect(error).toBeInstanceOf(LoreOperationError)
        expect(error).toMatchObject({ status: 29, operation: 'revision.history', events, message: detail })
        expect(isAuthenticationRequiredError(error)).toBe(true)
      })
    }
  }

  it('rejects a failed history result with completion details instead of projecting partial entries', async () => {
    const repository = parseRepository('E:\\Worlds\\RealLore', repositoryStatusEvents)
    const events = [
      { tagName: 'complete', data: { error: { message: 'The secondary revision is unavailable in the Store' } } }
    ]
    invokeMock.mockImplementation(async (_command: string, args: MockIpcArgs) =>
      historyResult(args.operationContext, [historyEntry('partial-history-must-not-be-displayed')], {
        status: -1,
        events
      })
    )
    const error: unknown = await loadRevisionHistory(repository, [], { onlyBranch: false, limit: 100 }).then(
      () => {
        throw new Error('Partial history must not replace the last complete history')
      },
      (cause: unknown) => cause
    )

    expect(error).toBeInstanceOf(LoreOperationError)
    expect(error).toMatchObject({
      status: -1,
      operation: 'revision.history',
      events,
      message: 'The secondary revision is unavailable in the Store'
    })
    expect(isAuthenticationRequiredError(error)).toBe(false)
  })

  it.each([false, true])(
    'consumes only typed history entries even with misleading raw events: populated=%p',
    async (populated) => {
      const repository = parseRepository('E:\\Worlds\\RealLore', repositoryStatusEvents)
      const entries = populated
        ? [historyEntry('typed-revision', { message: 'Typed message', authorIdentity: 'Typed Author' })]
        : []
      invokeMock.mockImplementation(async (_command: string, args: MockIpcArgs) =>
        historyResult(args.operationContext, entries, {
          events: [
            { tagName: 'revisionHistoryEntry', data: { revision: 'obsolete-raw-revision', revisionNumber: 99 } },
            { tagName: 'metadata', data: { key: 'message', value: { tagName: 'string', data: 'Wrong raw message' } } }
          ]
        })
      )

      const revisions = await loadRevisionHistory(repository, [], { onlyBranch: false, limit: 100 })

      expect(revisions.map((revision) => revision.id)).toEqual(populated ? ['typed-revision'] : [])
      if (populated) expect(revisions[0]).toMatchObject({ title: 'Typed message', author: 'Typed Author' })
    }
  )

  it('passes the stable Revision, Branch, date, only-branch, and limit history filters to Lore', async () => {
    const snapshot = await loadRepositorySnapshot('E:\\Worlds\\RealLore')
    invokeMock.mockClear()

    await loadRevisionHistory(snapshot.repository, snapshot.branches, {
      revision: 'history-start',
      branch: 'main',
      // Lore 的 `date` 与 Revision 时间戳同为 Unix 纪元毫秒。
      beforeDate: 1_743_724_799_999,
      onlyBranch: true,
      limit: 250
    })

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_revision_history',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        limit: 250,
        revision: 'history-start',
        branch: 'main',
        date: 1_743_724_799_999,
        onlyBranch: true
      })
    )
  })

  it('resolves revision user IDs in one repository-scoped Auth request and preserves unresolved identities', async () => {
    const repository = parseRepository('E:\\Worlds\\RealLore', [
      {
        tagName: 'repositoryStatusRevision',
        data: {
          repository: 'repository-id',
          branchName: 'main',
          revision: 'tip',
          remoteAvailable: true,
          remoteAuthorized: true
        }
      }
    ])
    invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_revision_history') {
        return historyResult(args.operationContext, [
          historyEntry('tip', { revisionNumber: 2, parentIds: ['base'], authorIdentity: 'user-42' }),
          historyEntry('base', { authorIdentity: 'Artist Team' })
        ])
      }
      if (command === 'lore_auth_user_info') {
        expect(args).toEqual(
          ipcArgs({
            repositoryPath: 'E:\\Worlds\\RealLore',
            userIds: ['user-42', 'Artist Team']
          })
        )
        return {
          ...args.operationContext,
          operation: 'auth.user-info',
          status: 0,
          durationMs: 1,
          events: [
            {
              tagName: 'authUserInfo',
              data: { id: 'user-42', name: 'Arno Chen <arno@example.com>' }
            }
          ]
        }
      }
      if (command === 'lore_revision_author_cache_get') {
        expect(args).toEqual(
          ipcArgs({
            repositoryId: expect.stringMatching(/^author-scope-v1:[a-f0-9]{64}$/),
            userIds: ['user-42', 'Artist Team']
          })
        )
        return []
      }
      if (command === 'lore_revision_author_cache_store') {
        expect(args).toEqual(
          ipcArgs({
            repositoryId: expect.stringMatching(/^author-scope-v1:[a-f0-9]{64}$/),
            authors: [{ userId: 'user-42', displayName: 'Arno Chen <arno@example.com>' }]
          })
        )
        return null
      }
      throw new Error(`The test does not handle command: ${command}`)
    })

    const revisions = await loadRevisionHistory(repository, [], { onlyBranch: false, limit: 100 })

    expect(revisions[0]).toMatchObject({ author: 'user-42', authorIdentity: 'user-42', authorEmail: undefined })
    expect(revisions[1]).toMatchObject({ author: 'Artist Team', authorEmail: undefined })
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(
      await hydrateAuthors(
        repository,
        revisions.map((revision) => revision.authorIdentity!)
      )
    ).toEqual(new Map([['user-42', 'Arno Chen <arno@example.com>']]))
    expect(invokeMock).toHaveBeenCalledTimes(4)
  })

  it('keeps revision identities when remote author resolution is unavailable', async () => {
    const repository = parseRepository('E:\\Worlds\\RealLore', [
      {
        tagName: 'repositoryStatusRevision',
        data: {
          repository: 'repository-id',
          branchName: 'main',
          revision: 'tip',
          remoteAvailable: true,
          remoteAuthorized: true
        }
      }
    ])
    invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_revision_history') {
        return historyResult(args.operationContext, [historyEntry('tip', { authorIdentity: 'user-42' })])
      }
      if (command === 'lore_auth_user_info') {
        throw new Error('Auth service unavailable')
      }
      if (command === 'lore_revision_author_cache_get') return []
      throw new Error(`The test does not handle command: ${command}`)
    })

    await expect(loadRevisionHistory(repository, [], { onlyBranch: false, limit: 100 })).resolves.toEqual([
      expect.objectContaining({ author: 'user-42', authorEmail: undefined })
    ])
    expect(await hydrateAuthors(repository, ['user-42'])).toEqual(new Map())
  })

  it('uses only the bound local Auth profile while the repository is offline', async () => {
    const repository = parseRepository('E:\\Worlds\\RealLore', [
      {
        tagName: 'repositoryStatusRevision',
        data: { repository: 'repository-id', branchName: 'main', revision: 'tip' }
      }
    ])
    invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_revision_history') {
        return historyResult(args.operationContext, [historyEntry('tip', { authorIdentity: 'user-42' })])
      }
      if (command === 'lore_auth_user_info') throw new Error('Offline history must not query the remote Auth service')
      if (command === 'lore_revision_author_cache_get') return []
      if (command === 'lore_auth_repository_local_user_info') {
        expect(args).toEqual(ipcArgs({ repositoryPath: 'E:\\Worlds\\RealLore', userIds: ['user-42'] }))
        return {
          ...args.operationContext,
          operation: 'auth.repository-local-user-info',
          status: 0,
          durationMs: 1,
          events: [{ tagName: 'authUserInfo', data: { id: 'user-42', name: 'Arno Chen' } }]
        }
      }
      if (command === 'lore_revision_author_cache_store') {
        expect(args).toEqual(
          ipcArgs({
            repositoryId: expect.stringMatching(/^author-scope-v1:[a-f0-9]{64}$/),
            authors: [{ userId: 'user-42', displayName: 'Arno Chen' }]
          })
        )
        return null
      }
      throw new Error(`The test does not handle command: ${command}`)
    })

    await expect(loadRevisionHistory(repository, [], { onlyBranch: false, limit: 100 })).resolves.toEqual([
      expect.objectContaining({ author: 'user-42', authorIdentity: 'user-42', authorEmail: undefined })
    ])
    expect(await hydrateAuthors(repository, ['user-42'])).toEqual(new Map([['user-42', 'Arno Chen']]))
  })

  it('uses the persistent author cache without a bound account while the repository is offline', async () => {
    const repository = parseRepository('E:\\Worlds\\RealLore', [
      {
        tagName: 'repositoryStatusRevision',
        data: { repository: 'repository-id', branchName: 'main', revision: 'tip' }
      }
    ])
    invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_revision_history') {
        return historyResult(args.operationContext, [historyEntry('tip', { authorIdentity: 'user-42' })])
      }
      if (command === 'lore_revision_author_cache_get') {
        expect(args).toEqual(
          ipcArgs({
            repositoryId: expect.stringMatching(/^author-scope-v1:[a-f0-9]{64}$/),
            userIds: ['user-42']
          })
        )
        return [{ userId: 'user-42', displayName: 'Cached Author <cached@example.com>' }]
      }
      if (command === 'lore_auth_user_info') throw new Error('Offline history must not query remote Auth')
      if (command === 'lore_auth_repository_local_user_info') throw new Error('No bound account')
      throw new Error(`The test does not handle command: ${command}`)
    })

    await expect(loadRevisionHistory(repository, [], { onlyBranch: false, limit: 100 })).resolves.toEqual([
      expect.objectContaining({ author: 'user-42', authorIdentity: 'user-42', authorEmail: undefined })
    ])
    expect(await hydrateAuthors(repository, ['user-42'])).toEqual(
      new Map([['user-42', 'Cached Author <cached@example.com>']])
    )
    expect(invokeMock).not.toHaveBeenCalledWith('lore_auth_user_info', expect.anything())
  })

  it('loads remote repository details before Clone', async () => {
    await expect(loadRemoteRepositoryInfo('lore://127.0.0.1:41337', 'world')).resolves.toMatchObject({
      id: 'remote-id',
      name: 'world',
      description: 'Open world assets',
      defaultBranch: 'main',
      creator: 'Artist <artist@example.com>',
      permissions: 'read',
      targetRevision: 'latest-revision'
    })
  })

  it('returns the server repository directory without waiting for per-repository details', async () => {
    invokeMock.mockImplementation(async (command: string, args: MockIpcArgs) => {
      if (command === 'lore_repository_list') {
        return {
          ...args.operationContext,
          operation: 'repository.list',
          status: 0,
          durationMs: 1,
          events: [
            {
              tagName: 'repositoryListEntry',
              data: { id: 'remote-id', name: 'world' }
            }
          ]
        }
      }
      if (command === 'lore_repository_info_remote') {
        // 模拟认证端或仓库详情端点长时间无响应；目录首屏不应被这类尾延迟拖住。
        return new Promise(() => undefined)
      }
      throw new Error(`Unexpected command: ${command}`)
    })

    const outcome = await Promise.race([
      listRemoteRepositories('lore://127.0.0.1:41337', 'artist-id'),
      new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 50))
    ])

    expect(outcome).toEqual([{ id: 'remote-id', name: 'world' }])
    expect(invokeMock).toHaveBeenCalledTimes(1)
  })

  it('hydrates server directory details with bounded concurrency and isolated failures', async () => {
    const pending = new Map<string, (value: Omit<LoreOperationResult, keyof OperationContext>) => void>()
    invokeMock.mockImplementation((command: string, args: MockIpcArgs) => {
      if (command !== 'lore_repository_info_remote') {
        throw new Error(`Unexpected command: ${command}`)
      }
      const repositoryName = String(args.repositoryName)
      if (repositoryName === 'broken') {
        return Promise.reject(new Error('Repository details are unavailable'))
      }
      return new Promise((resolve) =>
        pending.set(repositoryName, (result) => resolve({ ...args.operationContext, ...result }))
      )
    })
    const resolved: string[] = []
    const hydration = hydrateRemoteRepositoryDetails(
      'lore://127.0.0.1:41337',
      [
        { id: 'one', name: 'one' },
        { id: 'two', name: 'two' },
        { id: 'three', name: 'three' },
        { id: 'four', name: 'four' },
        { id: 'five', name: 'five' },
        { id: 'broken', name: 'broken' }
      ],
      (repository, details) => resolved.push(`${repository.id}:${details.description}`)
    )

    await Promise.resolve()
    expect(pending.size).toBe(3)
    expect([...pending.keys()].sort()).toEqual(['one', 'three', 'two'])

    for (const name of ['one', 'two', 'three']) {
      pending.get(name)?.({
        operation: 'repository.info',
        status: 0,
        durationMs: 1,
        events: [{ tagName: 'repositoryData', data: { id: name, name, description: `${name} description` } }]
      })
    }
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(pending.has('four')).toBe(true)
    expect(pending.has('five')).toBe(true)
    pending.get('four')?.({
      operation: 'repository.info',
      status: 0,
      durationMs: 1,
      events: [{ tagName: 'repositoryData', data: { id: 'four', name: 'four', description: 'four description' } }]
    })
    pending.get('five')?.({
      operation: 'repository.info',
      status: 0,
      durationMs: 1,
      events: [{ tagName: 'repositoryData', data: { id: 'five', name: 'five', description: 'five description' } }]
    })
    await hydration

    expect(resolved.sort()).toEqual([
      'five:five description',
      'four:four description',
      'one:one description',
      'three:three description',
      'two:two description'
    ])
    expect(invokeMock).toHaveBeenCalledTimes(6)
  })

  it('stops stale detail batches before dispatching more repository info requests', async () => {
    const pending: Array<() => void> = []
    let current = true
    invokeMock.mockImplementation((command: string, args: MockIpcArgs) => {
      if (command !== 'lore_repository_info_remote') {
        throw new Error(`Unexpected command: ${command}`)
      }
      return new Promise((resolve) =>
        pending.push(() =>
          resolve({ ...args.operationContext, operation: 'repository.info', status: 0, durationMs: 1, events: [] })
        )
      )
    })
    const resolved: string[] = []
    const hydration = hydrateRemoteRepositoryDetails(
      'lore://127.0.0.1:41337',
      [
        { id: 'one', name: 'one' },
        { id: 'two', name: 'two' },
        { id: 'three', name: 'three' },
        { id: 'four', name: 'four' }
      ],
      (repository) => resolved.push(repository.id),
      undefined,
      () => current
    )

    await Promise.resolve()
    expect(pending).toHaveLength(3)
    current = false
    for (const resolve of pending) {
      resolve()
    }
    await hydration

    expect(invokeMock).toHaveBeenCalledTimes(3)
    expect(resolved).toEqual([])
  })

  it('passes the explicitly selected authentication account when publishing a local repository', async () => {
    invokeMock.mockImplementationOnce(async (_command: string, args: MockIpcArgs) => ({
      repositoryUrl: 'lore://192.168.11.20:41337/test-new-repo',
      remoteCreated: true,
      configurationUpdated: true,
      pushed: true,
      createResult: {
        ...args.operationContext,
        operation: 'repository.create.remote',
        status: 0,
        durationMs: 1,
        events: []
      },
      pushResult: {
        ...args.operationContext,
        operation: 'branch.push',
        status: 0,
        durationMs: 1,
        events: []
      }
    }))

    await publishRepository(
      'E:\\Worlds\\NewLore',
      'new-lore',
      'New Lore repository',
      'Artist <artist@example.com>',
      '',
      'lore://192.168.11.20:41337',
      'main',
      'authenticated-user-id'
    )

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_repository_publish',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\NewLore',
        repositoryName: 'new-lore',
        description: 'New Lore repository',
        identity: 'Artist <artist@example.com>',
        defaultIdentity: null,
        serverUrl: 'lore://192.168.11.20:41337',
        branch: 'main',
        userId: 'authenticated-user-id'
      })
    )
  })

  it('passes a null authentication account for anonymous publishing', async () => {
    invokeMock.mockImplementationOnce(async (_command: string, args: MockIpcArgs) => ({
      repositoryUrl: 'lore://192.168.11.20:41337/public-repo',
      remoteCreated: true,
      configurationUpdated: true,
      pushed: true,
      createResult: {
        ...args.operationContext,
        operation: 'repository.create.remote',
        status: 0,
        durationMs: 1,
        events: []
      },
      pushResult: {
        ...args.operationContext,
        operation: 'branch.push',
        status: 0,
        durationMs: 1,
        events: []
      }
    }))

    await publishRepository(
      'E:\\Worlds\\PublicLore',
      'public-repo',
      '',
      'Artist <artist@example.com>',
      '',
      'lore://192.168.11.20:41337',
      'main'
    )

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_repository_publish',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\PublicLore',
        repositoryName: 'public-repo',
        description: '',
        identity: 'Artist <artist@example.com>',
        defaultIdentity: null,
        serverUrl: 'lore://192.168.11.20:41337',
        branch: 'main',
        userId: null
      })
    )
  })

  it('passes every supported advanced Clone option through the stable service boundary', async () => {
    await cloneRepository('lore://127.0.0.1:41337', 'world', 'E:\\Worlds', 'world', 'C:\\views\\world.view', {
      useSharedStore: true,
      sharedStorePath: 'D:\\LoreStore ',
      revision: 'release/1.0',
      bare: false,
      directFileWrite: true,
      layer: {
        repository: 'world-lighting',
        metadataKey: 'build-id'
      },
      dependency: {
        rootFiles: ['Content/World.umap'],
        tags: ['runtime'],
        recursive: true,
        depthLimit: 4
      }
    })

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_repository_clone',
      ipcArgs({
        serverUrl: 'lore://127.0.0.1:41337',
        repositoryName: 'world',
        destinationParent: 'E:\\Worlds',
        directoryName: 'world',
        viewPath: 'C:\\views\\world.view',
        targetRevision: 'release/1.0',
        bare: false,
        directFileWrite: true,
        layerRepository: 'world-lighting',
        layerMetadataKey: 'build-id',
        useSharedStore: true,
        storeLimits: null,
        sharedStorePath: 'D:\\LoreStore ',
        dependencyRootFiles: ['Content/World.umap'],
        dependencyTags: ['runtime'],
        dependencyRecursive: true,
        dependencyDepthLimit: 4,
        userId: null
      })
    )
  })

  it('passes Shared Store options through the initialization service boundary', async () => {
    invokeMock.mockImplementationOnce(async (_command: string, args: MockIpcArgs) => ({
      repositoryPath: 'E:\\Worlds\\NewProject',
      result: { ...args.operationContext, operation: 'repository.initialize', status: 0, durationMs: 0, events: [] }
    }))

    await initializeRepository('E:\\Worlds\\NewProject', 'new-project', 'Initialize with Shared Store', '', undefined, {
      useSharedStore: true,
      sharedStorePath: 'D:\\LoreStore '
    })

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_repository_initialize',
      ipcArgs({
        directoryPath: 'E:\\Worlds\\NewProject',
        repositoryName: 'new-project',
        description: 'Initialize with Shared Store',
        repositoryIdentity: '',
        defaultIdentity: null,
        useSharedStore: true,
        sharedStorePath: 'D:\\LoreStore '
      })
    )
  })

  it('localizes structured Clone validation failures before they reach the dialog', async () => {
    await i18n.changeLanguage('zh-CN')
    invokeMock.mockRejectedValueOnce({
      code: 'clone_bare_materialization_options',
      message: 'Bare Clone cannot be combined with materialization options'
    })

    await expect(
      cloneRepository('lore://127.0.0.1:41337', 'world', 'E:\\Worlds', 'world', undefined, {
        useSharedStore: false,
        bare: true
      })
    ).rejects.toThrow('Bare 克隆不能同时使用选择性同步、直接文件 I/O、Layer 或依赖物化选项。')
  })

  it('consumes the Shared Store registry DTO returned by the adapter', async () => {
    /*
     * 注册表由 Rust 适配层解析为稳定 DTO，前端不再看到 `sharedStoreList` 事件；
     * `instancesRequested` 也从适配层原样回传。
     */
    invokeMock.mockResolvedValueOnce({
      stores: [
        {
          remoteUrl: 'lore://127.0.0.1:41337',
          // 注册表存的就是容器目录，不得再往上剥一层父目录。
          containerPath: 'D:\\LoreStore',
          instancePaths: ['E:\\Worlds\\a', 'E:\\Worlds\\b'],
          instanceIds: ['instance-a', 'instance-b']
        },
        { remoteUrl: '', containerPath: 'D:\\OtherStore', instancePaths: [], instanceIds: [] }
      ],
      instancesRequested: true
    })

    const registry = await loadSharedStoreRegistry(true)

    expect(invokeMock).toHaveBeenCalledWith('lore_shared_store_list', ipcArgs({ includeInstances: true }))
    expect(registry.instancesRequested).toBe(true)
    expect(registry.stores).toEqual([
      {
        remoteUrl: 'lore://127.0.0.1:41337',
        containerPath: 'D:\\LoreStore',
        instancePaths: ['E:\\Worlds\\a', 'E:\\Worlds\\b'],
        instanceIds: ['instance-a', 'instance-b']
      },
      { remoteUrl: '', containerPath: 'D:\\OtherStore', instancePaths: [], instanceIds: [] }
    ])
  })

  it('keeps not-queried and no-instances distinguishable in the registry', async () => {
    /*
     * Lore 无论是否搜索实例都会发送 `instancePaths`（未搜索时为空数组），因此
     * 空数组本身无法区分“确无实例”与“未查询”；只有响应回传的请求标志能区分，
     * 界面空态文案依赖它。
     */
    invokeMock.mockResolvedValueOnce({
      stores: [
        { remoteUrl: 'lore://127.0.0.1:41337', containerPath: 'D:\\LoreStore', instancePaths: [], instanceIds: [] }
      ],
      instancesRequested: false
    })

    const registry = await loadSharedStoreRegistry(false)

    expect(registry.instancesRequested).toBe(false)
    expect(registry.stores[0].instancePaths).toEqual([])
  })

  it('reports the exact stale reason for a repository instance instead of a boolean', async () => {
    invokeMock.mockImplementationOnce(async (_command: string, args: MockIpcArgs) => ({
      ...args.operationContext,
      operation: 'repository.instance-list',
      status: 0,
      durationMs: 1,
      events: [
        {
          tagName: 'repositoryInstance',
          data: { instanceId: 'a', path: 'E:\\a', stale: 0, vfsType: 'none', mountState: 'notMounted' }
        },
        {
          tagName: 'repositoryInstance',
          data: { instanceId: 'b', path: 'E:\\b', stale: 1, vfsType: 'swfs', mountState: 'mounted' }
        },
        {
          tagName: 'repositoryInstance',
          data: { instanceId: 'c', path: 'E:\\c', stale: 2, vfsType: 'fuse', mountState: 'notMounted' }
        },
        {
          tagName: 'repositoryInstance',
          data: { instanceId: 'd', path: 'E:\\d', stale: 3, vfsType: 'unreadable', mountState: 'unknown' }
        },
        { tagName: 'repositoryInstance', data: { instanceId: 'm', path: 'E:\\m', stale: 4 } },
        // 未来新增的原因码只能归入 unknown，不得冒充某个已知原因。
        { tagName: 'repositoryInstance', data: { instanceId: 'e', path: 'E:\\e', stale: 9 } }
      ]
    }))

    const instances = await listRepositoryInstances('E:\\Worlds\\RealLore')

    expect(instances.map((instance) => instance.stale)).toEqual([
      null,
      'path-missing',
      'superseded',
      'no-checkout',
      'metadata-missing',
      'unknown'
    ])
    expect(instances.map((instance) => [instance.vfsType, instance.mountState])).toEqual([
      ['none', 'notMounted'],
      ['swfs', 'mounted'],
      ['fuse', 'notMounted'],
      ['unreadable', 'unknown'],
      [undefined, undefined],
      [undefined, undefined]
    ])
  })

  it('passes stable conflict kind, action, and repository-relative paths to Rust', async () => {
    await runConflictAction('E:\\Worlds\\RealLore', 'merge', 'mine', ['Content/Conflict.txt'])

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_conflict_action',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        operation: 'merge',
        action: 'mine',
        paths: ['Content/Conflict.txt']
      })
    )
  })

  it('passes the read-time conflict session and source content to the native write boundary', async () => {
    const session = {
      kind: 'merge' as const,
      currentRevision: 'current-revision',
      stagedRevision: 'staged-revision',
      incomingRevision: 'incoming-revision'
    }
    invokeMock.mockImplementationOnce(async (_command: string, args: MockIpcArgs) => ({
      resolved: true,
      operation: { ...args.operationContext, operation: 'branch.merge-resolve', status: 0, durationMs: 1, events: [] }
    }))

    await writeConflictResolution(
      'E:\\Worlds\\RealLore',
      session,
      'Content/Conflict.txt',
      '<<<<<<< current\nold\n=======\nnew\n>>>>>>> incoming',
      'resolved content'
    )

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_write_conflict_resolution',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        expectedSession: session,
        path: 'Content/Conflict.txt',
        expectedContent: '<<<<<<< current\nold\n=======\nnew\n>>>>>>> incoming',
        content: 'resolved content'
      })
    )
  })

  it('passes an atomic move relation to the native stage command', async () => {
    invokeMock.mockImplementationOnce(async (_command: string, args: MockIpcArgs) => ({
      ...args.operationContext,
      operation: 'file.stage-move',
      status: 0,
      durationMs: 1,
      events: []
    }))

    await stageMove('E:\\Worlds\\RealLore', 'old/file.txt', 'next/file.txt')

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_stage_move',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        sourcePath: 'old/file.txt',
        targetPath: 'next/file.txt'
      })
    )
  })

  it('loads remote branches only with online status and retains a link-only merge', async () => {
    Object.assign(repositoryStatusEvents[0].data, {
      remoteAvailable: 1,
      remoteAuthorized: 1,
      revisionStaged: 'staged',
      revisionMerged: 'incoming'
    })
    const mine = { revision: 'a', branch: 'main', sourcePath: 'Art', flags: 0 }
    conflictSessionResponse = {
      kind: 'merge',
      currentRevision: 'old-revision',
      stagedRevision: 'staged',
      incomingRevision: 'incoming',
      linkConflicts: [{ linkPath: 'Content/Art', mine, theirs: { ...mine, revision: 'b' } }]
    }
    const snapshot = await loadRepositorySnapshot('/project')
    expect(invokeMock).toHaveBeenCalledWith(
      'lore_branch_list',
      ipcArgs({ repositoryPath: '/project', includeArchived: true, includeRemote: true })
    )
    expect(snapshot.conflictSession?.linkConflicts).toEqual(conflictSessionResponse.linkConflicts)
    expect(snapshot.repository.unresolvedConflictCount).toBe(1)
    expect(snapshot.changes).toHaveLength(0)
  })

  it('restores a persistent conflict session into the snapshot when status contains conflict files', async () => {
    repositoryStatusEvents.push({
      tagName: 'repositoryStatusFile',
      data: {
        path: 'Content/Conflict.txt',
        action: 'edit',
        flagStaged: true,
        flagConflict: true,
        flagConflictUnresolved: true
      }
    })
    conflictSessionResponse = {
      kind: 'merge',
      currentRevision: 'current-revision',
      stagedRevision: 'staged-revision',
      incomingRevision: 'incoming-revision'
    }

    const snapshot = await loadRepositorySnapshot('E:\\Worlds\\RealLore')

    expect(invokeMock).toHaveBeenCalledWith(
      'lore_conflict_session',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore'
      })
    )
    expect<unknown>(snapshot.conflictSession).toEqual(conflictSessionResponse)
    expect(snapshot.changes[0]).toMatchObject({
      id: 'Content/Conflict.txt',
      conflict: true,
      conflictUnresolved: true
    })
  })

  it('maps structured conflict errors to the active locale instead of exposing the Rust message', async () => {
    invokeMock.mockRejectedValueOnce({
      code: 'unknown_conflict_operation',
      message: 'Raw diagnostic from the Rust boundary'
    })

    await expect(runConflictAction('E:\\Worlds\\RealLore', 'merge', 'mine', ['Content/Conflict.txt'])).rejects.toThrow(
      'The current conflict operation could not be identified. Refresh the repository and try again.'
    )
  })

  it('maps every workspace and revision text error to the active locale', async () => {
    const cases: Array<{
      code: string
      expected: string
      call: () => Promise<string>
    }> = [
      {
        code: 'workspace_text_classification_failed',
        expected: 'The file type could not be determined. Refresh and try again.',
        call: () => loadWorkspaceText('E:\\Worlds\\RealLore', 'Content/Conflict.txt')
      },
      {
        code: 'workspace_text_metadata_failed',
        expected: 'The file size could not be read. Check its permissions and try again.',
        call: () => loadWorkspaceText('E:\\Worlds\\RealLore', 'Content/Conflict.txt')
      },
      {
        code: 'revision_text_file_missing',
        expected: 'This file no longer exists in the selected revision. Refresh the revision changes.',
        call: () => loadRevisionText('E:\\Worlds\\RealLore', 'revision', 'Content/World.txt')
      },
      {
        code: 'revision_text_too_large',
        expected: 'This file exceeds the full-file expansion size limit.',
        call: () => loadRevisionText('E:\\Worlds\\RealLore', 'revision', 'Content/World.txt')
      },
      {
        code: 'revision_text_decode_failed',
        expected: 'This revision file is not valid UTF-8 text and cannot be expanded.',
        call: () => loadRevisionText('E:\\Worlds\\RealLore', 'revision', 'Content/World.txt')
      }
    ]

    for (const testCase of cases) {
      invokeMock.mockRejectedValueOnce({ code: testCase.code, message: 'Raw Rust diagnostic' })
      await expect(testCase.call()).rejects.toThrow(testCase.expected)
    }
  })

  it('maps stale inline conflict writes without exposing Rust diagnostics', async () => {
    const session = {
      kind: 'merge' as const,
      currentRevision: 'current-revision',
      stagedRevision: 'staged-revision',
      incomingRevision: 'incoming-revision'
    }
    const cases = [
      [
        'conflict_content_changed',
        'The file changed after it was loaded. Refresh the conflict view before applying a resolution.'
      ],
      [
        'conflict_session_changed',
        'The conflict session changed after it was loaded. Refresh local changes before applying a resolution.'
      ]
    ] as const

    for (const [code, expected] of cases) {
      invokeMock.mockRejectedValueOnce({ code, message: 'Raw Rust diagnostic' })
      await expect(
        writeConflictResolution('E:\\Worlds\\RealLore', session, 'Content/Conflict.txt', 'old', 'new')
      ).rejects.toThrow(expected)
    }
  })

  it('clamps caller-supplied text limits to the shared two MiB hard cap', async () => {
    invokeMock.mockResolvedValueOnce('content').mockResolvedValueOnce('content')

    await loadWorkspaceText('E:\\Worlds\\RealLore', 'Content/Conflict.txt', 64 * 1024 * 1024)
    await loadRevisionText('E:\\Worlds\\RealLore', 'revision', 'Content/World.txt', 64 * 1024 * 1024)

    expect(invokeMock).toHaveBeenNthCalledWith(
      1,
      'lore_read_workspace_text',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        relativePath: 'Content/Conflict.txt',
        maxBytes: 2 * 1024 * 1024
      })
    )
    expect(invokeMock).toHaveBeenNthCalledWith(
      2,
      'lore_read_revision_text',
      ipcArgs({
        repositoryPath: 'E:\\Worlds\\RealLore',
        revision: 'revision',
        relativePath: 'Content/World.txt',
        maxBytes: 2 * 1024 * 1024
      })
    )
  })
})
