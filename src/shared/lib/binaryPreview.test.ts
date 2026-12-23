import { describe, expect, it } from 'bun:test'

import type { ChangeFile } from '../../types'
import { previewSourcePath, binaryPreviewKind, copyBinaryPreviewData, formatPreviewBytes } from './binaryPreview'

describe('binary preview formats', () => {
  it('uses the exact original binary path for a move and ignores a stale patch', () => {
    const file = { name: 'new.dds', path: 'Textures', status: 'renamed', previousPath: 'Models/ old.dds' } as ChangeFile
    const diff = { action: 'move', path: 'Textures/new.dds', previousPath: 'Other/old.dds', patch: '' }
    expect(previewSourcePath(file, diff)).toBe('Models/ old.dds')
    const incomplete = { ...file, previousPath: undefined }
    expect(previewSourcePath(incomplete, diff)).toBe('Other/old.dds')
    expect(previewSourcePath(incomplete, { ...diff, path: 'Unrelated.dds' })).toBe('Textures/new.dds')
  })

  it('recognizes media, archives, fonts, and engine assets across path styles and casing', () => {
    expect(binaryPreviewKind('Content\\Textures\\Sky.PNG')).toBe('image')
    expect(binaryPreviewKind('Docs/design.PdF')).toBe('pdf')
    expect(binaryPreviewKind('Images/photo.jpeg')).toBe('image')
    expect(binaryPreviewKind('Content\\Textures\\Albedo.TGA')).toBe('image')
    expect(binaryPreviewKind('Content/Textures/Normal.tif')).toBe('image')
    expect(binaryPreviewKind('Content/Meshes/Hero.FBX')).toBe('model')
    expect(binaryPreviewKind('Content/Meshes/Prop.gltf')).toBe('model')
    expect(binaryPreviewKind('Content/Meshes/Prop.glb')).toBe('model')
    expect(binaryPreviewKind('Content/Meshes/Rock.obj')).toBe('model')
    expect(binaryPreviewKind('Data\\Stats.CSV')).toBe('csv')
    expect(binaryPreviewKind('Images/vector.SVG')).toBe('image')
    expect(binaryPreviewKind('Content/Textures/Sky.DDS')).toBe('image')
    expect(binaryPreviewKind('Content/Textures/Sky.ktx2')).toBe('texture')
    expect(binaryPreviewKind('Content/Textures/Lighting.exr')).toBe('image')
    expect(binaryPreviewKind('Audio/Theme.ogg')).toBe('audio')
    expect(binaryPreviewKind('Build/Game.pak')).toBe('archive')
    expect(binaryPreviewKind('Build/client.bundle')).toBe('archive')
    expect(binaryPreviewKind('Build/client.assetbundle')).toBe('archive')
    expect(binaryPreviewKind('Fonts/Interface.otf')).toBe('font')
    expect(binaryPreviewKind('Content/Map.umap')).toBe('asset')
    expect(binaryPreviewKind('Assets/resources.assets')).toBe('asset')
    expect(binaryPreviewKind('Scenes/Main.res')).toBe('asset')
    expect(binaryPreviewKind('Art/Hero.blend')).toBe('asset')
  })

  it('rejects unknown binary formats and paths without extensions', () => {
    expect(binaryPreviewKind('Content/Map.unknown')).toBeNull()
    expect(binaryPreviewKind('LICENSE')).toBeNull()
  })

  it('formats preview byte counts with compact units', () => {
    expect(formatPreviewBytes(0)).toBe('0 B')
    expect(formatPreviewBytes(1_536)).toBe('1.5 KB')
    expect(formatPreviewBytes(2 * 1_024 * 1_024)).toBe('2.0 MB')
  })

  it('copies raw preview data into an independent byte array', () => {
    const source = new Uint8Array([37, 80, 68, 70])
    const copy = copyBinaryPreviewData(source)
    expect(Array.from(copy)).toEqual([37, 80, 68, 70])
    expect(copy).not.toBe(source)
  })
})
