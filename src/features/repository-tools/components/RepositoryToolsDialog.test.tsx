import { beforeEach, describe, expect, it } from 'bun:test'

import { renderToStaticMarkup } from 'react-dom/server'

import i18n from '../../../i18n'
import type { RepositoryToolsDialogProps } from '../types'
import { RepositoryToolsDialog } from './RepositoryToolsDialog'

function createDialogProps(overrides: Partial<RepositoryToolsDialogProps> = {}): RepositoryToolsDialogProps {
  return {
    tab: 'configuration',
    repository: {
      id: 'repository-id',
      name: 'project',
      branch: 'main',
      revision: 'revision-id',
      path: 'E:\\Project\\project',
      ahead: 0,
      behind: 0,
      online: true,
      remoteState: 'online',
      color: '#78a4ff',
      serverUrl: 'lore://server:41337',
      remoteUrl: 'lore://server:41337',
      conflictCount: 0,
      unresolvedConflictCount: 0
    },
    defaultIdentity: '',
    layers: [],
    links: [],
    loading: false,
    compositionAvailable: true,
    publishAvailable: true,
    connectedRemoteName: 'existing-project',
    publishAuthIdentities: [
      {
        authUrl: 'https://auth.example.com',
        resource: 'lore://server:41337',
        userId: 'user-1',
        displayName: 'Arno',
        authorizedDomains: ['server']
      }
    ],
    repositoryView: null,
    onTabChange: () => undefined,
    onRefresh: () => undefined,
    onSaveConfiguration: () => undefined,
    onPublish: () => undefined,
    onPushCurrentBranch: () => undefined,
    onPreviewView: async () => {
      throw new Error('unused')
    },
    onApplyView: async () => false,
    onAddLayer: async () => false,
    onRemoveLayer: async () => false,
    onAddLink: async () => false,
    onUpdateLink: async () => false,
    onRemoveLink: async () => false,
    onVerify: () => undefined,
    onCollectGarbage: () => undefined,
    onClose: () => undefined,
    ...overrides
  }
}

describe('RepositoryToolsDialog publishing account', () => {
  beforeEach(async () => {
    // 固定语言后断言发布表单文案，避免共享 i18n 实例受其他测试执行顺序影响。
    await i18n.changeLanguage('zh-CN')
  })

  it('shows signed-in accounts and an explicit unauthenticated publishing option', () => {
    const props = createDialogProps()

    const html = renderToStaticMarkup(<RepositoryToolsDialog {...props} />)

    expect(html).toContain('发布账户（可选）')
    expect(html).toContain('不使用账户')
    expect(html).toContain('Arno · https://auth.example.com')
    expect(html).toContain('value="existing-project"')
  })

  it('keeps the dialog close action available while a repository operation is busy', () => {
    const html = renderToStaticMarkup(<RepositoryToolsDialog {...createDialogProps({ loading: true })} />)
    const closeButton = html.match(/<button[^>]+aria-label="关闭仓库设置"[^>]*>/)?.[0]

    expect(closeButton).toBeTruthy()
    expect(closeButton).not.toContain('disabled')
  })

  it('selects only the account bound to the exact native workspace path', () => {
    const paths = ['/workspace/Repo', '/workspace/repo', '/workspace/Repo ', '/workspace/A\\B', '/workspace/A/B']
    const baseProps = createDialogProps()
    const authAccountBindings = paths.map((repositoryPath, index) => ({
      repositoryPath,
      authUrl: 'https://auth.example.com',
      userId: `user-${index}`
    }))
    const publishAuthIdentities = authAccountBindings.map(({ authUrl, userId }) => ({
      ...baseProps.publishAuthIdentities![0],
      authUrl,
      userId
    }))

    paths.forEach((path, index) => {
      const html = renderToStaticMarkup(
        <RepositoryToolsDialog
          {...baseProps}
          repository={{ ...baseProps.repository, path }}
          authAccountBindings={authAccountBindings}
          publishAuthIdentities={publishAuthIdentities}
        />
      )
      const selectedAccount = html.match(/<option[^>]*value="(user-\d+)"[^>]*selected=""[^>]*>/)?.[1]

      expect(selectedAccount).toBe(`user-${index}`)
    })
  })

  it('shows the remote repository rename section only when a remote URL and rename handler are present', () => {
    const withRemote = renderToStaticMarkup(
      <RepositoryToolsDialog {...createDialogProps({ onRenameRepository: async () => true })} />
    )
    expect(withRemote).toContain('重命名远端仓库')
    expect(withRemote).toContain('新的远端仓库名称')

    const localOnly = renderToStaticMarkup(
      <RepositoryToolsDialog
        {...createDialogProps({
          repository: { ...createDialogProps().repository, remoteUrl: undefined },
          onRenameRepository: async () => true
        })}
      />
    )
    expect(localOnly).not.toContain('重命名远端仓库')
  })
})
