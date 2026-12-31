import { describe, expect, it, mock } from 'bun:test'

import { nativeReader, ReaderError, type ReaderApi } from '../../services/lore/nativeReader'
import type {
  LoreRevisionHistoryEntry,
  NativeReaderWorkspace,
  NativeReaderChange,
  NativeReaderPatch,
  NativeReaderPreferences
} from '../../types'
import { createReader, DEFAULT_READER_PREFERENCES, initialReaderState } from './model'

function item(id: string, parents: string[] = []): LoreRevisionHistoryEntry {
  return {
    revision: id,
    authorIdentity: 'Reader',
    message: id,
    revisionNumber: 1,
    committedAt: null,
    parentIds: parents
  }
}
const text: NativeReaderChange = {
  path: 'report.ini',
  action: 'modify',
  size: 10,
  sourcePath: null,
  contentClassification: { kind: 'text', source: 'utf8' }
}
function workspace(root: string): NativeReaderWorkspace {
  return {
    root,
    branch: 'current',
    head: 'first',
    anchor: 'second',
    branches: [],
    tags: [],
    remoteState: 'local',
    entries: [item('second', ['first', 'other']), item('first')]
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((a, b) => {
    resolve = a
    reject = b
  })
  return { resolve, reject, promise }
}

async function fixture(overrides: Partial<ReaderApi> = {}) {
  const api: ReaderApi = {
    open: async (root) => workspace(root),
    changes: async () => [text],
    files: async () => [],
    history: async (_, revision) => [item(revision)],
    diff: async (root, target, path) => ({ path, binary: false, patch: root + '-' + target }),
    preferences: async () => null,
    save: async () => null,
    ...overrides
  }
  let state = initialReaderState
  const app = createReader(api, (next) => {
    state = next
  })
  await app.start()
  return { app, read: () => state }
}

describe('native repository reader', () => {
  it('drops a late text patch after the last file is deselected', async () => {
    const patch = deferred<NativeReaderPatch>()
    const { app, read } = await fixture({
      diff: async (_, __, path) => (path === 'slow.ini' ? patch.promise : { path, patch: '', binary: false })
    })
    await app.open('repo', 100)
    const pending = app.selectFile({ ...text, path: 'slow.ini' })
    app.clearFile()
    patch.resolve({ path: 'slow.ini', patch: 'obsolete', binary: false })
    await pending
    expect(read().selection).toBeNull()
    expect(read().patch).toBeNull()
    expect(read().busy).toBeNull()
  })
  it('starts with a hidden sidebar and compares the exact first parent without checking out', async () => {
    const changes = mock(async (_root: string, _target: string, _parent?: string) => [text])
    const { app, read } = await fixture({ changes })
    expect(read().prefs.sidebar).toBe(false)
    await app.open('project')
    expect(read().revision?.revision).toBe('first')
    expect(changes).toHaveBeenCalledWith('project', 'first', undefined)
    await app.browse('second')
    expect(read().workspace?.head).toBe('first')
    expect(changes).toHaveBeenCalledWith('project', 'second', 'first')
    expect(read().patch?.patch).toBe('project-second')
  })
  it('loads each inspector lazily, migrates legacy overview preference, and preserves primary file across tabs', async () => {
    const changes = mock(async () => [text])
    const files = mock(async () => [text])
    const { app, read } = await fixture({
      preferences: async () => ({
        ...DEFAULT_READER_PREFERENCES,
        inspector: 'overview' as unknown as NativeReaderPreferences['inspector']
      }),
      changes,
      files
    })
    expect(read().prefs.inspector).toBe('changes')
    await app.open('project')
    expect(changes).toHaveBeenCalledTimes(1)
    expect(files).not.toHaveBeenCalled()
    await app.inspector('files')
    await app.inspector('changes')
    expect(changes).toHaveBeenCalledTimes(1)
    expect(files).toHaveBeenCalledTimes(1)
    expect(read().selection).toBe(text)
  })
  it('does not allow a late diff failure to replace a different workspace', async () => {
    const slow = deferred<NativeReaderPatch>()
    const { app, read } = await fixture({
      diff: async (root, _target, path) => (root === 'old' ? slow.promise : { path, binary: false, patch: root })
    })
    const old = app.open('old')
    await Promise.resolve()
    await Promise.resolve()
    expect(read().busy).toBe('diff')
    await app.open('new')
    slow.reject(new ReaderError('reader_offline'))
    await old
    expect(read().workspace?.root).toBe('new')
    expect(read().patch?.patch).toBe('new')
    expect(read().error).toBeNull()
  })
  it('never sends a whole-file text request for a binary asset', async () => {
    const diff = mock(async () => ({ path: '', binary: false, patch: '' }))
    const { app, read } = await fixture({ changes: async () => [{ ...text, path: 'hero.glb' }], diff })
    await app.open('project')
    expect(read().selection?.path).toBe('hero.glb')
    expect(diff).not.toHaveBeenCalled()
  })
  it('retains the previous history when an external pointer cannot be loaded', async () => {
    const { app, read } = await fixture({ history: async () => [item('unrelated')] })
    await app.open('project')
    await app.browse('not-in-window')
    expect(read().error).toBe('reader_missing_object')
    expect(read().revision?.revision).toBe('first')
  })
  it('serializes preference updates and saves the newest snapshot last', async () => {
    const gate = deferred<null>()
    const writes: NativeReaderPreferences[] = []
    const { app } = await fixture({
      save: async (v) => {
        writes.push(v)
        return gate.promise
      }
    })
    app.configure({ sidebar: true })
    app.configure({ language: 'zh-CN' })
    app.configure({ sidebar: false, split: false })
    expect(writes.length).toBe(1)
    gate.resolve(null)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(writes.length).toBe(2)
    expect(writes[1]).toMatchObject({ language: 'zh-CN', split: false, sidebar: false })
  })
  it('keeps the last good repository if a different path fails to open', async () => {
    const { app, read } = await fixture({
      open: async (root) => {
        if (root === 'missing') throw new ReaderError('reader_unmanaged')
        return workspace(root)
      }
    })
    await app.open('project')
    const previous = read().workspace
    await app.open('missing')
    expect(read().workspace).toBe(previous)
    expect(read().error).toBe('reader_unmanaged')
    expect(read().prefs.lastRoot).toBe('project')
  })

  it('skips diff requests for an oversized file or a renamed specialized asset', async () => {
    const diff = mock(async () => ({ path: '', binary: false, patch: '' }))
    const { app, read } = await fixture({ diff, changes: async () => [{ ...text, size: 2 * 1024 * 1024 + 1 }] })
    await app.open('project')
    expect(read().error).toBe('reader_too_large')
    await app.selectFile({ ...text, action: 'move', sourcePath: 'before.fbx' })
    expect(diff).not.toHaveBeenCalled()
  })

  it('preserves loaded inspector changes and patch when refreshing the same repository and revision', async () => {
    const changes = mock(async () => [text])
    const diff = mock(async (root: string, target: string, path: string) => ({
      path,
      binary: false,
      patch: root + '-' + target
    }))
    const { app, read } = await fixture({ changes, diff })
    await app.open('project')
    expect(changes).toHaveBeenCalledTimes(1)
    expect(diff).toHaveBeenCalledTimes(1)
    const initialPatch = read().patch
    await app.open('project')
    expect(changes).toHaveBeenCalledTimes(1)
    expect(diff).toHaveBeenCalledTimes(1)
    expect(read().patch).toBe(initialPatch)
  })

  it('follows the new HEAD on refresh when previously viewing old HEAD but keeps an older browsed revision', async () => {
    let head = 'first'
    let entries = [item('first'), item('older')]
    const { app, read } = await fixture({
      open: async (root) => ({
        ...workspace(root),
        head,
        anchor: head,
        entries
      })
    })
    await app.open('project')
    expect(read().revision?.revision).toBe('first')

    head = 'second'
    entries = [item('second', ['first']), item('first'), item('older')]
    await app.open('project')
    expect(read().revision?.revision).toBe('second')

    await app.browse('older')
    expect(read().revision?.revision).toBe('older')

    head = 'third'
    entries = [item('third', ['second']), item('second', ['first']), item('first'), item('older')]
    await app.open('project')
    expect(read().workspace?.head).toBe('third')
    expect(read().workspace?.entries[0]?.revision).toBe('third')
    expect(read().revision?.revision).toBe('older')
  })

  it('retains the previous revision changes and patch while loading another revision, then swaps atomically', async () => {
    const secondChanges = deferred<NativeReaderChange[]>()
    const secondDiff = deferred<NativeReaderPatch>()
    const fileA: NativeReaderChange = { ...text, path: 'alpha.ini' }
    const fileB: NativeReaderChange = { ...text, path: 'beta.ini' }
    const { app, read } = await fixture({
      changes: async (_root, target) => (target === 'second' ? secondChanges.promise : [fileA]),
      diff: async (_root, target, path) =>
        target === 'second' ? secondDiff.promise : { path, binary: false, patch: 'patch-first' }
    })
    await app.open('project')
    expect(read().revision?.revision).toBe('first')
    expect(read().changesRevision?.revision).toBe('first')
    expect(read().patch?.patch).toBe('patch-first')

    const switching = app.browse('second')
    // 目标修订在历史中立即选中，但已展示的变更清单与补丁保留上一修订直到新修订就绪。
    expect(read().revision?.revision).toBe('second')
    expect(read().busy).toBe('changes')
    expect(read().changesRevision?.revision).toBe('first')
    expect(read().changes).toEqual([fileA])
    expect(read().patch?.patch).toBe('patch-first')

    secondChanges.resolve([fileB])
    await new Promise((resolve) => setTimeout(resolve, 0))
    // 变更清单已返回但首文件 diff 仍在途，仍保持上一修订快照避免左右面板分步闪烁。
    expect(read().busy).toBe('diff')
    expect(read().changesRevision?.revision).toBe('first')
    expect(read().patch?.patch).toBe('patch-first')

    secondDiff.resolve({ path: 'beta.ini', binary: false, patch: 'patch-second' })
    await switching
    expect(read().busy).toBeNull()
    expect(read().changesRevision?.revision).toBe('second')
    expect(read().changes).toEqual([fileB])
    expect(read().selection).toEqual(fileB)
    expect(read().patchSelection).toEqual(fileB)
    expect(read().patch?.patch).toBe('patch-second')
  })

  it('retains the previous file patch while loading another file and restores immediately if switched back', async () => {
    const slowDiff = deferred<NativeReaderPatch>()
    const fileA: NativeReaderChange = { ...text, path: 'alpha.ini' }
    const fileB: NativeReaderChange = { ...text, path: 'beta.ini' }
    const diff = mock(async (_root: string, _target: string, path: string) =>
      path === 'beta.ini' ? slowDiff.promise : { path, binary: false, patch: 'patch-alpha' }
    )
    const { app, read } = await fixture({
      changes: async () => [fileA, fileB],
      diff
    })
    await app.open('project')
    expect(read().patch?.patch).toBe('patch-alpha')
    expect(read().patchSelection?.path).toBe('alpha.ini')

    const selectingB = app.selectFile(fileB)
    expect(read().selection?.path).toBe('beta.ini')
    expect(read().busy).toBe('diff')
    expect(read().patchSelection?.path).toBe('alpha.ini')
    expect(read().patch?.patch).toBe('patch-alpha')

    // 加载未完成时切回原文件，应直接恢复旧补丁而无需重新请求。
    await app.selectFile(fileA)
    expect(read().selection?.path).toBe('alpha.ini')
    expect(read().busy).toBeNull()
    expect(read().patch?.patch).toBe('patch-alpha')
    expect(diff).toHaveBeenCalledTimes(2)

    slowDiff.resolve({ path: 'beta.ini', binary: false, patch: 'stale-beta' })
    await selectingB
    expect(read().selection?.path).toBe('alpha.ini')
    expect(read().patch?.patch).toBe('patch-alpha')
  })

  it('maps native failures to stable codes without returning demo content', async () => {
    const bind = async () => JSON.stringify({ Err: { code: 'reader_permission_denied', message: 'native details' } })
    const api = nativeReader({
      open: bind,
      history: bind,
      files: bind,
      diff: bind,
      preferences: bind,
      savePreferences: bind,
      changes: bind
    })
    await expect(api.open('repo', 100)).rejects.toMatchObject({ code: 'reader_permission_denied' })
  })

  it('reloads the active revision patch when diff-affecting desktop options change via configure', async () => {
    const diff = mock(
      async (_root: string, _target: string, path: string, _parent?: string, opts?: { contextLines?: number }) => ({
        path,
        binary: false,
        patch: `ctx=${opts?.contextLines ?? 3}`
      })
    )
    const { app, read } = await fixture({ changes: async () => [text], diff })
    await app.open('project')
    expect(read().patch?.patch).toBe('ctx=3')

    app.configure({
      desktop: {
        ...(read().prefs.desktop as NonNullable<NativeReaderPreferences['desktop']>),
        contextLines: 8
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(read().patch?.patch).toBe('ctx=8')
    expect(diff).toHaveBeenCalledTimes(2)
  })

  it('updates desktop layout preferences in memory immediately while debouncing disk persistence on resize', async () => {
    const save = mock(async () => null)
    const { app, read } = await fixture({ save })
    await app.open('project')
    const savesBefore = save.mock.calls.length

    app.resize({ desktop: { view: 'changes' } })
    expect(read().prefs.desktop?.view).toBe('changes')
    expect(save.mock.calls.length).toBe(savesBefore)

    app.resize({ desktop: { view: 'history' } })
    expect(read().prefs.desktop?.view).toBe('history')
    app.flushResize()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(save.mock.calls.length).toBe(savesBefore + 1)
    expect(read().prefs.desktop?.view).toBe('history')
  })
})
