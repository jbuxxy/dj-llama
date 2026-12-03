// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { LibrarySourceRegistry } from '@/core/library/sources/registry'
import type { LibrarySource } from '@/core/library/sources/types'

function makeSource(id: string, mbidQuality: 'high' | 'low' = 'high'): LibrarySource {
  return {
    id,
    name: id,
    capabilities: ['listArtists'],
    userId: null,
    mbidQuality,
    listArtists: async () => [],
    testConnection: async () => ({ success: true, message: 'ok' }),
  }
}

describe('LibrarySourceRegistry', () => {
  it('registers and retrieves sources by id', () => {
    const reg = new LibrarySourceRegistry()
    const folder = makeSource('filesystem')
    reg.register(folder)
    expect(reg.get('filesystem')).toBe(folder)
  })

  it('returns all sources sorted by mbidQuality desc (high first)', () => {
    const reg = new LibrarySourceRegistry()
    reg.register(makeSource('plex', 'low'))
    reg.register(makeSource('filesystem', 'high'))
    reg.register(makeSource('jellyfin', 'high'))
    const ordered = reg.allOrdered()
    expect(ordered.map((s) => s.id)).toEqual(['filesystem', 'jellyfin', 'plex'])
  })

  it('returns empty array when no sources registered', () => {
    const reg = new LibrarySourceRegistry()
    expect(reg.allOrdered()).toEqual([])
  })

  it('clear removes all sources', () => {
    const reg = new LibrarySourceRegistry()
    reg.register(makeSource('filesystem'))
    reg.clear()
    expect(reg.allOrdered()).toEqual([])
  })
})
