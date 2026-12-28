import { test, open, expect } from 'nsh/test'

test('keeps the eleven repository sections and disables apply when the working tree is dirty', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720 })
  const press = async (id: string) => app.press('id:' + id)
  await app.waitFor('id:history')
  await press('menu-repository')
  await press('repo-settings')
  await app.waitFor('id:config-author')
  expect(app.enabled('id:save-config')).toBe(false)
  await app.type('id:config-author', 'Artist')
  expect(app.enabled('id:save-config')).toBe(true)
  await press('save-config')
  await app.waitFor('id:cancel')
  await press('cancel')
  await app.waitFor('id:config-author')
  expect(app.value('id:config-author')).toBe('Artist')
  await press('tools-viewRules')
  await app.waitFor('id:view-rules')
  await app.type('id:view-rules', '*.tmp')
  await press('preview-view')
  await app.waitFor('id:apply-view')
  expect(app.enabled('id:apply-view')).toBe(false)
  for (const name of [
    'layers',
    'links',
    'dependencies',
    'locks',
    'branchTools',
    'revisionTools',
    'metadataTools',
    'instances',
    'maintenance'
  ]) {
    await press('tools-' + name)
    await app.waitFor('id:tool-page-' + name)
  }
})

test('ties repair permission to the exact path of the last read only preflight', async () => {
  const app = await open('./fixtures/Parity.tsx', { width: 1280, height: 720 })
  await app.waitFor('id:history')
  await app.press('id:menu-repository')
  await app.press('id:repo-settings')
  await app.press('id:tools-instances')
  await app.waitFor('id:verify-heal')
  expect(app.enabled('id:verify-heal')).toBe(false)
  await app.press('id:verify-read')
  await app.waitUntil(() => app.enabled('id:verify-heal'))
  await app.type('id:verify-path', 'Content')
  expect(app.enabled('id:verify-heal')).toBe(false)
})
