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
    await app.press('id:menu-view')
    await app.waitFor('id:sidebar')
    const menu = app.layout('id:popup-view')
    expect(menu?.width).toBe(224)
    expect(menu?.height).toBe(210)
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
  await app.press('id:commands')
  await app.type('id:query', 'meridian')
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
  await app.press('id:entry-Config')
  await app.waitFor('id:show-change')
  expect(app.count('id:entry-Config/World')).toBe(0)
  await app.press('id:show-change')
  await app.waitFor('id:commit-message')
  await app.waitFor('id:text-diff')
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
  await app.press('id:switch-repository')
  await app.waitFor('id:repo-meridian-world')
  await app.rightClick('id:repo-meridian-world')
  await app.waitFor('id:repository-tab-menu')
  expect(app.count('id:tab-close')).toBe(1)
  expect(app.count('id:tab-close-others')).toBe(1)
  expect(app.count('id:tab-rename')).toBe(1)
  expect(app.count('id:repository-tab-icon-code')).toBe(1)
  await app.press('id:repository-tab-icon-code')
  expect(app.count('id:repository-tab-menu')).toBe(0)
})
test('hides the inspector and restores the selected patch and diff layout', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720 })
  await app.waitFor('id:diff-options')
  await app.press('id:diff-options')
  await app.press('id:diff-split')
  await app.waitFor('id:text-diff')
  await app.press('id:toggle-inspector')
  expect(app.count('id:detail-panel')).toBe(0)
  await app.press('id:toggle-inspector')
  await app.waitFor('id:text-diff')
  await app.press('id:columns')
  await app.press('id:column-author')
  await app.waitFor('id:history-heading')
  expect(app.texts('id:history-heading')).not.toContain('作者')
})

test('closes command and settings dialogs when the backdrop is pressed', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720 })
  await app.waitFor('id:history')
  await app.press('id:commands')
  await app.waitFor('id:query')
  await app.press('id:dialog-dismiss-surface', { position: { x: 5, y: 5 } })
  expect(app.count('id:query')).toBe(0)
  await app.press('id:settings')
  await app.waitFor('id:settings-general')
  await app.press('id:dialog-dismiss-surface', { position: { x: 5, y: 5 } })
  expect(app.count('id:settings-general')).toBe(0)
})
