// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { detectPlexMusicFolder, toPlexPath } from '@/core/acquire/plex-folder'

const sections = [
  { key: '8', title: 'AudioBooks', locations: ['/audiobooks'] },
  { key: '10', title: 'Music', locations: ['/music'] },
  { key: '13', title: 'Staging', locations: ['/music/_djllama-staging'] },
]
const main = ['ABBA', 'Adele', 'Beck', 'Drake', 'Eminem', 'Party Tyme', '_djllama-staging']
const plexFolders: Record<string, string[]> = {
  '/audiobooks': ['Stephen King', 'Adele'],
  '/music': main,
  '/music/_djllama-staging': ['Drake', 'Party Tyme'],
}
const listPlexFolders = async (p: string) => plexFolders[p] ?? []

describe('finding the music folder in Plex', () => {
  it('matches the library whose artist folders are the same (different path names)', async () => {
    expect(
      await detectPlexMusicFolder({ local: [...main, '.plexignore'], sections, listPlexFolders }),
    ).toEqual({ plexPath: '/music', sectionKey: '10', sectionTitle: 'Music' })
  })

  it('picks a small staging folder over the big library that shares its artists', async () => {
    expect(
      await detectPlexMusicFolder({ local: ['Drake', 'Party Tyme'], sections, listPlexFolders }),
    ).toMatchObject({ plexPath: '/music/_djllama-staging', sectionKey: '13' })
  })

  it('gives up rather than guess: empty folder, or nothing clearly matches', async () => {
    expect(await detectPlexMusicFolder({ local: [], sections, listPlexFolders })).toBeNull()
    expect(
      await detectPlexMusicFolder({
        local: ['Adele', 'X', 'Y', 'Z', 'W'],
        sections,
        listPlexFolders,
      }),
    ).toBeNull()
  })

  it('skips a Plex folder it cannot list', async () => {
    const flaky = async (p: string) => {
      if (p === '/audiobooks') throw new Error('403')
      return plexFolders[p] ?? []
    }
    expect(
      await detectPlexMusicFolder({ local: main, sections, listPlexFolders: flaky }),
    ).toMatchObject({ plexPath: '/music' })
  })
})

describe('toPlexPath', () => {
  it('swaps the root, leaves anything outside it alone', () => {
    expect(toPlexPath('/music/Adele/(2015) 25', '/music', '/data/Music/')).toBe(
      '/data/Music/Adele/(2015) 25',
    )
    expect(toPlexPath('/musical/x', '/music', '/data')).toBe('/musical/x')
  })
})
