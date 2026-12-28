import { describe, expect, it } from 'bun:test'

import { parseConflictRegions, resolvePreparedConflict } from './conflictResolution'

describe('portable conflict region parser and resolver', () => {
  it('parses standard two-way and diff3 conflict blocks and resolves all choices', () => {
    const content = [
      'header\n',
      '<<<<<<< ours\n',
      'alpha\n',
      '||||||| base\n',
      'zero\n',
      '=======\n',
      'beta\n',
      '>>>>>>> theirs\n',
      'footer\n'
    ].join('')
    const parsed = parseConflictRegions(content)
    expect(parsed.status).toBe('ready')
    if (parsed.status !== 'ready') return
    expect(parsed.regions).toHaveLength(1)
    expect(parsed.regions[0].conflict.baseMarkerLineIndex).toBe(3)
    const file = { name: 'demo.ts', contents: parsed.normalized.contents }
    expect(resolvePreparedConflict(file, parsed.regions[0], 'current')?.contents).toBe('header\nalpha\nfooter\n')
    expect(resolvePreparedConflict(file, parsed.regions[0], 'incoming')?.contents).toBe('header\nbeta\nfooter\n')
    expect(resolvePreparedConflict(file, parsed.regions[0], 'both')?.contents).toBe('header\nalpha\nbeta\nfooter\n')
  })

  it('normalizes glued Lore markers without adding trailing newlines when resolving', () => {
    const content = '<<<<<<< ours\nlocal text||||||| base\norigin=======\nincoming>>>>>>> theirs'
    const parsed = parseConflictRegions(content)
    expect(parsed.status).toBe('ready')
    if (parsed.status !== 'ready') return
    const file = { name: 'note.txt', contents: parsed.normalized.contents }
    const resolved = resolvePreparedConflict(
      file,
      parsed.regions[0],
      'current',
      parsed.normalized.syntheticMarkerLineIndices
    )
    expect(resolved?.contents).toBe('local text')
  })

  it('rejects malformed, nested, or empty conflict inputs', () => {
    expect(parseConflictRegions('plain text\n').status).toBe('invalid')
    expect(parseConflictRegions('<<<<<<< a\n<<<<<<< b\n=======\nc\n>>>>>>> d\n').status).toBe('invalid')
    expect(parseConflictRegions('<<<<<<< a\nfoo\n=======\nbar\n').status).toBe('invalid')
    expect(parseConflictRegions('=======\n>>>>>>> b\n').status).toBe('invalid')
  })
})
