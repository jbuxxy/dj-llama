// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { releaseMatches, releaseTier, usenetCandidates } from '@/core/acquire/sources/usenet'
import { completeSourceOrder } from '@/core/acquire/types'

const views = { kind: 'album' as const, artistName: 'Drake', title: 'Views', year: '2016' }

describe('Usenet release names', () => {
  it('reads the format from the name', () => {
    expect(releaseTier('Drake-Views-24-44-WEB-FLAC-2016-OBZEN')).toBe('hires')
    expect(releaseTier('Drake-Views Explicit -24BIT-WEBFLAC-2016-STASIAUDIO')).toBe('hires')
    expect(releaseTier('Drake-Views-CD-FLAC-2016-PERFECT')).toBe('lossless')
    expect(releaseTier('Drake - Views 320kbps')).toBe('high')
    expect(releaseTier('Drake - Views (2016)')).toBeNull()
  })

  it('matches the artist at the start and the album title, not lookalikes', () => {
    expect(releaseMatches('Drake - 2016 - Views [CDrip-FLAC-LOG-CUE]', views)).toBe(true)
    expect(releaseMatches('Drake-Views.2016.FLAC-AsmoFuscated', views)).toBe(true)
    expect(releaseMatches('Slim Drake Derulo-Visions And Views-WEB-2017-FURY-xpost', views)).toBe(
      false,
    )
    expect(
      releaseMatches('Drake-Views From The Top-WEB-2020', { ...views, title: 'More Life' }),
    ).toBe(false)
    expect(releaseMatches('Drake-Views-Live-WEB-2017', views)).toBe(false)
  })

  it('keeps a few per format, prefers the right year, drops box sets and torrents', () => {
    const r = (title: string, size = 500e6, protocol = 'usenet') => ({
      guid: title,
      title,
      size,
      protocol,
      downloadUrl: `https://x/${encodeURIComponent(title)}`,
    })
    const out = usenetCandidates(
      [
        r('Drake-Views-WEB-FLAC-2015-FAKE'),
        r('Drake-Views-CD-FLAC-2016-PERFECT'),
        r('Drake-Views-Discography-FLAC', 40e9),
        r('Drake-Views-FLAC-2016-TORRENT', 500e6, 'torrent'),
        r('Drake - Views 320kbps', 200e6),
      ],
      { ...views, tracks: Array.from({ length: 20 }, (_, i) => ({ title: `t${i}` })) },
    )
    expect(out.map((c) => c.ref.title)).toEqual([
      'Drake-Views-CD-FLAC-2016-PERFECT',
      'Drake-Views-WEB-FLAC-2015-FAKE',
      'Drake - Views 320kbps',
    ])
    expect(out.map((c) => c.tier)).toEqual(['lossless', 'lossless', 'high'])
  })

  it('never searches Usenet for single songs', async () => {
    const { createUsenetSource } = await import('@/core/acquire/sources/usenet')
    const src = createUsenetSource({
      prowlarrUrl: 'http://x',
      prowlarrApiKey: 'k',
      sabnzbdUrl: 'http://y',
      sabnzbdApiKey: 'k',
      category: 'djllama',
    })
    expect(await src.search({ kind: 'track', artistName: 'Drake', title: 'Views' })).toEqual([])
  })
})

describe('completeSourceOrder', () => {
  it('slots a source the saved order predates in before YouTube', () => {
    expect(completeSourceOrder(['deezer', 'soulseek', 'youtube'])).toEqual([
      'deezer',
      'soulseek',
      'usenet',
      'youtube',
    ])
    expect(completeSourceOrder(['youtube', 'deezer'])).toEqual([
      'soulseek',
      'usenet',
      'youtube',
      'deezer',
    ])
  })
})

describe('self-titled albums', () => {
  const sk = { kind: 'album' as const, artistName: 'Sean Kingston', title: 'Sean Kingston' }
  it('matches the album, not every release by the artist', () => {
    expect(releaseMatches('Sean_Kingston-Sean_Kingston-JP_Retail-CD-FLAC-2007-PERFECT', sk)).toBe(
      true,
    )
    expect(
      releaseMatches('Sean Kingston-Beautiful Girls-(88697162412)-CDS-FLAC-2007-WRE-xpost', sk),
    ).toBe(false)
    expect(
      releaseMatches('The.Cars.-.Heartbeat.City. 1984.-.Rock', {
        artistName: 'The Cars',
        title: 'Heartbeat City',
      }),
    ).toBe(true)
  })
})

describe('release names without the subtitle', () => {
  it('matches a release named for the main title', () => {
    expect(
      releaseMatches('John Lennon-Gimme Some Truth-Remastered-2CD-FLAC-2020-THEVOiD', {
        artistName: 'John Lennon',
        title: 'Gimme Some Truth: The Ultimate Mixes (Deluxe Edition)',
      }),
    ).toBe(true)
    expect(
      releaseMatches('Various.Artists-The.Musical.Flash-Hits-2004', {
        artistName: 'Various Artists',
        title: 'Finding Nemo: The Musical',
      }),
    ).toBe(false)
  })
})
