import { platform } from 'os'

import { test, open, expect } from 'nsh/test'

// 使用与主客户端相同的仓库样例验证原生布局。这里只检查实际控件与边界，不比较文本栅格化产生的抗锯齿像素。
for (const width of [1280, 1920]) {
  test('aligns the native view menu and workspace boundaries at ' + width, async () => {
    const height = width === 1280 ? 720 : 1080
    const app = await open('./fixtures/Parity.tsx', { width, height })
    await app.waitFor('id:history')
    if (width === 1920) await app.press('id:theme')
    expect(app.layout('id:titlebar')?.height).toBe(30)
    expect(app.layout('id:toolbar')?.height).toBe(46)
    expect(app.layout('id:view-tabs')?.height).toBe(36)
    expect(app.layout('id:statusbar')?.height).toBe(25)
    expect(app.count('id:pinned-references')).toBe(0)
    expect(app.count('id:about')).toBe(0)
    expect(app.count('id:commands')).toBe(0)
    await app.press('id:menu-view')
    await app.waitFor('id:sidebar')
    expect(app.count('id:toggle-theme')).toBe(0)
    expect(app.count('id:window-minimize')).toBe(0)
    expect(app.count('id:window-maximize')).toBe(0)
    expect(app.texts().join(' ')).toContain(platform() === 'darwin' ? '⌘P' : 'Ctrl+P')
    const menu = app.layout('id:popup-view')
    expect(menu?.width).toBe(224)
    expect(menu?.height).toBe(111)
    expect(menu?.x).toBe(app.layout('id:menu-view')?.x)
    await app.press('id:sidebar')
    await app.waitFor('id:pinned-references')
    expect(app.count('id:current-branch')).toBe(0)
    const x = app.layout('id:detail-panel')!.x
    expect(Math.abs(x - (width === 1280 ? 741 : 969))).toBeLessThan(3)
    for (const tab of ['browse', 'changes', 'history']) {
      await app.press('id:view-' + tab)
      await app.waitFor('id:detail-panel')
      expect(app.layout('id:detail-panel')?.x).toBe(x)
      expect(app.count('id:pinned-references')).toBe(1)
      expect(app.count('id:current-branch')).toBe(0)
    }
    await app.press('id:all-branches')
    await app.waitFor('id:view-allBranches')
    await app.press('id:all-tags')
    await app.waitFor('id:tag-table')
    await app.press('id:view-history')
    expect(app.count('id:view-allTags')).toBe(0)
    await app.press('id:menu-view')
    await app.keyboard.press('Escape')
    expect(app.count('id:popup-view')).toBe(0)
  })
}

test('switches between anchored pickers and toggles the pinned tree', async () => {
  const app = await open('./fixtures/Pointer.tsx', { width: 1280, height: 720 })
  await app.waitFor('id:current-branch')
  for (let i = 0; i < 3; i++) {
    await app.press('id:switch-repository')
    await app.waitFor('id:project-filter')
    await app.press('id:current-branch')
    await app.waitFor('id:picker-tags')
    await app.wait(150)
    await app.press('id:picker-tags')
    await app.waitFor('id:picker-add')
    expect(app.count('id:project-filter')).toBe(0)
  }
  await app.press('id:picker-pin')
  await app.press('id:sidebar-pin')
  await app.waitFor('id:current-branch')
})

test('dismisses search and the command palette from the focused keyboard', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720, platform: 'windows' })
  await app.waitFor('id:history')
  await app.press('id:menu-view')
  await app.waitFor('id:palette')
  await app.press('id:palette')
  await app.type('id:query', '维护')
  expect(app.texts().join(' ')).toContain('维护与诊断')
  await app.keyboard.press('Escape')
  await app.waitUntil(() => app.count('id:query') === 0)
  await app.press('id:search')
  await app.waitFor('id:query')
  await app.keyboard.press('Escape')
  await app.waitUntil(() => app.count('id:query') === 0)
})

test('expands workspace folders lazily and keeps the preview when a parent is collapsed', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720 })
  await app.waitFor('id:view-browse')
  await app.press('id:view-browse')
  await app.waitFor('id:entry-Config')
  expect(app.count('id:entry-Config/World')).toBe(0)
  for (const part of ['Config', 'Config/World', 'Config/World/StreamingBudget.ini']) {
    await app.waitFor('id:entry-' + part)
    await app.press('id:entry-' + part)
  }
  await app.waitFor('id:show-change')
  await app.press('id:file-menu')
  await app.waitFor('id:object-menu')
  expect(app.count('id:dialog-body')).toBe(0)
  await app.keyboard.press('Escape')
  expect(app.count('id:object-menu')).toBe(0)
  await app.press('id:entry-Config')
  await app.waitFor('id:show-change')
  expect(app.count('id:entry-Config/World')).toBe(0)
  await app.press('id:show-change')
  await app.waitFor('id:commit-message')
  await app.waitFor('id:text-diff')
  await app.type('id:commit-message', 'keep draft across tabs')
  await app.press('id:view-history')
  await app.waitFor('id:history')
  await app.press('id:view-changes')
  await app.waitFor('id:commit-message')
  expect(app.value('id:commit-message')).toBe('keep draft across tabs')
})

test('closes each picker on a repeated trigger or outside press without changing the workspace', async () => {
  // 此用例只发送指针操作。对话框内的真实键盘和失焦由上面的独立窗口用例验证。
  const app = await open('./fixtures/Pointer.tsx', { width: 1280, height: 720 })
  await app.waitFor('id:current-branch')
  for (const [id, popup] of [
    ['switch-repository', 'project-filter'],
    ['current-branch', 'picker-tags']
  ] as const) {
    await app.press('id:' + id)
    await app.waitFor('id:' + popup)
    await app.press('id:' + id)
    expect(app.count('id:' + popup)).toBe(0)
    await app.press('id:' + id)
    await app.waitFor('id:' + popup)
    // 右侧检查器始终位于两个下拉的外部，变更导航本身可能被分支面板遮住。
    await app.press('id:tab-changes')
    expect(app.count('id:' + popup)).toBe(0)
  }
  await app.waitFor('id:text-diff')
})

test('restores repository tab context actions and persists its display color', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720, platform: 'windows' })
  await app.waitFor('id:current-branch')
  // 直接右击顶部「当前仓库」按钮也应打开相同的项目右键菜单。
  await app.rightClick('id:switch-repository')
  await app.waitFor('id:repository-tab-menu')
  expect(app.count('id:tab-close')).toBe(1)
  expect(app.count('id:tab-close-others')).toBe(1)
  expect(app.count('id:tab-rename')).toBe(1)
  expect(app.count('id:repository-tab-color-grid')).toBe(1)
  expect(app.count('id:repository-tab-icon-grid')).toBe(1)
  await app.keyboard.press('Escape')
  expect(app.count('id:repository-tab-menu')).toBe(0)

  await app.press('id:switch-repository')
  await app.waitFor('id:repo-meridian-world')
  await app.rightClick('id:repo-meridian-world')
  await app.waitFor('id:repository-tab-menu')
  expect(app.count('id:tab-close')).toBe(1)
  expect(app.count('id:tab-close-others')).toBe(1)
  expect(app.count('id:tab-rename')).toBe(1)
  const menu = app.layout('id:repository-tab-menu')!
  const colorGrid = app.layout('id:repository-tab-color-grid')!
  const iconGrid = app.layout('id:repository-tab-icon-grid')!
  // 5×5 颜色矩阵（5*18 + 4*8 = 122）与 4×4 图标矩阵（4*30 + 3*6 = 138）均须在菜单内水平居中。
  expect(Math.round(colorGrid.width)).toBe(122)
  expect(Math.round(colorGrid.height)).toBe(122)
  expect(Math.abs(colorGrid.x + colorGrid.width / 2 - (menu.x + menu.width / 2))).toBeLessThanOrEqual(1.5)
  expect(Math.round(iconGrid.width)).toBe(138)
  expect(Math.round(iconGrid.height)).toBe(130)
  expect(Math.abs(iconGrid.x + iconGrid.width / 2 - (menu.x + menu.width / 2))).toBeLessThanOrEqual(1.5)
  const iconButton = app.layout('id:repository-tab-icon-code')!
  const iconGlyph = app.layout('id:repository-tab-icon-glyph-code')!
  expect(Math.abs(iconGlyph.x + iconGlyph.width / 2 - (iconButton.x + iconButton.width / 2))).toBeLessThanOrEqual(1)
  expect(Math.abs(iconGlyph.y + iconGlyph.height / 2 - (iconButton.y + iconButton.height / 2))).toBeLessThanOrEqual(1)
  expect(app.count('id:repository-tab-icon-code')).toBe(1)
  await app.press('id:repository-tab-icon-code')
  expect(app.count('id:repository-tab-menu')).toBe(0)
})
test('hides the inspector and restores the selected patch and diff layout', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720 })
  await app.waitFor('id:diff-split')
  await app.press('id:diff-split')
  await app.waitFor('id:text-diff')
  await app.press('id:toggle-inspector')
  expect(app.count('id:detail-panel')).toBe(0)
  await app.press('id:toggle-inspector')
  await app.waitFor('id:text-diff')
  await app.press('id:columns')
  await app.waitFor('id:column-menu')
  const columnMenuText = app.texts('id:column-menu').join(' ')
  expect(columnMenuText).toContain('显示列')
  expect(columnMenuText).toContain('修订轨道')
  await app.press('id:topology-history')
  await app.press('id:column-author')
  await app.waitFor('id:history-heading')
  expect(app.texts('id:history-heading')).not.toContain('作者')
})

test('closes command and settings dialogs when the backdrop is pressed', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720 })
  await app.waitFor('id:history')
  await app.press('id:menu-view')
  await app.waitFor('id:palette')
  await app.press('id:palette')
  await app.waitFor('id:query')
  await app.press('id:dialog-dismiss-surface', { position: { x: 5, y: 5 } })
  expect(app.count('id:query')).toBe(0)
  await app.press('id:settings')
  await app.waitFor('id:settings-general')
  await app.press('id:dialog-dismiss-surface', { position: { x: 5, y: 5 } })
  expect(app.count('id:settings-general')).toBe(0)
})

test('matches Tauri file context menus for revision files and local changes', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720, platform: 'windows' })
  await app.waitFor('id:text-diff')
  await app.rightClick('id:file-Config/World/StreamingBudget.ini')
  await app.waitFor('id:object-menu')
  // Revision 文件菜单只包含 Tauri RevisionFileContextMenu 定义的动作，不混入锁/依赖/补丁导出。
  expect(app.count('id:object-open-change')).toBe(1)
  expect(app.count('id:object-tree')).toBe(1)
  expect(app.count('id:object-reveal')).toBe(1)
  expect(app.count('id:object-history-file')).toBe(1)
  expect(app.count('id:object-file-reset')).toBe(1)
  expect(app.count('id:object-file-reset-parent')).toBe(1)
  expect(app.count('id:object-copy-path')).toBe(1)
  expect(app.count('id:object-copy-full-path')).toBe(1)
  expect(app.count('id:object-lore_lock_file_status')).toBe(0)
  expect(app.count('id:object-lore_file_dependency_list')).toBe(0)
  expect(app.count('id:object-save-patch')).toBe(0)
  await app.keyboard.press('Escape')
  expect(app.count('id:object-menu')).toBe(0)

  // 本地更改文件菜单对齐 Tauri ChangeContextMenu。
  await app.press('id:view-changes')
  await app.waitFor('id:unstaged-Config/World/StreamingBudget.ini')
  await app.rightClick('id:unstaged-Config/World/StreamingBudget.ini')
  await app.waitFor('id:object-menu')
  expect(app.count('id:object-open-file')).toBe(1)
  expect(app.count('id:object-save-patch')).toBe(1)
  expect(app.count('id:object-reveal')).toBe(1)
  expect(app.count('id:object-history-file')).toBe(1)
  expect(app.count('id:object-lock-menu')).toBe(1)
  expect(app.count('id:object-stage')).toBe(1)
  expect(app.count('id:object-discard')).toBe(1)
  expect(app.count('id:object-stage-all')).toBe(1)
  expect(app.count('id:object-ignore-menu')).toBe(1)
  expect(app.count('id:object-copy-path')).toBe(1)
  expect(app.count('id:object-copy-full-path')).toBe(1)
  expect(app.count('id:object-lore_file_dependency_list')).toBe(0)
  await app.hover('id:object-ignore-menu')
  await app.waitFor('id:object-ignore-repo')
  expect(app.count('id:object-ignore-ext')).toBe(1)
  expect(app.count('id:object-ignore-instance')).toBe(1)
  expect(app.count('id:object-ignore-instance-ext')).toBe(1)
  await app.hover('id:object-save-patch')
  expect(app.count('id:object-menu')).toBe(1)
  expect(app.count('id:object-ignore-repo')).toBe(0)

  // 协作锁获取与释放必须直接执行且无额外确认弹窗，并立即在文件行和差异标题栏显示锁徽章。
  await app.hover('id:object-lock-menu')
  await app.waitFor('id:object-lore_lock_file_acquire')
  await app.press('id:object-lore_lock_file_acquire')
  await app.waitFor('id:lock-Config/World/StreamingBudget.ini')
  await app.waitFor('id:local-diff-lock-badge')
  expect(app.count('id:confirm')).toBe(0)
  expect(app.count('id:dialog-body')).toBe(0)

  await app.rightClick('id:unstaged-Config/World/StreamingBudget.ini')
  await app.waitFor('id:object-lock-menu')
  await app.hover('id:object-lock-menu')
  await app.waitFor('id:object-lore_lock_file_release')
  await app.press('id:object-lore_lock_file_release')
  await app.waitUntil(() => app.count('id:lock-Config/World/StreamingBudget.ini') === 0)
  expect(app.count('id:confirm')).toBe(0)

  // 合并属性弹窗必须使用紧凑专用表单展示清晰路径列表（无原始 JSON），并且提交后无二次确认。
  await app.rightClick('id:unstaged-Config/World/StreamingBudget.ini')
  await app.waitFor('id:object-lore_file_unmergeable_set')
  await app.press('id:object-lore_file_unmergeable_set')
  await app.waitFor('id:mergeability-targets')
  const mergeDialog = app.layout('id:dialog-body')!
  expect(mergeDialog.width).toBe(500)
  expect(mergeDialog.height).toBeLessThan(360)
  expect(app.texts().join(' ')).toContain('Config/World/StreamingBudget.ini')
  expect(app.texts().join(' ')).not.toContain('"Config/World/StreamingBudget.ini"')
  await app.press('id:option-unmergeable')
  await app.press('id:submit-form')
  await app.waitUntil(() => app.count('id:dialog-body') === 0)
  expect(app.count('id:confirm')).toBe(0)

  // 工具栏同步与忽略路径动作必须直接生效，不得弹出二次确认。
  await app.press('id:sync')
  expect(app.count('id:dialog-body')).toBe(0)
  expect(app.count('id:confirm')).toBe(0)
})

test('keeps local diff mounted without flashing loading state on refresh', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720, platform: 'windows' })
  await app.waitFor('id:history')
  await app.press('id:view-changes')
  await app.waitFor('id:text-diff')
  expect(app.count('id:text-diff')).toBe(1)
  // 样本文件仅 3 行且无需滚动，概览标尺应按预期隐藏。
  expect(app.count('id:diff-overview-ruler')).toBe(0)
  expect(app.count('id:diff-prev-hunk')).toBe(1)
  expect(app.count('id:diff-next-hunk')).toBe(1)
  await app.press('id:diff-next-hunk')
  await app.press('id:diff-prev-hunk')
  expect(app.count('id:text-diff')).toBe(1)
  const rowBox = app.layout('id:unstaged-Config/World/StreamingBudget.ini')
  const listBox = app.layout('id:unstaged')
  expect(rowBox).not.toBeNull()
  expect(listBox).not.toBeNull()
  // 文件行主点击区必须覆盖整行高度与宽度（含左侧缩进和右侧留白），不留点击死区。
  expect(rowBox!.height).toBeGreaterThanOrEqual(34)
  expect(Math.abs(rowBox!.x - listBox!.x)).toBeLessThanOrEqual(2)
  await app.press('id:changes-refresh')
  // 同文件刷新期间保留已展示的差异视图，不得卸载为加载占位。
  expect(app.count('id:text-diff')).toBe(1)
  await app.waitFor('id:unstaged-Config/World/StreamingBudget.ini')
  expect(app.count('id:text-diff')).toBe(1)
})

test('keeps previous revision inspector and diff mounted while switching revisions and files', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720, platform: 'windows' })
  await app.waitFor('id:text-diff')
  const leftHeader = app.layout('id:inspector-files-header')
  const rightHeader = app.layout('id:inspector-patch-header')
  expect(leftHeader).not.toBeNull()
  expect(rightHeader).not.toBeNull()
  expect(leftHeader!.height).toBe(44)
  expect(rightHeader!.height).toBe(44)
  expect(leftHeader!.y).toBe(rightHeader!.y)
  expect(app.count('id:tab-overview')).toBe(0)
  expect(app.count('id:tab-changes')).toBe(1)
  expect(app.count('id:tab-files')).toBe(1)
  expect(app.count('id:changes')).toBe(1)
  expect(app.count('id:text-diff')).toBe(1)

  // Push 表单必须使用紧凑弹层与分支下拉选择器，并且提交后直接执行推送，不弹出二次确认。
  await app.press('id:push')
  await app.waitFor('id:field-branch')
  const pushDialog = app.layout('id:dialog-body')
  expect(pushDialog).not.toBeNull()
  expect(pushDialog!.width).toBe(460)
  expect(pushDialog!.height).toBeLessThan(260)
  await app.press('id:submit-form')
  await app.waitUntil(() => app.count('id:dialog-body') === 0)
  expect(app.count('id:confirm')).toBe(0)

  // 验证新建分支与新建标签使用紧凑的专用任务弹窗并展示来源/目标摘要卡。
  await app.press('id:menu-branch')
  await app.waitFor('id:new-branch')
  await app.press('id:new-branch')
  await app.waitFor('id:branch-create-source')
  const branchDialog = app.layout('id:dialog-body')!
  expect(branchDialog.width).toBe(500)
  expect(branchDialog.height).toBeLessThan(440)
  await app.press('id:cancel-form')
  await app.waitUntil(() => app.count('id:dialog-body') === 0)

  await app.press('id:menu-branch')
  await app.waitFor('id:new-tag')
  await app.press('id:new-tag')
  await app.waitFor('id:tag-target-source')
  const tagDialog = app.layout('id:dialog-body')!
  expect(tagDialog.width).toBe(520)
  expect(tagDialog.height).toBeLessThan(560)
  await app.press('id:cancel-form')
  await app.waitUntil(() => app.count('id:dialog-body') === 0)

  // 切换历史修订期间保留上一修订的变更列表与 Diff 视图，不闪出加载占位。
  await app.press('id:revision-7aa51c94cf7d44e4a461c1a573f3c84d')
  expect(app.count('id:tab-overview')).toBe(0)
  expect(app.count('id:tab-changes')).toBe(1)
  expect(app.count('id:tab-files')).toBe(1)
  expect(app.count('id:changes')).toBe(1)
  expect(app.count('id:text-diff')).toBe(1)

  // 切换修订内文件期间继续保持 DiffView 挂载，加载完毕后再原子替换。
  await app.press('id:file-Content/World/Meridian/Layers/Meridian_Lighting.layer.json')
  expect(app.count('id:text-diff')).toBe(1)

  // 切换检查器标签到文件树再切回变更时保持流畅过渡。
  await app.press('id:tab-files')
  await app.waitFor('id:files-tree')
  await app.press('id:tab-changes')
  await app.waitFor('id:text-diff')
  expect(app.count('id:changes')).toBe(1)
})
