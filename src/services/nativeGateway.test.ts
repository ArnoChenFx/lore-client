import { describe, expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import en from '../i18n/locales/en-US'
import zh from '../i18n/locales/zh-CN'
import { SupersededTaskError } from '../shared/portable'
import { nativePolicy } from './lore/nativeCalls'
import { nativeFields, scopedCommands } from './lore/nativeFields'
import {
  createGateway,
  hasExternalRevisionDrift,
  mergeScopedStatusSnapshot,
  requiresConfirmation,
  sameStatusSnapshot,
  type NativeBinding,
  type Command,
  type StatusSnapshot
} from './lore/nativeGateway'

function binding(execute: (request: string) => Promise<string>): NativeBinding {
  return {
    execute,
    events: () => '[]',
    modelFrame: async () => '',
    releaseModel: () => {},
    device: async () => '{"Ok":null}',
    preview: async () => '{"Ok":null}'
  }
}

describe('native command contracts', () => {
  it('coalesces rotation frames per canvas and drops results after the model is released', async () => {
    const host = binding(async () => JSON.stringify({ Ok: null }))
    const angles: number[] = [],
      images: (string | null)[] = [],
      releases: string[] = []
    const pending: ((image: string) => void)[] = []
    host.modelFrame = async (_, yaw) => {
      angles.push(yaw)
      return new Promise<string>((resolve) => pending.push(resolve))
    }
    host.releaseModel = (id) => {
      releases.push(id)
    }
    const model = createGateway(host).openModel('42', (image) => images.push(image))
    const request = (yaw: number) => model.request(yaw, 0, 1, 480, false)
    request(1)
    await Promise.resolve()
    request(2)
    request(3)
    pending[0]('first')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(angles).toEqual([1, 3])
    model.close()
    model.close()
    pending[1]('late')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(images).toEqual(['first'])
    expect(releases).toEqual(['42'])
  })
  it('releases an in-flight model when navigation removes its last consumer', async () => {
    const host = binding(async () => JSON.stringify({ Ok: null }))
    const released: string[] = []
    host.releaseModel = (id) => {
      released.push(id)
    }
    let active = true
    host.preview = async () => {
      active = false
      return JSON.stringify({ Ok: { model: 'mesh' } })
    }
    await expect(
      createGateway(host).preview('root', 'scene.obj', undefined, false, 1, 0, () => active)
    ).rejects.toMatchObject({ code: 'native_drift' })
    expect(released).toEqual(['mesh'])
  })
  it('skips obsolete preview requests but keeps both sides of an active comparison', async () => {
    const seen: string[] = []
    const host = binding(async () => JSON.stringify({ Ok: null }))
    host.preview = async (_, path) => {
      seen.push(path)
      return JSON.stringify({ Ok: { size: 5 } })
    }
    const gateway = createGateway(host)
    const get = (path: string, alive: boolean) => gateway.preview('r', path, undefined, false, 20, 0, () => alive)
    const stale = get('old', false)
    const reads = [get('before', false), get('before', true), get('after', true)]
    await expect(stale).rejects.toMatchObject({ code: 'native_drift' })
    await Promise.all(reads)
    expect(seen).toEqual(['before', 'after'])
  })
  it('sends the exact same request id to the native event observer and the host', async () => {
    let sent = '',
      observed = ''
    const host = binding(async (json) => {
      sent = JSON.parse(json).requestId
      return '{"Ok":null}'
    })
    await createGateway(host).call('lore_stage', { repositoryPath: 'r', paths: ['a'] }, false, (id) => {
      observed = id
    })
    expect(sent.length).toBeGreaterThan(0)
    expect(observed).toBe(sent)
  })
  it('keeps the native Rust allowlist and UI command policy aligned', () => {
    const read = (path: string) => readFileSync(join(import.meta.dir, '../..', path), 'utf8')
    const catalog = read('crates/lore-core/src/lore_adapter/native_calls.rs')
    for (const key of Object.keys(nativePolicy) as Command[]) {
      const match = catalog.split('\n').find((line) => line.includes('::' + key + ' ['))
      expect(match, key).toBeDefined()
      expect(match!.trim().split(' ')[0].toLowerCase(), key).toBe(nativePolicy[key])
      expect(match!.includes('[repository_path]'), key).toBe(scopedCommands.has(key))
      // 原生表单在运行时按字段描述构造 JSON。核对每个 Rust 参数的名字、可选性和类型，
      // 避免新增命令已可见，却在实际执行时因缺少参数或类型错误被拒绝。
      const signature = match!.slice(match!.indexOf('(') + 1, match!.lastIndexOf(')'))
      const expected = signature
        .split(', ')
        .filter((part) => part && !part.startsWith('repository_path:'))
        .map((part) => {
          const [snake, type] = part.split(': ')
          const name = snake.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
          // Rust 接受空值以解除绑定。设置表单必须提供完整的账户对，清除入口单独调用。
          const optional = type.startsWith('Option<') && key !== 'lore_auth_repository_binding_set'
          const kind = type.includes('bool')
            ? '!'
            : type.includes('Vec<')
              ? '[]'
              : /\b[ui](32|64|size)\b/.test(type)
                ? '#'
                : ''
          return name + (optional ? '?' : '') + kind
        })
      expect(expected.join(' '), key).toBe(nativeFields[key])
      expect(zh.nativeCommands[key]).toBeTruthy()
      expect(en.nativeCommands[key]).toBeTruthy()
      for (const spec of nativeFields[key].split(' ').filter(Boolean)) {
        const name = spec.replace(/[?!#[\]]/g, '')
        if (
          [
            'request',
            'storeLimits',
            'expectedSession',
            'labels',
            'tool',
            'tools',
            'maxBytes',
            'repositoryPaths'
          ].includes(name)
        )
          continue
        expect(name in zh.nativeFields, key + ' ' + name).toBe(true)
        expect(name in en.nativeFields, key + ' ' + name).toBe(true)
      }
    }
  })
  it('denies destructive operations until confirmed and keeps dry runs read only', async () => {
    const execute = mock(async () => JSON.stringify({ Ok: { status: 0, events: [] } }))
    const api = createGateway(binding(execute))
    const args = { repositoryPath: 'a', paths: ['folder/a'], revision: 'r' }
    await expect(api.call('lore_discard_workspace_files', args)).rejects.toMatchObject({
      code: 'native_confirmation_required'
    })
    expect(execute).not.toHaveBeenCalled()
    await api.call('lore_discard_workspace_files', args, true)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(
      requiresConfirmation({
        command: 'lore_repository_instance_clone',
        args: { repositoryPath: 'r', destinationParent: 'd', directoryName: 'n', allowCopy: true, dryRun: true }
      })
    ).toBe(false)
  })
  it('deduplicates identical reads without merging writes or unrelated workspace requests', async () => {
    const send = mock(async () => JSON.stringify({ Ok: { status: 0, events: [] } }))
    const api = createGateway(binding(send))
    await Promise.all(['a', 'a', 'b'].map((repositoryPath) => api.call('lore_repository_status', { repositoryPath })))
    expect(send).toHaveBeenCalledTimes(2)
    await Promise.all([0, 1].map(() => api.call('lore_stage', { repositoryPath: 'a', paths: ['file'] })))
    expect(send).toHaveBeenCalledTimes(4)
  })
  it('reports a partially published repository and nonzero Lore statuses as failures', async () => {
    const response = (value: unknown) => createGateway(binding(async () => JSON.stringify({ Ok: value })))
    for (const [data, code] of [
      [{ remoteCreated: false, pushed: false }, 'native_publish_create'],
      [{ remoteCreated: false, pushed: false, failureCode: 'auth_required' }, 'auth_required'],
      [{ remoteCreated: true, pushed: false }, 'native_publish_config'],
      [{ remoteCreated: true, configurationUpdated: true, pushed: false }, 'native_publish_push'],
      [
        { remoteCreated: true, configurationUpdated: true, pushed: false, failureCode: 'auth_required' },
        'auth_required'
      ],
      [{ status: 17 }, 'reader_permission_denied'],
      [{ status: 29 }, 'reader_offline']
    ] as const) {
      await expect(response(data).call('lore_repository_status', { repositoryPath: 'repo' })).rejects.toMatchObject({
        code
      })
    }
  })
  it('restores a conflict from real status flags but leaves an ordinary stage alone', async () => {
    const calls: string[] = []
    const api = createGateway(
      binding(async (json) => {
        const op = JSON.parse(json).action
        calls.push(op.command)
        if (op.command === 'lore_conflict_session')
          return JSON.stringify({ Ok: { kind: 'merge', stagedRevision: 'target', currentRevision: 'base' } })
        return JSON.stringify({
          Ok: {
            status: 0,
            events: [
              {
                tagName: 'repositoryStatusRevision',
                data: { branchName: 'main', revision: 'base', revisionStaged: 'target' }
              },
              {
                tagName: 'repositoryStatusFile',
                data: {
                  path: 'a.txt',
                  type: 'file',
                  flagStaged: true,
                  flagConflict: op.args.repositoryPath === 'dirty',
                  action: 'modify'
                }
              }
            ]
          }
        })
      })
    )
    expect((await api.status('clean')).conflict).toBeNull()
    expect((await api.status('dirty')).conflict?.kind).toBe('merge')
    expect(calls).toEqual(['lore_repository_status', 'lore_repository_status', 'lore_conflict_session'])
  })
  it('supersedes an obsolete contentPair before its second read so the latest pair finishes cleanly', async () => {
    const calls: string[] = []
    let releaseFirstBefore!: () => void
    const firstBeforeGate = new Promise<void>((resolve) => {
      releaseFirstBefore = resolve
    })
    const api = createGateway(
      binding(async (json) => {
        const op = JSON.parse(json).action as { command: string; args: { relativePath: string; revision?: string } }
        calls.push(`${op.args.relativePath}@${op.args.revision ?? 'work'}`)
        if (op.args.relativePath === 'a.zig' && op.args.revision === 'r0') {
          await firstBeforeGate
        }
        return JSON.stringify({ Ok: `${op.args.relativePath}:${op.args.revision ?? 'work'}` })
      })
    )
    const first = api.contentPair('repo', { path: 'a.zig', revision: 'r0' }, { path: 'a.zig', revision: 'r1' })
    const second = api.contentPair('repo', { path: 'b.zig', revision: 'r0' }, { path: 'b.zig', revision: 'r1' })
    releaseFirstBefore()
    await expect(first).rejects.toBeInstanceOf(SupersededTaskError)
    await expect(second).resolves.toEqual({ oldText: 'b.zig:r0', newText: 'b.zig:r1' })
    expect(calls).toEqual(['a.zig@r0', 'b.zig@r0', 'b.zig@r1'])
  })
  it('compares status snapshots structurally and merges scoped status updates safely', async () => {
    const fileA = {
      contentClassification: { kind: 'unknown' as const, source: 'deferred' as const },
      id: 'unstaged:src/a.ts',
      path: 'src',
      name: 'a.ts',
      status: 'modified' as const,
      staged: false,
      additions: 0,
      deletions: 0,
      conflict: false
    }
    const fileB = {
      contentClassification: { kind: 'unknown' as const, source: 'deferred' as const },
      id: 'unstaged:assets/b.png',
      path: 'assets',
      name: 'b.png',
      status: 'added' as const,
      staged: false,
      additions: 0,
      deletions: 0,
      conflict: false
    }
    const prior: StatusSnapshot = {
      root: '/repo',
      head: 'rev1',
      branch: 'main',
      stagedRevision: '',
      conflict: null,
      changes: [fileA, fileB]
    }
    expect(sameStatusSnapshot(prior, { ...prior, changes: [{ ...fileA }, { ...fileB }] })).toBe(true)
    expect(sameStatusSnapshot(prior, { ...prior, stagedRevision: 'staged1' })).toBe(false)
    expect(sameStatusSnapshot(prior, { ...prior, changes: [{ ...fileA, staged: true }, { ...fileB }] })).toBe(false)

    const stagedA = { ...fileA, id: 'staged:src/a.ts', staged: true }
    const merged = mergeScopedStatusSnapshot(prior, { ...prior, stagedRevision: 'staged1', changes: [stagedA] }, [
      'src/a.ts'
    ])
    expect(merged).not.toBeNull()
    expect(merged!.stagedRevision).toBe('staged1')
    expect(merged!.changes.map((file) => file.id)).toEqual(['unstaged:assets/b.png', 'staged:src/a.ts'])

    const unstagedClean = mergeScopedStatusSnapshot(merged!, { ...merged!, stagedRevision: '', changes: [] }, [
      'src/a.ts'
    ])
    expect(unstagedClean!.changes.map((file) => file.id)).toEqual(['unstaged:assets/b.png'])

    expect(mergeScopedStatusSnapshot(prior, { ...prior, head: 'rev2', changes: [stagedA] }, ['src/a.ts'])).toBeNull()
    expect(mergeScopedStatusSnapshot(prior, { ...prior, changes: [stagedA] }, ['.'])).toBeNull()
    expect(
      mergeScopedStatusSnapshot(prior, { ...prior, changes: [{ ...stagedA, conflict: true }] }, ['src/a.ts'])
    ).toBeNull()

    const called: Array<{ command: string; paths: string[] }> = []
    const api = createGateway(
      binding(async (json) => {
        const op = JSON.parse(json).action as { command: string; args: { paths: string[] } }
        called.push({ command: op.command, paths: op.args.paths })
        return JSON.stringify({
          Ok: {
            status: 0,
            events: [
              {
                tagName: 'repositoryStatusRevision',
                data: { branchName: 'main', revision: 'rev1', revisionStaged: 'staged1' }
              },
              {
                tagName: 'repositoryStatusFile',
                data: { path: 'src/a.ts', type: 'file', flagStaged: true, action: 'modify' }
              }
            ]
          }
        })
      })
    )
    const scoped = await api.statusPaths('/repo', ['src/a.ts'])
    expect(called).toEqual([{ command: 'lore_repository_status_paths', paths: ['src/a.ts'] }])
    expect(scoped.stagedRevision).toBe('staged1')
    expect(scoped.changes).toHaveLength(1)
    expect(scoped.changes[0].staged).toBe(true)
  })
  it('detects external CLI commits, branch switches, and local latest pointer advances', () => {
    const workspace = { root: '/repo', head: 'rev1', branch: 'main' }
    const base: StatusSnapshot = {
      root: '/repo',
      head: 'rev1',
      branch: 'main',
      stagedRevision: '',
      localLatest: 'rev1',
      conflict: null,
      changes: []
    }
    expect(hasExternalRevisionDrift(workspace, base, base)).toBe(false)
    expect(hasExternalRevisionDrift(workspace, base, { ...base, head: 'rev2', localLatest: 'rev2' })).toBe(true)
    expect(hasExternalRevisionDrift(workspace, base, { ...base, branch: 'feature' })).toBe(true)
    expect(hasExternalRevisionDrift(workspace, base, { ...base, localLatest: 'rev2' })).toBe(true)
    expect(hasExternalRevisionDrift({ root: '/repo', head: '', branch: 'main' }, null, base)).toBe(true)
    expect(
      hasExternalRevisionDrift({ root: '/other', head: 'rev1', branch: 'main' }, base, { ...base, head: 'rev2' })
    ).toBe(false)
  })
})
