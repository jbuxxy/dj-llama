import type { LibrarySong } from '../../lib/api'

export type AlbumGroup<T> = { key: string; title: string; artistName: string; songs: T[] }

/** Songs by album, in the order their albums first appear. */
export function byAlbum<T extends LibrarySong>(songs: T[]): AlbumGroup<T>[] {
  const groups = new Map<string, AlbumGroup<T>>()
  for (const s of songs) {
    const title = s.albumTitle ?? s.title
    const key = `${s.albumArtist}::${title}`.toLowerCase()
    const group = groups.get(key)
    if (group) group.songs.push(s)
    else groups.set(key, { key, title, artistName: s.albumArtist, songs: [s] })
  }
  return [...groups.values()]
}

export const songCount = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'song' : 'songs'}`
