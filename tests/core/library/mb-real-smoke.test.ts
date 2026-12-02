// @vitest-environment node

import { describe, expect, it } from 'vitest'
import { createMusicBrainzClient } from '@/core/clients/musicbrainz'

const SHOULD_RUN = process.env.RUN_MB_SMOKE === '1'
const BEATLES_MBID = 'b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d'

describe.skipIf(!SHOULD_RUN)('MusicBrainz real smoke test', () => {
  it('getReleaseGroups for The Beatles returns known album data', async () => {
    const mb = createMusicBrainzClient()
    const releases = await mb.getReleaseGroups(BEATLES_MBID)

    expect(releases.length).toBeGreaterThan(10)
    expect(releases.some((release) => release.title.toLowerCase().includes('abbey road'))).toBe(
      true,
    )
  })
})
