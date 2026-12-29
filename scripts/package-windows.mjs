import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const projectRoot = resolve(import.meta.dirname, '..')
const nshConfigPath = join(projectRoot, 'nsh.json')

export const EXECUTABLE_BASENAME = 'lore-client'
export const EXECUTABLE_FILENAME = `${EXECUTABLE_BASENAME}.exe`
export const INSTALLER_BASENAME = `${EXECUTABLE_BASENAME}-setup`

/**
 * 改写 `nsh package --target windows` 生成的 Inno Setup 脚本：
 * 保留显示名、安装目录与桌面/开始菜单快捷方式为 `Lore Client`，
 * 同时将实际可执行文件名和安装程序产物名对齐旧版 `lore-client.exe` / `lore-client-setup.exe`。
 */
export function patchWindowsInstallerScript(issText, displayName) {
  const originalExe = `${displayName}.exe`
  let next = issText
    .replaceAll(`{app}\\${originalExe}`, `{app}\\${EXECUTABLE_FILENAME}`)
    .replaceAll(`\\${originalExe}'`, `\\${EXECUTABLE_FILENAME}'`)
    .replace(/^OutputBaseFilename=.*$/m, `OutputBaseFilename=${INSTALLER_BASENAME}`)

  if (!next.includes(`{app}\\${EXECUTABLE_FILENAME}`)) {
    throw new Error(`Failed to rewrite executable references from "${originalExe}" to "${EXECUTABLE_FILENAME}".`)
  }
  if (!next.includes(`OutputBaseFilename=${INSTALLER_BASENAME}`)) {
    throw new Error('Failed to rewrite OutputBaseFilename in Inno Setup script.')
  }
  return next
}

function findInnoSetupCompiler() {
  const candidates = [
    process.env.ISCC_PATH,
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'Inno Setup 6', 'ISCC.exe') : ''
  ].filter(Boolean)

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }

  const probe = spawnSync('where', ['ISCC.exe'], { encoding: 'utf8' })
  if (probe.status === 0) {
    const first = probe.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
    if (first && existsSync(first)) return first
  }
  return null
}

function runChecked(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32' && !command.includes('\\')
  })
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status ?? 'unknown'}): ${command} ${args.join(' ')}`)
  }
}

/** 打包包含顶层 `<displayName>/` 目录的标准正斜杠 ZIP，确保 `nsh-updater` 跨工具解包一致。 */
function createUpdateZip(outDir, displayName, zipPath) {
  rmSync(zipPath, { force: true })
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$outDir = [System.IO.Path]::GetFullPath($env:LORE_PKG_OUT_DIR)
$appDir = Join-Path $outDir $env:LORE_PKG_DISPLAY_NAME
$zipPath = $env:LORE_PKG_ZIP_PATH
$zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  Get-ChildItem -Path $appDir -Recurse -File | Sort-Object FullName | ForEach-Object {
    $rel = $_.FullName.Substring($outDir.Length).TrimStart('\\', '/').Replace('\\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally {
  $zip.Dispose()
}
`
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    cwd: projectRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      LORE_PKG_OUT_DIR: outDir,
      LORE_PKG_DISPLAY_NAME: displayName,
      LORE_PKG_ZIP_PATH: zipPath
    }
  })
  if (result.status !== 0) {
    throw new Error(`Failed to create update archive: ${zipPath}`)
  }
}

function main() {
  const outArgIndex = process.argv.indexOf('-o')
  const outDir = resolve(
    projectRoot,
    outArgIndex >= 0 && process.argv[outArgIndex + 1] ? process.argv[outArgIndex + 1] : 'artifacts/native-windows'
  )

  const nshConfig = JSON.parse(readFileSync(nshConfigPath, 'utf8'))
  const displayName = String(nshConfig.name || 'Lore Client')
  const version = String(nshConfig.version || '')
  if (!version) throw new Error('Missing version in nsh.json.')

  const appDir = join(outDir, displayName)
  const originalExePath = join(appDir, `${displayName}.exe`)
  const alignedExePath = join(appDir, EXECUTABLE_FILENAME)
  const issPath = join(outDir, `${displayName}.iss`)
  const oldPortableZip = join(outDir, `${displayName}.zip`)
  const oldUpdateZip = join(outDir, `${displayName.replace(/\s+/g, '-')}-${version}-windows-x86_64.zip`)
  const oldSetupExe = join(outDir, `${displayName}-setup.exe`)
  const alignedUpdateZip = join(outDir, `${EXECUTABLE_BASENAME}-${version}-windows-x86_64.zip`)
  const alignedSetupExe = join(outDir, `${INSTALLER_BASENAME}.exe`)

  // 先清理旧的可执行文件与历史安装包，避免新旧 exe 共存导致 nsh-updater 无法唯一定位入口。
  rmSync(alignedExePath, { force: true })
  rmSync(oldPortableZip, { force: true })
  rmSync(oldUpdateZip, { force: true })
  rmSync(oldSetupExe, { force: true })
  rmSync(alignedUpdateZip, { force: true })
  rmSync(alignedSetupExe, { force: true })

  runChecked('nsh', ['package', '--target', 'windows', '-o', outDir], projectRoot)

  if (!existsSync(originalExePath)) {
    throw new Error(`Expected packaged executable at ${originalExePath}`)
  }
  renameSync(originalExePath, alignedExePath)

  // 删除 nsh 默认产出的含旧 exe 名的 zip 与 setup，统一产出对齐后的更新归档和安装程序。
  rmSync(oldPortableZip, { force: true })
  rmSync(oldUpdateZip, { force: true })
  rmSync(oldSetupExe, { force: true })

  createUpdateZip(outDir, displayName, alignedUpdateZip)
  console.log(`Built aligned Windows update archive: ${alignedUpdateZip}`)

  if (existsSync(issPath)) {
    const patchedIss = patchWindowsInstallerScript(readFileSync(issPath, 'utf8'), displayName)
    writeFileSync(issPath, patchedIss, 'utf8')

    const iscc = findInnoSetupCompiler()
    if (iscc) {
      runChecked(iscc, ['/Q', `/O${outDir}`, issPath], outDir)
      if (!existsSync(alignedSetupExe)) {
        throw new Error(`Expected compiled installer at ${alignedSetupExe}`)
      }
      console.log(`Built aligned Windows installer: ${alignedSetupExe}`)
    } else {
      console.warn('Inno Setup (ISCC.exe) not found; skipped compiling Windows setup installer.')
    }
  }
}

if (import.meta.main) {
  main()
}
