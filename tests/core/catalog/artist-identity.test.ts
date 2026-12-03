// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  artistKeyFor,
  isSyntheticArtistId,
  realMbid,
  syntheticArtistId,
} from '@/core/catalog/artist-id'
import { createArtistIdentity, genresDisagree } from '@/core/catalog/artist-identity'

const REAL = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'

describe('synthetic artist ids', () => {
  it('are stable, version 5, and never mistaken for a MusicBrainz id', () => {
    const id = syntheticArtistId('apple:657515')
    expect(id).toBe(syntheticArtistId('APPLE:657515'))
    expect(isSyntheticArtistId(id)).toBe(true)
    expect(isSyntheticArtistId(REAL)).toBe(false)
    expect(realMbid(id)).toBeUndefined()
    expect(realMbid(REAL)).toBe(REAL)
  })
})

function deps(over: Partial<Parameters<typeof createArtistIdentity>[0]> = {}) {
  return {
    knownByIds: vi.fn(async () => null),
    knownByName: vi.fn(async () => null),
    findCatalogArtist: vi.fn(async () => ({
      id: 'apple:657515',
      name: 'Radiohead',
      genres: ['Alternative'],
      imageUrl: 'https://img/rh.jpg',
    })),
    ...over,
  }
}

describe('artist identity', () => {
  it('reuses an artist DJ Llama already knows, with its key and MusicBrainz id', async () => {
    const d = deps({
      knownByName: vi.fn(async () => ({
        artistKey: REAL,
        musicbrainzId: REAL,
        name: 'Radiohead',
        genres: ['art rock'],
      })),
    })
    const who = await createArtistIdentity(d).identify('radiohead')
    expect(who).toMatchObject({ artistKey: REAL, musicbrainzId: REAL, genres: ['art rock'] })
    expect(d.findCatalogArtist).not.toHaveBeenCalled()
  })

  it('finds a stored artist by its catalog id before making a new key', async () => {
    const d = deps({
      knownByIds: vi.fn(async (ids: { catalogArtistId?: string }) =>
        ids.catalogArtistId === 'apple:657515'
          ? { artistKey: 'existing-key', name: 'Radiohead', genres: ['rock'] }
          : null,
      ),
    })
    const who = await createArtistIdentity(d).identify('Radiohead')
    expect(who?.artistKey).toBe('existing-key')
  })

  it('gives a new artist a key from its catalog id, ListenBrainz genres and the catalog photo', async () => {
    const who = await createArtistIdentity(
      deps({ tagsFor: vi.fn(async () => ['art rock', 'electronic']) }),
    ).identify('Radiohead')
    expect(who?.artistKey).toBe(syntheticArtistId('apple:657515'))
    expect(who?.catalogArtistId).toBe('apple:657515')
    expect(who?.musicbrainzId).toBeUndefined()
    expect(who?.genres).toEqual(['art rock', 'electronic'])
    expect(who?.imageUrl).toBe('https://img/rh.jpg')
    expect(who?.streamingUrls.appleMusic).toContain('/artist/657515')
  })

  it('keeps a MusicBrainz id from ListenBrainz alongside, never as the key', async () => {
    const who = await createArtistIdentity(deps()).identify('Radiohead', REAL)
    expect(who?.musicbrainzId).toBe(REAL)
    expect(who?.artistKey).toBe(syntheticArtistId('apple:657515'))
  })

  it('keys an artist known only by MusicBrainz id from that id', async () => {
    const who = await createArtistIdentity(
      deps({ findCatalogArtist: vi.fn(async () => null) }),
    ).identify('Obscure Act', REAL)
    expect(who?.artistKey).toBe(artistKeyFor({ musicbrainzId: REAL, name: 'Obscure Act' }))
    expect(isSyntheticArtistId(who?.artistKey)).toBe(true)
  })

  it('drops a same-named artist whose genres share nothing with the suggestion', async () => {
    expect(genresDisagree(['west coast hip hop'], ['Alternative', 'Rock'])).toBe(true)
    expect(genresDisagree(['hip hop'], ['Hip-Hop/Rap'])).toBe(false)
    const who = await createArtistIdentity(deps()).identify('Radiohead', undefined, ['g funk'])
    expect(who).toBeNull()
  })

  it('drops an artist no catalog knows (nothing could be downloaded)', async () => {
    const who = await createArtistIdentity(
      deps({ findCatalogArtist: vi.fn(async () => null) }),
    ).identify('Nobody At All')
    expect(who).toBeNull()
  })
})
