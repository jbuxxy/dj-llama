// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { hasLossyCliff } from '@/core/acquire/import'
import { rowFromTags } from '@/core/library/scan'

const probed = (tags: Record<string, string>, over = {}) => ({
  codec: 'mp3',
  bitrateKbps: 320,
  durationMs: 200_000,
  tags,
  ...over,
})

describe('reading a library file', () => {
  it('reads MusicBrainz ids whatever the tag spelling (ID3 TXXX vs Vorbis)', () => {
    const mp3 = rowFromTags(
      '/music/Drake/(2016) Views/Drake_Views_04_Feel No Ways.mp3',
      '/music',
      probed({
        artist: 'Drake',
        album_artist: 'Drake',
        album: 'Views',
        title: 'Feel No Ways',
        track: '4/20',
        date: '2016-04-29',
        'musicbrainz release group id': '4aaaa715-df17-43b8-987e-04b54ec4a697',
        'musicbrainz album artist id': '9fff2f8a-21e6-47de-a2b8-7f449929d43f',
        'musicbrainz album type': 'album',
        genre: 'Hip Hop;Pop Rap',
      }),
    )
    expect(mp3).toMatchObject({
      artistName: 'Drake',
      albumTitle: 'Views',
      trackNumber: 4,
      releaseYear: 2016,
      releaseGroupMbid: '4aaaa715-df17-43b8-987e-04b54ec4a697',
      albumArtistMbid: '9fff2f8a-21e6-47de-a2b8-7f449929d43f',
      releaseType: 'album',
      qualityTier: 'high',
      genre: 'Hip Hop; Pop Rap',
    })
    const flac = rowFromTags(
      '/music/A/B/x.flac',
      '/music',
      probed(
        { musicbrainz_releasegroupid: '4aaaa715-df17-43b8-987e-04b54ec4a697', title: 'x' },
        { codec: 'flac', bitDepth: 16 },
      ),
    )
    expect(flac.releaseGroupMbid).toBe('4aaaa715-df17-43b8-987e-04b54ec4a697')
    expect(flac.qualityTier).toBe('lossless')
  })

  it('falls back to the folder layout for untagged files', () => {
    const row = rowFromTags(
      '/music/Party Tyme/(2024) Super Hits 37/Party Tyme_Super Hits 37_16_Supalonely.m4a',
      '/music',
      probed({}),
    )
    expect(row).toMatchObject({
      artistName: 'Party Tyme',
      albumArtist: 'Party Tyme',
      albumTitle: 'Super Hits 37',
      title: 'Supalonely',
      releaseYear: 2024,
    })
  })
})

describe('fake lossless detection', () => {
  // Band levels (dB) at 12k..19.5k measured on real files, 2026-12-01.
  it('passes real masters, including ones with little treble', () => {
    expect(hasLossyCliff([-55.4, -60.6, -66.6, -69.3, -71.4, -74.5, -78.5])).toBe(false)
    expect(hasLossyCliff([-60.3, -69.6, -74.3, -76.7, -79.2, -80.3, -85.5])).toBe(false)
    expect(hasLossyCliff([-48.8, -53.4, -61.7, -61.0, -61.8, -63.3, -66.6])).toBe(false)
  })
  it('catches the brick wall a lossy encoder leaves', () => {
    expect(hasLossyCliff([-50.1, -58.1, -64.8, -85.5, -90.3, -90.3, -90.3])).toBe(true) // 128
    expect(hasLossyCliff([-51.5, -57.4, -64.2, -78.8, -87.3, -91.0, -91.0])).toBe(true) // 192
    expect(hasLossyCliff([-52.4, -57.6, -60.2, -64.4, -64.3, -66.1, -90.3])).toBe(true) // 256
  })
})
