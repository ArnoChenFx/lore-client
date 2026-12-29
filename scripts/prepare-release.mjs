import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const projectRoot = resolve(import.meta.dirname, '..')
const packageJsonPath = resolve(projectRoot, 'package.json')
const nshConfigPath = resolve(projectRoot, 'nsh.json')
const coreCargoTomlPath = resolve(projectRoot, 'crates', 'lore-core', 'Cargo.toml')
const extCargoTomlPath = resolve(projectRoot, 'ext', 'loreclient-native', 'Cargo.toml')

/**
 * 只接受三段式稳定语义版本标签。GitHub 的标签过滤器是 glob，仍需在真正构建前
 * 做严格校验，避免 `v-next.1.0` 之类的标签意外创建正式 Release。
 */
function parseReleaseTag(tag) {
  const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(tag)
  if (!match) {
    throw new Error(`Invalid release tag "${tag}". Use vMAJOR.MINOR.PATCH, for example v0.1.2.`)
  }
  return match.slice(1).join('.')
}

/** 仅从 Cargo.toml 的 [package] 区段读取版本，避免误取依赖版本。 */
function readCargoPackageVersion(cargoToml, label) {
  const packageSection = /^\[package\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(cargoToml)?.[1] ?? ''
  const version = /^\s*version\s*=\s*"([^"]+)"\s*$/m.exec(packageSection)?.[1]
  if (!version) {
    throw new Error(`Failed to read the version from the [package] section of ${label}.`)
  }
  return version
}

async function main() {
  const args = process.argv.slice(2)
  const checkOnly = args[0] === '--check'
  const tag = (checkOnly ? args[1] : args[0]) || process.env.GITHUB_REF_NAME || ''
  const tagVersion = parseReleaseTag(tag)

  const [packageJsonText, nshConfigText, coreCargoToml, extCargoToml] = await Promise.all([
    readFile(packageJsonPath, 'utf8'),
    readFile(nshConfigPath, 'utf8'),
    readFile(coreCargoTomlPath, 'utf8'),
    readFile(extCargoTomlPath, 'utf8')
  ])

  const versions = {
    'Git tag': tagVersion,
    'package.json': JSON.parse(packageJsonText).version,
    'nsh.json': JSON.parse(nshConfigText).version,
    'crates/lore-core/Cargo.toml': readCargoPackageVersion(coreCargoToml, 'crates/lore-core/Cargo.toml'),
    'ext/loreclient-native/Cargo.toml': readCargoPackageVersion(extCargoToml, 'ext/loreclient-native/Cargo.toml')
  }

  const mismatches = Object.entries(versions).filter(([, version]) => version !== tagVersion)
  if (mismatches.length > 0) {
    const detail = Object.entries(versions)
      .map(([source, version]) => `${source}=${version}`)
      .join(', ')
    throw new Error(`Version mismatch; release preparation stopped: ${detail}`)
  }

  console.log(`Release version validation passed: ${tag}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
