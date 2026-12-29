import { describe, expect, test } from 'bun:test'

import { patchWindowsInstallerScript } from './package-windows.mjs'

describe('Windows installer script naming alignment', () => {
  test('keeps Lore Client shortcuts and directory while switching executable and setup filenames to lore-client', () => {
    const input = [
      '[Setup]',
      'AppName=Lore Client',
      'DefaultDirName={autopf}\\Lore Client',
      'OutputBaseFilename=Lore Client-setup',
      'UninstallDisplayIcon={app}\\Lore Client.exe',
      'UninstallDisplayName=Lore Client',
      '[Icons]',
      'Name: "{autoprograms}\\Lore Client"; Filename: "{app}\\Lore Client.exe"; AppUserModelID: "com.arnochenfx.loreclient"',
      'Name: "{autodesktop}\\Lore Client"; Filename: "{app}\\Lore Client.exe"; Tasks: desktopicon',
      '[Run]',
      'Filename: "{app}\\Lore Client.exe"; Description: "{cm:LaunchProgram,Lore Client}"',
      '[Code]',
      "  Exe := ExpandConstant('{app}') + '\\Lore Client.exe';"
    ].join('\n')

    const output = patchWindowsInstallerScript(input, 'Lore Client')
    expect(output).toContain('AppName=Lore Client')
    expect(output).toContain('DefaultDirName={autopf}\\Lore Client')
    expect(output).toContain('OutputBaseFilename=lore-client-setup')
    expect(output).toContain('UninstallDisplayIcon={app}\\lore-client.exe')
    expect(output).toContain('Name: "{autoprograms}\\Lore Client"; Filename: "{app}\\lore-client.exe"')
    expect(output).toContain('Name: "{autodesktop}\\Lore Client"; Filename: "{app}\\lore-client.exe"')
    expect(output).toContain('Filename: "{app}\\lore-client.exe"; Description: "{cm:LaunchProgram,Lore Client}"')
    expect(output).toContain("Exe := ExpandConstant('{app}') + '\\lore-client.exe';")
    expect(output).not.toContain('Lore Client.exe')
  })
})
