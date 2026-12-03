// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { type ReconcilerContext, reconcileArtist } from '@/core/library/reconciler'
import type { LibraryArtist } from '@/core/library/sources/types'

function makeCtx(overrides: Partial<ReconcilerContext> = {}): ReconcilerContext {
  return {
    overrides: new Map(),
    cacheLookup: vi.fn().mockResolvedValue([]),
    counts: {
      total: 0,
      matchedMbid: 0,
      matchedNameExact: 0,
      matchedNameAnchored: 0,
      matchedDisambiguated: 0,
      unreconciledAmbiguous: 0,
      unreconciledNoCandidate: 0,
      cacheHits: 0,
      mbApiCalls: 0,
      mbApiCallsFailed: 0,
    },
    ...overrides,
  }
}

const VALID_MBID = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const OTHER_MBID = '8f6bd1e4-fbe1-4f50-aa9b-94c450ec0a11'

describe('reconcileArtist - Step 0 (override)', () => {
  it('returns matched row when override has correctMbid', async () => {
    const overrides = new Map([['plex:rk-1', { correctMbid: OTHER_MBID }]])
    const artist: LibraryArtist = { sourceArtistId: 'rk-1', name: 'Bush' }
    const result = await reconcileArtist(artist, 'plex', makeCtx({ overrides }))
    expect(result.mbid).toBe(OTHER_MBID)
    expect(result.matchMethod).toBe('mbid')
    expect(result.matchConfidence).toBe(1.0)
  })

  it('returns unreconciled with reason "override_skip" when override has null mbid', async () => {
    const overrides = new Map([['plex:rk-1', { correctMbid: null }]])
    const artist: LibraryArtist = { sourceArtistId: 'rk-1', name: 'Bush' }
    const result = await reconcileArtist(artist, 'plex', makeCtx({ overrides }))
    expect(result.mbid).toBeNull()
    expect(result.unreconciledReason).toBe('override_skip')
  })

  it('override beats source-provided MBID', async () => {
    const overrides = new Map([['plex:rk-1', { correctMbid: OTHER_MBID }]])
    const artist: LibraryArtist = { sourceArtistId: 'rk-1', name: 'Bush', mbid: VALID_MBID }
    const result = await reconcileArtist(artist, 'plex', makeCtx({ overrides }))
    expect(result.mbid).toBe(OTHER_MBID)
  })
})

describe('reconcileArtist - Step 1 (source-provided MBID)', () => {
  it('trusts source MBID when present and valid', async () => {
    const artist: LibraryArtist = { sourceArtistId: 'lid-1', name: 'Radiohead', mbid: VALID_MBID }
    const result = await reconcileArtist(artist, 'filesystem', makeCtx())
    expect(result.mbid).toBe(VALID_MBID)
    expect(result.matchMethod).toBe('mbid')
    expect(result.matchConfidence).toBe(1.0)
  })

  it('ignores invalid MBIDs', async () => {
    const artist: LibraryArtist = { sourceArtistId: 'lid-1', name: 'Bogus', mbid: 'not-a-uuid' }
    const result = await reconcileArtist(artist, 'filesystem', makeCtx())
    expect(result.mbid).toBeNull()
    expect(result.matchMethod).toBeNull()
  })
})

describe('reconcileArtist - Step 2 (cache short-circuit)', () => {
  it('uses cache hit when exactly one match in library_artists by normalized name', async () => {
    const ctx = makeCtx({
      cacheLookup: vi
        .fn()
        .mockResolvedValue([{ mbid: VALID_MBID, name: 'Bush', source: 'filesystem' }]),
    })
    const artist: LibraryArtist = { sourceArtistId: 'rk-1', name: 'Bush' }
    const result = await reconcileArtist(artist, 'plex', ctx)
    expect(result.mbid).toBe(VALID_MBID)
    expect(result.matchMethod).toBe('name_anchored')
    expect(result.matchConfidence).toBe(0.85)
    expect(ctx.counts.cacheHits).toBe(1)
  })

  it('uses the cache when several rows agree on one MBID (own snapshot + music folder)', async () => {
    const ctx = makeCtx({
      cacheLookup: vi.fn().mockResolvedValue([
        { mbid: VALID_MBID, name: 'Bush', source: 'plex' },
        { mbid: VALID_MBID, name: 'Bush', source: 'filesystem' },
      ]),
    })
    const artist: LibraryArtist = { sourceArtistId: 'rk-1', name: 'Bush' }
    const result = await reconcileArtist(artist, 'plex', ctx)
    expect(result.mbid).toBe(VALID_MBID)
    expect(ctx.counts.cacheHits).toBe(1)
  })

  it('takes no id when same-name rows disagree on the MBID (ambiguous)', async () => {
    const ctx = makeCtx({
      cacheLookup: vi.fn().mockResolvedValue([
        { mbid: VALID_MBID, name: 'Bush', source: 'filesystem' },
        { mbid: OTHER_MBID, name: 'Bush', source: 'jellyfin' },
      ]),
    })
    const artist: LibraryArtist = { sourceArtistId: 'rk-1', name: 'Bush' }
    const result = await reconcileArtist(artist, 'plex', ctx)
    expect(result.mbid).toBeNull()
  })
})

describe('without MusicBrainz lookups', () => {
  it('takes the id of a same-name artist that has one (e.g. tagged files)', async () => {
    const ctx = makeCtx({
      cacheLookup: vi.fn().mockResolvedValue([{ mbid: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' }]),
    })
    const result = await reconcileArtist({ sourceArtistId: 'p1', name: 'Radiohead' }, 'plex', ctx)
    expect(result.mbid).toBe('a74b1b7f-71a5-4011-9441-d0b5e4122711')
  })

  it('leaves an artist without any id alone instead of asking MusicBrainz', async () => {
    const ctx = makeCtx()
    const result = await reconcileArtist({ sourceArtistId: 'p2', name: 'Elias' }, 'plex', ctx)
    expect(result.mbid).toBeNull()
    expect(ctx.counts.mbApiCalls).toBe(0)
  })
})
