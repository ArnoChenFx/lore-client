/** 与真实菜单和弹层同步。每次点击后都等待渲染，避免把旧节点当成新工作区。 */
export async function clickControl(cdp, selector) {
  const found = await cdp.evaluate(`(async()=>{
    const element=document.querySelector(${JSON.stringify(selector)})
    if (!element) return false
    element.click()
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    return true
  })()`)
  if (!found) throw new Error('Missing navigation control: ' + selector)
}

export async function setBranchSidebar(cdp, visible) {
  const current = await cdp.evaluate('Boolean(document.querySelector(".sidebar:not([hidden])"))')
  if (current === visible) return
  await clickControl(cdp, '.titlebar-menu[data-menu="view"] > button')
  await clickControl(cdp, '.titlebar-menu__popup [role=menuitemcheckbox]')
}

export async function openRepositorySettings(cdp) {
  await clickControl(cdp, '.titlebar-menu[data-menu="repository"] > button')
  await clickControl(cdp, '[data-action="configuration"]')
}

export async function closeAllRepositories(cdp) {
  await clickControl(cdp, '.toolbar-dropdown__trigger--repository')
  await cdp.evaluate(
    `document.querySelector('.toolbar-repo-item__select')?.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}))`
  )
  await clickControl(cdp, '.repository-tab-menu > button:nth-of-type(3)')
  // 关闭最后一组仓库时下拉可能已自动关闭。
  if (await cdp.evaluate('Boolean(document.querySelector(".toolbar-dropdown__panel--repository"))')) {
    await clickControl(cdp, '.toolbar-dropdown__trigger--repository')
  }
}

/** 既验证两个开关是否一致，也验证普通单击不会误检出、重排不会改变当前仓库。 */
export async function exerciseNavigation({ cdp, assert, results }) {
  const click = (selector) => clickControl(cdp, selector)
  const repo = '.toolbar-dropdown__trigger--repository'
  const branch = '.toolbar-dropdown__trigger--branch'
  const visible = 'Boolean(document.querySelector(".sidebar:not([hidden])"))'
  assert(!(await cdp.evaluate(visible)), 'A fresh profile must start with compact navigation')
  await click(repo)
  const rows = () => cdp.evaluate(`[...document.querySelectorAll('.toolbar-repo-item__select')].map(e=>e.title)`)
  const before = await rows()
  assert(before.length === 3, 'Expected three demo workspaces')
  const reorder = (key) =>
    cdp.evaluate(
      `document.querySelector(".toolbar-repo-item__select[aria-selected=true]").dispatchEvent(new KeyboardEvent("keydown",{key:${JSON.stringify(key)},altKey:true,bubbles:true,cancelable:true}))`
    )
  await reorder('ArrowDown')
  assert((await rows())[1] === before[0], 'Keyboard reordering did not move the active workspace')
  await reorder('ArrowUp')
  assert(JSON.stringify(await rows()) === JSON.stringify(before), 'Keyboard reordering was not reversible')
  await click(repo)
  await click(branch)
  await click('.toolbar-dropdown__panel--branch .tree-row--local[aria-label="main"]')
  const safe = await cdp.evaluate(
    `Boolean(!document.querySelector('.toast') && document.querySelector('.toolbar-dropdown__panel--branch .is-selected[aria-label="main"]') && document.querySelector('.toolbar-dropdown__panel--branch .is-current[aria-label="world/lighting-pass"]'))`
  )
  assert(safe, 'A branch click checked out the branch or dismissed its double-click target')
  await click('.toolbar-dropdown__panel--branch .tree-row--local.is-current')
  await click('.toolbar-dropdown__pin')
  assert(await cdp.evaluate(visible), 'Pinning the branch selector did not show the sidebar')
  assert(
    await cdp.evaluate(
      `!document.querySelector('.toolbar-dropdown__trigger--branch') && document.querySelectorAll('.sidebar-section__create').length===2 && Boolean(document.querySelector('.toolbar-dropdown__trigger--repository'))`
    ),
    'Pinned mode duplicated the branch picker or lost its actions'
  )
  await click('.sidebar .tree-row--folder[aria-label="world"]')
  await click('.sidebar__controls .icon-button')
  assert(!(await cdp.evaluate(visible)), 'Sidebar close did not restore compact navigation')
  assert(
    await cdp.evaluate('Boolean(document.querySelector(".toolbar-dropdown__trigger--branch"))'),
    'Unpinning did not restore the branch picker'
  )
  await setBranchSidebar(cdp, true)
  assert(
    await cdp.evaluate(
      `Boolean(document.querySelector('.sidebar:not([hidden]) [aria-label="world"][aria-expanded=false]'))`
    ),
    'The View menu did not retain the collapsed folder'
  )
  await click('.sidebar .tree-row--folder[aria-label="world"]')
  results.compactNavigation = { repositories: before.length, safe, pinned: await cdp.evaluate(visible) }

  // 只在确认后临时查看被平铺模式隐藏的目标，保留当前主线和显示偏好。
  const selected = 'document.querySelector(".revision-row.is-selected .revision-graph")?.dataset.revisionId'
  const previous = await cdp.evaluate(selected)
  await click('.sidebar [aria-label="world/terrain-v7"]')
  assert((await cdp.evaluate(selected)) === previous, 'Hidden target changed the history selection')
  await click('.history-options-control .history-target-action')
  assert((await cdp.evaluate(selected))?.startsWith('1dd6e2a3'), 'Explicit reveal did not select the exact branch tip')
  await click('.panel-header > .history-target-action')
  await click('.sidebar .tree-row--local.is-current')
  if (await cdp.evaluate('Boolean(document.querySelector(".toast"))')) await click('.toast button')

  await click('.workspace-tabs [data-view="files"]')
  await click('.workspace-files__row[title="Config"]')
  await click('.workspace-files__row[title="Config/World"]')
  const file = '.workspace-files__row[title="Config/World/StreamingBudget.ini"]'
  await click(file)
  await cdp.evaluate(
    `document.querySelector('${file}').dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}))`
  )
  const menuKey = async (key) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key })
  }
  const menuReady = await cdp.evaluate(
    `new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(document.activeElement.getAttribute('role')==='menuitem'))))`
  )
  assert(menuReady, 'The file menu did not take keyboard focus')
  await menuKey('End')
  const atEnd = await cdp.evaluate(
    'document.activeElement===document.querySelector(".revision-file-menu > button:last-child")'
  )
  await menuKey('Home')
  await menuKey('ArrowDown')
  const second = await cdp.evaluate(
    'document.activeElement===document.querySelector(".revision-file-menu > button:nth-of-type(2)")'
  )
  await menuKey('Escape')
  const restored = await cdp.evaluate(
    `document.activeElement===document.querySelector('${file}')&&!document.querySelector('.revision-file-menu')`
  )
  assert(atEnd && second && restored, 'Keyboard navigation or focus restoration failed in the file menu')
  await click('.workspace-files__actions button:first-child')
  const stillSelected = await cdp.evaluate(`document.querySelector('${file}')?.getAttribute('aria-pressed')==='true'`)
  assert(stillSelected, 'Refreshing the workspace tree lost the selected path')
  for (const path of ['Content', 'Content/World', 'Content/World/Meridian', 'Content/World/Meridian/Legacy'])
    await click('.workspace-files__row[title="' + path + '"]')
  assert(
    await cdp.evaluate(
      `Boolean(document.querySelector('.workspace-files__row.is-deleted[title$="/OldFogVolume.uasset"]'))`
    ),
    'The fully deleted folder is not reachable'
  )
  // 在两个目标尺寸选择长路径，核对完整预览工具栏，文档宽度检查发现不了内部裁剪。
  await click('.workspace-files__row[title="Content/World/Meridian/Layers"]')
  await click('.workspace-files__row[title$="/Meridian_Lighting.layer.json"]')
  for (const [width, height] of [
    [1280, 720],
    [1920, 1080]
  ]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    const accessible = await cdp.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const panel=document.querySelector('.workspace-file-preview')
      const actions=panel.querySelector('.workspace-file-preview__actions')
      const last=actions.querySelector('button:last-child')?.getBoundingClientRect()
      resolve(Boolean(last && last.width>0 && last.right<=panel.getBoundingClientRect().right && panel.scrollWidth<=panel.clientWidth+1))
    })))`)
    assert(accessible, 'The workspace file preview clipped its action buttons at ' + width)
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride')
  results.workspaceBrowser = { menuReady, atEnd, second, restored, stillSelected }
  await click('.workspace-tabs [data-view="history"]')
}
