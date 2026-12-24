import { expect, open, test } from 'nsh/test'

// 只访问不存在的目录。默认测试不依赖登录、用户仓库或任何网络服务。
test('opens the read-only launcher and keeps it available after an invalid path', async () => {
  const app = await open('./App.tsx', { width: 1280, height: 720 })
  await app.waitFor('id:repo-path')
  await app.type('id:repo-path', '__lore_native_missing_directory_for_testing_478291__')
  await app.press('id:open')
  await app.waitFor('id:dismiss')
  expect(app.texts().some((text) => text.includes('directory_missing'))).toBe(true)
  await app.press('id:dismiss')
  await app.waitFor('id:repo-path')
})
