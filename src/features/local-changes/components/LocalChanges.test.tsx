import { beforeEach, describe, expect, it } from 'bun:test'

import { renderToStaticMarkup } from 'react-dom/server'

import i18n from '../../../i18n'
import type { Branch, ChangeFile } from '../../../types'
import { LocalChanges } from './LocalChanges'

const files: ChangeFile[] = [
  {
    id: 'Content/Textures/Sky.png',
    path: 'Content/Textures',
    name: 'Sky.png',
    status: 'modified',
    staged: false,
    additions: 0,
    deletions: 0,
    contentClassification: { kind: 'binary', source: 'signature' }
  }
]

const branches: Branch[] = [
  {
    id: 'local:main',
    name: 'main',
    latest: 'target-revision',
    current: true
  },
  {
    id: 'local:feature',
    name: 'feature',
    latest: 'incoming-revision'
  }
]

describe('local changes tree toolbar', () => {
  beforeEach(async () => {
    // Bun 默认会让测试文件共享 i18n 单例；统一使用英文避免跨文件语言状态污染。
    await i18n.changeLanguage('en-US')
  })

  it('shows file-level conflict actions and disables the ordinary commit flow during a conflict session', () => {
    const noop = () => undefined
    const conflictFiles: ChangeFile[] = [
      {
        ...files[0],
        id: 'Content/Conflict.txt',
        path: 'Content',
        name: 'Conflict.txt',
        contentClassification: { kind: 'text', source: 'utf8' },
        staged: true,
        conflict: true,
        conflictUnresolved: true
      }
    ]
    const html = renderToStaticMarkup(
      <LocalChanges
        repositoryPath="E:/Repositories/demo"
        branches={branches}
        currentBranch="main"
        files={conflictFiles}
        conflictSession={{
          kind: 'merge',
          currentRevision: 'current-revision',
          stagedRevision: 'staged-revision',
          incomingRevision: 'incoming-revision'
        }}
        selectedIds={['file:Content/Conflict.txt']}
        busy={false}
        refreshing={false}
        refreshAvailable={true}
        onRefresh={noop}
        onSelectionChange={noop}
        onStageFiles={noop}
        onStageAll={noop}
        onCreateRevision={noop}
        onOpenFile={noop}
        onExternalDiff={noop}
        onRevealFile={noop}
        onFileHistory={noop}
        onDiscardFiles={noop}
        onIgnoreFiles={noop}
        onSavePatch={noop}
        onConflictAction={noop}
        onAbortConflict={noop}
        onNotify={noop}
      />
    )

    expect(html).toContain('Merge conflict')
    expect(html).toContain('Mark resolved')
    expect(html).toContain('Use current version')
    expect(html).toContain('Use incoming version')
    expect(html).toContain('Regenerate selected conflicts')
    expect(html).toContain('Abort conflict operation')
    expect(html).toContain('class="local-changes has-conflicts"')
    expect(html).not.toContain('change-file-row__delta')
  })

  it('keeps a link-only merge blocked until the last pin is resolved', () => {
    const noop = () => undefined
    const mine = { revision: 'aa11223344', branch: 'main', sourcePath: 'Art', flags: 0 }
    const render = (unresolved: boolean) =>
      renderToStaticMarkup(
        <LocalChanges
          repositoryPath="E:/Repositories/demo"
          repositoryIdentity="Arno <arno@example.com>"
          branches={branches}
          currentBranch="main"
          files={[]}
          conflictSession={{
            kind: 'merge',
            linkConflicts: unresolved
              ? [{ linkPath: 'Shared', mine, theirs: { ...mine, revision: 'bb88990011' } }]
              : [],
            currentRevision: 'current-revision',
            stagedRevision: 'staged-revision',
            incomingRevision: 'incoming-revision'
          }}
          selectedIds={[]}
          busy={false}
          refreshing={false}
          refreshAvailable={true}
          onRefresh={noop}
          onSelectionChange={noop}
          onStageFiles={noop}
          onStageAll={noop}
          onCreateRevision={noop}
          onOpenFile={noop}
          onExternalDiff={noop}
          onRevealFile={noop}
          onFileHistory={noop}
          onDiscardFiles={noop}
          onIgnoreFiles={noop}
          onSavePatch={noop}
          onConflictAction={noop}
          onAbortConflict={noop}
          onNotify={noop}
        />
      )
    const open = render(true)
    expect(open).toContain('Link conflict · Shared')
    expect(open).toContain('Use current version · aa112233')
    expect(open).toContain('Use incoming version · bb889900')
    expect(open).not.toContain('Mark resolved')
    expect(open).not.toContain('<button type="button">Commit</button>')
    expect(render(false)).toContain('<button type="button">Commit</button>')
  })

  it('provides a default message and enables the final revision after all conflicts are resolved', () => {
    const noop = () => undefined
    const resolvedFiles: ChangeFile[] = [
      {
        ...files[0],
        id: 'Content/Conflict.txt',
        path: 'Content',
        name: 'Conflict.txt',
        contentClassification: { kind: 'text', source: 'utf8' },
        staged: true,
        conflict: true,
        conflictUnresolved: false
      }
    ]
    const html = renderToStaticMarkup(
      <LocalChanges
        repositoryPath="E:/Repositories/demo"
        repositoryIdentity="Arno <arno@example.com>"
        branches={branches}
        currentBranch="main"
        files={resolvedFiles}
        conflictSession={{
          kind: 'merge',
          currentRevision: 'current-revision',
          stagedRevision: 'staged-revision',
          incomingRevision: 'incoming-revision'
        }}
        selectedIds={['file:Content/Conflict.txt']}
        busy={false}
        refreshing={false}
        refreshAvailable={true}
        onRefresh={noop}
        onSelectionChange={noop}
        onStageFiles={noop}
        onStageAll={noop}
        onCreateRevision={noop}
        onOpenFile={noop}
        onExternalDiff={noop}
        onRevealFile={noop}
        onFileHistory={noop}
        onDiscardFiles={noop}
        onIgnoreFiles={noop}
        onSavePatch={noop}
        onConflictAction={noop}
        onAbortConflict={noop}
        onNotify={noop}
      />
    )

    expect(html).toContain('<textarea')
    expect(html).toContain('Resolve conflicts from merging feature into main</textarea>')
    expect(html).toContain('<button type="button">Commit</button>')
  })

  it('includes the source revision and target branch in the cherry-pick conflict message', () => {
    const noop = () => undefined
    const resolvedFiles: ChangeFile[] = [
      {
        ...files[0],
        id: 'Content/Conflict.txt',
        path: 'Content',
        name: 'Conflict.txt',
        contentClassification: { kind: 'text', source: 'utf8' },
        staged: true,
        conflict: true,
        conflictUnresolved: false
      }
    ]
    const html = renderToStaticMarkup(
      <LocalChanges
        repositoryPath="E:/Repositories/demo"
        repositoryIdentity="Arno <arno@example.com>"
        branches={branches}
        currentBranch="main"
        files={resolvedFiles}
        conflictSession={{
          kind: 'cherryPick',
          currentRevision: 'current-revision',
          stagedRevision: 'staged-revision',
          incomingRevision: 'incoming-revision'
        }}
        selectedIds={['file:Content/Conflict.txt']}
        busy={false}
        refreshing={false}
        refreshAvailable={true}
        onRefresh={noop}
        onSelectionChange={noop}
        onStageFiles={noop}
        onStageAll={noop}
        onCreateRevision={noop}
        onOpenFile={noop}
        onExternalDiff={noop}
        onRevealFile={noop}
        onFileHistory={noop}
        onDiscardFiles={noop}
        onIgnoreFiles={noop}
        onSavePatch={noop}
        onConflictAction={noop}
        onAbortConflict={noop}
        onNotify={noop}
      />
    )

    expect(html).toContain('Resolve conflicts from cherry-picking revision incoming onto main</textarea>')
    expect(html).toContain('<button type="button">Commit</button>')
  })

  it('renders a controlled commit message draft and respects an explicit empty override during conflicts', () => {
    const noop = () => undefined
    const stagedFiles: ChangeFile[] = [{ ...files[0], staged: true }]
    const draftHtml = renderToStaticMarkup(
      <LocalChanges
        repositoryPath="E:/Repositories/demo"
        repositoryIdentity="Arno <arno@example.com>"
        branches={branches}
        currentBranch="main"
        files={stagedFiles}
        conflictSession={null}
        selectedIds={[]}
        busy={false}
        refreshing={false}
        refreshAvailable={true}
        commitMessageDraft={{ message: 'keep this draft across tabs', overridden: true }}
        onCommitMessageDraftChange={noop}
        onRefresh={noop}
        onSelectionChange={noop}
        onStageFiles={noop}
        onStageAll={noop}
        onCreateRevision={noop}
        onOpenFile={noop}
        onExternalDiff={noop}
        onRevealFile={noop}
        onFileHistory={noop}
        onDiscardFiles={noop}
        onIgnoreFiles={noop}
        onSavePatch={noop}
        onConflictAction={noop}
        onAbortConflict={noop}
        onNotify={noop}
      />
    )
    expect(draftHtml).toContain('keep this draft across tabs</textarea>')
    expect(draftHtml).toContain('<button type="button">Commit</button>')

    const resolvedFiles: ChangeFile[] = [
      {
        ...files[0],
        id: 'Content/Conflict.txt',
        path: 'Content',
        name: 'Conflict.txt',
        contentClassification: { kind: 'text', source: 'utf8' },
        staged: true,
        conflict: true,
        conflictUnresolved: false
      }
    ]
    const clearedConflictHtml = renderToStaticMarkup(
      <LocalChanges
        repositoryPath="E:/Repositories/demo"
        repositoryIdentity="Arno <arno@example.com>"
        branches={branches}
        currentBranch="main"
        files={resolvedFiles}
        conflictSession={{
          kind: 'merge',
          currentRevision: 'current-revision',
          stagedRevision: 'staged-revision',
          incomingRevision: 'incoming-revision'
        }}
        selectedIds={['file:Content/Conflict.txt']}
        busy={false}
        refreshing={false}
        refreshAvailable={true}
        commitMessageDraft={{ message: '', overridden: true }}
        onCommitMessageDraftChange={noop}
        onRefresh={noop}
        onSelectionChange={noop}
        onStageFiles={noop}
        onStageAll={noop}
        onCreateRevision={noop}
        onOpenFile={noop}
        onExternalDiff={noop}
        onRevealFile={noop}
        onFileHistory={noop}
        onDiscardFiles={noop}
        onIgnoreFiles={noop}
        onSavePatch={noop}
        onConflictAction={noop}
        onAbortConflict={noop}
        onNotify={noop}
      />
    )
    expect(clearedConflictHtml).not.toContain('Resolve conflicts from merging feature into main')
  })
})
