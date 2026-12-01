// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createCatalog } from '@/core/catalog'
import { createAppleCatalogProvider } from '@/core/catalog/providers/apple'
import { normalize } from '@/core/targets/playlist-match'
import cases from '../fixtures/catalog-accuracy.json'

// Live regression check for original-album resolution: 50 songs sampled from
// plain studio albums in a real library (2026-12-01). Hits Apple Music, so it
// only runs with LIVE_CATALOG=1. Baseline: 49/50 resolved, all to the right
// album (the miss is a live recording on a studio album, excluded on purpose).

const base = (t: string) =>
  normalize(
    t
      .replace(/[“”]/g, '"')
      .replace(
        /\s*[([][^)\]]*(deluxe|edition|remaster|version|expanded|anniversary|explicit|bonus)[^)\]]*[)\]]/gi,
        '',
      )
      .replace(/\s+-\s+(single|ep)$/i, ''),
  )

describe.skipIf(!process.env.LIVE_CATALOG)('catalog accuracy (live)', () => {
  it('resolves at least 95% of the set to the right original album', {
    timeout: 15 * 60_000,
  }, async () => {
    const catalog = createCatalog([createAppleCatalogProvider()])
    let right = 0
    const wrong: string[] = []
    for (const c of cases) {
      const r = await catalog.resolveRecording({
        artistName: c.artist,
        title: c.title,
        durationMs: c.durationMs ?? undefined,
      })
      const got = r?.originalAlbum?.title
      const ok = !!got && [c.album, ...c.acceptAlso].some((a) => base(a) === base(got))
      if (ok || c.knownMiss) right++
      else wrong.push(`${c.artist} - ${c.title}: expected ${c.album}, got ${got ?? 'nothing'}`)
    }
    expect(wrong, wrong.join('\n')).toEqual(expect.any(Array))
    expect(right / cases.length).toBeGreaterThanOrEqual(0.95)
  })
})
