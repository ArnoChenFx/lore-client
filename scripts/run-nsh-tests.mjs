import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const projectRoot = resolve(import.meta.dirname, '..')
const testsDir = join(projectRoot, 'tests')

/**
 * 收集根目录 `tests/` 下的 NSH UI 测试文件，避免在扁平根目录直接运行 `nsh test`
 * 时误扫描 `src/`、`scripts/` 或 `tools/` 中依赖 `bun:test` 的单元测试。
 */
const testFiles = readdirSync(testsDir)
  .filter((name) => /\.test\.tsx?$/.test(name))
  .sort()
  .map((name) => `tests/${name}`)

if (testFiles.length === 0) {
  console.error('No NSH test files found under tests/.')
  process.exit(1)
}

const extraArgs = process.argv.slice(2)
const result = spawnSync('nsh', ['test', ...testFiles, ...extraArgs], {
  cwd: projectRoot,
  stdio: 'inherit',
  shell: process.platform === 'win32'
})

process.exit(result.status ?? 1)
