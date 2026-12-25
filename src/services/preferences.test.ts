import { describe, expect, it } from 'bun:test'

import type { DiffPreferences, InspectorTab } from '../types'
import { DEFAULT_CLIENT_PREFERENCES, getClientPreferences, updateClientPreferences } from './preferences'

describe('client preferences stored on disk', () => {
  it('stores repository tabs and the last active repository in one session snapshot', () => {
    updateClientPreferences({
      repositoryPaths: ['E:\\A', 'E:\\B'],
      activeRepositoryPath: 'E:\\A'
    })

    expect(getClientPreferences()).toMatchObject({
      repositoryPaths: ['E:\\A', 'E:\\B'],
      activeRepositoryPath: 'E:\\A'
    })
  })

  it('opens Changes for the retired Overview preference and preserves File Tree', () => {
    updateClientPreferences({ inspectorTab: 'tree' })
    expect(getClientPreferences().inspectorTab).toBe('tree')
    // Preferences saved by older clients can still contain this value.
    updateClientPreferences({ inspectorTab: 'overview' as InspectorTab })
    expect(getClientPreferences().inspectorTab).toBe('changes')
  })

  it('persists the pinned branch sidebar independently from layout resets', () => {
    expect(DEFAULT_CLIENT_PREFERENCES.branchSidebarVisible).toBe(false)
    const layout = { sidebarWidth: 275, inspectorWidth: 520 }
    updateClientPreferences({ branchSidebarVisible: true, workspaceLayout: { ...layout, primaryWidth: 470 } })
    updateClientPreferences({ workspaceLayout: layout })
    expect(getClientPreferences().branchSidebarVisible).toBe(true)
    expect(getClientPreferences().workspaceLayout).toEqual(layout)
    updateClientPreferences({
      branchSidebarVisible: false,
      workspaceLayout: DEFAULT_CLIENT_PREFERENCES.workspaceLayout
    })
    expect(getClientPreferences().branchSidebarVisible).toBe(false)
  })

  it('covers all interface state previously persisted in separate stores', () => {
    expect(DEFAULT_CLIENT_PREFERENCES).toMatchObject({
      theme: 'system',
      language: 'zh-CN',
      automaticallyCheckForUpdates: true,
      defaultIdentity: '',
      workspaceLayout: {
        sidebarWidth: 224,
        inspectorWidth: 520
      },
      inspectorTab: 'changes',
      localChangesView: 'tree',
      localChangesCommitMessageHeight: 48,
      localChangesStagedView: 'tree',
      localChangesCollapsedDirectories: [],
      localChangesDiffVisible: true,
      localChangesPushAfterCommit: true,
      revisionChangesView: 'tree',
      revisionChangesDiffVisible: true,
      binaryDiffVisible: true,
      binaryPreviewLimitMib: 20,
      revisionHistoryLaneMode: 'flat',
      revisionHistoryShowAuthor: true,
      revisionHistoryShowTime: true,
      diff: {
        contextLines: 3,
        diffStyle: 'unified',
        expandFullFile: false,
        ignoreWhitespaceEol: false,
        ignoreWhitespaceInline: false,
        darkColorScheme: 'lore-diff-dark',
        lightColorScheme: 'lore-diff-light'
      },
      externalDiffTools: expect.arrayContaining([
        expect.objectContaining({ kind: 'vscode', executable: 'code' }),
        expect.objectContaining({
          kind: 'beyondCompare',
          executable: 'BCompare'
        })
      ]),
      externalMergeTools: expect.arrayContaining([
        expect.objectContaining({
          kind: 'p4merge',
          arguments: expect.arrayContaining(['{merged}'])
        })
      ]),
      repositoryTabCustomizations: []
    })
  })

  it('preserves independent section views and per-repository collapse state across other updates', () => {
    const localChangesCollapsedDirectories = [
      { repositoryPath: 'E:\\A', unstaged: ['Content/Maps'], staged: ['Content/Textures'] },
      { repositoryPath: 'E:\\B', unstaged: [], staged: ['Source'] }
    ]
    updateClientPreferences({
      localChangesView: 'flat',
      localChangesStagedView: 'tree',
      localChangesCollapsedDirectories
    })
    updateClientPreferences({ localChangesCommitMessageHeight: 548 })
    expect(getClientPreferences()).toMatchObject({
      localChangesView: 'flat',
      localChangesStagedView: 'tree',
      localChangesCommitMessageHeight: 548,
      localChangesCollapsedDirectories
    })
    updateClientPreferences({
      localChangesView: 'tree',
      localChangesCollapsedDirectories: [],
      localChangesCommitMessageHeight: 48
    })
  })

  it('stores the default commit identity with the remaining preferences', () => {
    updateClientPreferences({ defaultIdentity: 'yourname@example.com' })

    expect(getClientPreferences().defaultIdentity).toBe('yourname@example.com')
  })

  it('stores only redacted repository account references and deduplicates paths', () => {
    updateClientPreferences({
      authAccountBindings: [
        {
          repositoryPath: 'E:\\Worlds\\Lore',
          authUrl: 'https://auth.example.com',
          userId: 'user-1'
        },
        {
          repositoryPath: 'E:\\Worlds\\Lore',
          authUrl: 'https://other.example.com',
          userId: 'user-2'
        }
      ]
    })

    expect(getClientPreferences().authAccountBindings).toEqual([
      {
        repositoryPath: 'E:\\Worlds\\Lore',
        authUrl: 'https://auth.example.com',
        userId: 'user-1'
      }
    ])
    updateClientPreferences({ authAccountBindings: [] })
  })

  it('stores a structured external diff tool without a shell command string', () => {
    updateClientPreferences({
      externalDiffTools: [
        {
          id: 'diff-studio',
          kind: 'custom',
          name: 'Studio Diff',
          executable: 'E:\\Tools\\Studio Diff.exe',
          arguments: ['--left', '{before}', '--right', '{after}'],
          primary: true
        }
      ]
    })

    expect(getClientPreferences().externalDiffTools).toEqual([
      {
        id: 'diff-studio',
        kind: 'custom',
        name: 'Studio Diff',
        executable: 'E:\\Tools\\Studio Diff.exe',
        arguments: ['--left', '{before}', '--right', '{after}'],
        primary: true
      }
    ])
  })

  it('stores the application language and accepts only supported locales', () => {
    updateClientPreferences({ language: 'en-US' })
    expect(getClientPreferences().language).toBe('en-US')

    updateClientPreferences({ language: 'zh-CN' })
    expect(getClientPreferences().language).toBe('zh-CN')
  })

  it('enables automatic update checks by default and persists the opt-out', () => {
    expect(DEFAULT_CLIENT_PREFERENCES.automaticallyCheckForUpdates).toBe(true)

    updateClientPreferences({ automaticallyCheckForUpdates: false })
    expect(getClientPreferences().automaticallyCheckForUpdates).toBe(false)

    updateClientPreferences({ automaticallyCheckForUpdates: true })
    expect(getClientPreferences().automaticallyCheckForUpdates).toBe(true)
  })

  it('deduplicates canonical Windows repository paths from the native boundary', () => {
    updateClientPreferences({
      repositoryPaths: ['E:\\Worlds\\Lore', 'E:\\Worlds\\Lore'],
      activeRepositoryPath: 'E:\\Worlds\\Lore'
    })

    expect(getClientPreferences()).toMatchObject({
      repositoryPaths: ['E:\\Worlds\\Lore'],
      activeRepositoryPath: 'E:\\Worlds\\Lore'
    })
  })

  it('persists safe repository presentation values by normalized path', () => {
    updateClientPreferences({
      repositoryTabCustomizations: [
        {
          repositoryPath: 'E:\\Worlds\\Lore',
          name: '  Environment\r\n',
          color: '#e47a3f',
          icon: 'gamepad'
        },
        {
          repositoryPath: 'E:\\Worlds\\Lore',
          name: 'Duplicate',
          color: '#d87568'
        },
        {
          repositoryPath: 'E:\\Invalid',
          color: 'hotpink',
          icon: 'unknown' as 'gamepad'
        }
      ]
    })

    expect(getClientPreferences().repositoryTabCustomizations).toEqual([
      {
        repositoryPath: 'E:\\Worlds\\Lore',
        name: 'Environment',
        color: '#e47a3f',
        icon: 'gamepad'
      }
    ])

    updateClientPreferences({ repositoryTabCustomizations: [] })
  })

  it('falls back to default layout preferences when the disk file lacks them', () => {
    // 旧版本偏好文件没有 diffStyle / expandFullFile；normalize 必须回退默认
    // unified 布局与关闭展开，不能把缺失字段当成 undefined 写回 UI。
    // 类型断言模拟磁盘上缺少新字段的旧数据，normalize 仍会补齐默认值。
    updateClientPreferences({
      diff: {
        contextLines: 5,
        ignoreWhitespaceEol: false,
        ignoreWhitespaceInline: false
      } as DiffPreferences
    })

    expect(getClientPreferences().diff).toEqual({
      contextLines: 5,
      diffStyle: 'unified',
      expandFullFile: false,
      ignoreWhitespaceEol: false,
      ignoreWhitespaceInline: false,
      darkColorScheme: 'lore-diff-dark',
      lightColorScheme: 'lore-diff-light'
    })
  })

  it('persists and bounds shared Diff preferences', () => {
    updateClientPreferences({
      diff: {
        contextLines: 999,
        diffStyle: 'split',
        expandFullFile: true,
        ignoreWhitespaceEol: true,
        ignoreWhitespaceInline: true,
        darkColorScheme: 'one-dark-pro',
        lightColorScheme: 'one-light'
      }
    })

    expect(getClientPreferences().diff).toEqual({
      contextLines: 100,
      diffStyle: 'split',
      expandFullFile: true,
      ignoreWhitespaceEol: true,
      ignoreWhitespaceInline: true,
      darkColorScheme: 'one-dark-pro',
      lightColorScheme: 'one-light'
    })
  })

  it('preserves Diff preference identity across layout-only updates', () => {
    const before = getClientPreferences()

    updateClientPreferences({
      revisionChangesBrowserWidth: before.revisionChangesBrowserWidth + 1
    })

    const after = getClientPreferences()
    expect(after.revisionChangesBrowserWidth).toBe(before.revisionChangesBrowserWidth + 1)
    // React effect 以对象身份判断依赖；无关布局更新不得伪装成 Diff 参数变化。
    expect(after.diff).toBe(before.diff)
  })

  it('replaces Diff preference identity when a Diff value changes', () => {
    const before = getClientPreferences()

    updateClientPreferences({
      diff: {
        ...before.diff,
        ignoreWhitespaceEol: !before.diff.ignoreWhitespaceEol
      }
    })

    const after = getClientPreferences()
    expect(after.diff).not.toBe(before.diff)
    expect(after.diff.ignoreWhitespaceEol).toBe(!before.diff.ignoreWhitespaceEol)
  })

  it('persists the two Diff panel visibility preferences independently', () => {
    updateClientPreferences({
      localChangesDiffVisible: false,
      revisionChangesDiffVisible: true
    })

    expect(getClientPreferences()).toMatchObject({
      localChangesDiffVisible: false,
      revisionChangesDiffVisible: true
    })

    updateClientPreferences({
      revisionChangesDiffVisible: false
    })

    expect(getClientPreferences()).toMatchObject({
      localChangesDiffVisible: false,
      revisionChangesDiffVisible: false
    })
  })

  it('shows binary Diff by default and persists its visibility independently', () => {
    expect(DEFAULT_CLIENT_PREFERENCES.binaryDiffVisible).toBe(true)

    updateClientPreferences({ binaryDiffVisible: false })
    expect(getClientPreferences().binaryDiffVisible).toBe(false)

    updateClientPreferences({ binaryDiffVisible: true })
    expect(getClientPreferences().binaryDiffVisible).toBe(true)
  })

  it('persists and bounds the binary preview size limit in MiB', () => {
    expect(DEFAULT_CLIENT_PREFERENCES.binaryPreviewLimitMib).toBe(20)

    // 两位小数精度保留，0.01 MiB 的区间缩略图调试场景可保存。
    updateClientPreferences({ binaryPreviewLimitMib: 64.44 })
    expect(getClientPreferences().binaryPreviewLimitMib).toBe(64.44)

    updateClientPreferences({ binaryPreviewLimitMib: 0.01 })
    expect(getClientPreferences().binaryPreviewLimitMib).toBe(0.01)

    // 超出两位小数的输入裁剪到两位小数。
    updateClientPreferences({ binaryPreviewLimitMib: 0.125 })
    expect(getClientPreferences().binaryPreviewLimitMib).toBe(0.13)

    updateClientPreferences({ binaryPreviewLimitMib: 0 })
    expect(getClientPreferences().binaryPreviewLimitMib).toBe(0.01)

    updateClientPreferences({ binaryPreviewLimitMib: 2048 })
    expect(getClientPreferences().binaryPreviewLimitMib).toBe(2048)

    updateClientPreferences({ binaryPreviewLimitMib: 20 })
  })

  it('uses flat mode by default, persists topology mode, and rejects unknown modes', () => {
    expect(DEFAULT_CLIENT_PREFERENCES.revisionHistoryLaneMode).toBe('flat')

    updateClientPreferences({ revisionHistoryLaneMode: 'topology' })
    expect(getClientPreferences().revisionHistoryLaneMode).toBe('topology')

    updateClientPreferences({
      revisionHistoryLaneMode: 'unsupported' as typeof DEFAULT_CLIENT_PREFERENCES.revisionHistoryLaneMode
    })
    expect(getClientPreferences().revisionHistoryLaneMode).toBe('flat')

    updateClientPreferences({ revisionHistoryShowAuthor: false, revisionHistoryShowTime: false })
    expect(getClientPreferences().revisionHistoryShowAuthor).toBe(false)
    expect(getClientPreferences().revisionHistoryShowTime).toBe(false)
  })
  it('keeps native workspace identities distinct in persisted tabs, accounts, and customizations', () => {
    const paths = ['/workspace/Repo', '/workspace/repo', '/workspace/Repo ', '/workspace/A\\B', '/workspace/A/B']
    updateClientPreferences({
      repositoryPaths: paths,
      activeRepositoryPath: paths[2],
      authAccountBindings: paths.map((repositoryPath, index) => ({
        repositoryPath,
        authUrl: 'https://auth.example.com',
        userId: `user-${index}`
      })),
      repositoryTabCustomizations: paths.map((repositoryPath, index) => ({
        repositoryPath,
        name: `Workspace ${index}`
      }))
    })
    const preferences = getClientPreferences()
    expect(preferences.repositoryPaths).toEqual(paths)
    expect(preferences.activeRepositoryPath).toBe(paths[2])
    expect(preferences.authAccountBindings.map((binding) => binding.repositoryPath)).toEqual(paths)
    expect(preferences.repositoryTabCustomizations.map((customization) => customization.repositoryPath)).toEqual(paths)
    updateClientPreferences({
      repositoryPaths: [],
      activeRepositoryPath: null,
      authAccountBindings: [],
      repositoryTabCustomizations: []
    })
  })

  it('persists optional primary column width when valid and omits invalid values', () => {
    updateClientPreferences({
      workspaceLayout: { sidebarWidth: 244, inspectorWidth: 520, primaryWidth: 684.4 }
    })
    expect(getClientPreferences().workspaceLayout).toEqual({
      sidebarWidth: 244,
      inspectorWidth: 520,
      primaryWidth: 684
    })

    updateClientPreferences({
      workspaceLayout: { sidebarWidth: 244, inspectorWidth: 520, primaryWidth: 100 }
    })
    expect(getClientPreferences().workspaceLayout).toEqual({
      sidebarWidth: 244,
      inspectorWidth: 520
    })
  })
})
