import { readdir } from 'node:fs/promises'
import type { PlexMusicSection } from '@/core/clients/plex'

// DJ Llama and Plex usually see the music folder under different paths
// (each container mounts it under its own name). Rather than asking for
// Plex's path, find it: the Plex music folder whose artist folders match
// the ones in DJ Llama's music folder.

export type PlexFolderMatch = {
  /** The music folder as Plex sees it. */
  plexPath: string
  sectionKey: string
  sectionTitle: string
}

const visible = (name: string) => !name.startsWith('.')

/** Artist folders directly inside DJ Llama's music folder. */
export async function localFolders(musicRoot: string): Promise<string[]> {
  const entries = await readdir(musicRoot, { withFileTypes: true })
  return entries.filter((e) => e.isDirectory() && visible(e.name)).map((e) => e.name)
}

/**
 * The Plex library folder holding the same artist folders. Scored by
 * overlap / union, so a small staging folder isn't mistaken for a big
 * library that happens to contain the same artists. Null when nothing
 * clearly matches (or DJ Llama's folder is still empty).
 */
export async function detectPlexMusicFolder(opts: {
  local: string[]
  sections: PlexMusicSection[]
  listPlexFolders: (path: string) => Promise<string[]>
}): Promise<PlexFolderMatch | null> {
  const local = new Set(opts.local.filter(visible).map((n) => n.normalize('NFC')))
  if (local.size === 0) return null
  let best: (PlexFolderMatch & { score: number }) | null = null
  for (const section of opts.sections) {
    for (const path of section.locations) {
      const names = await opts.listPlexFolders(path).catch(() => [] as string[])
      const plex = new Set(names.filter(visible).map((n) => n.normalize('NFC')))
      let overlap = 0
      for (const n of local) if (plex.has(n)) overlap++
      const score = overlap / (local.size + plex.size - overlap)
      if (overlap > 0 && (!best || score > best.score)) {
        best = { plexPath: path, sectionKey: section.key, sectionTitle: section.title, score }
      }
    }
  }
  if (!best || best.score < 0.5) return null
  const { score: _score, ...match } = best
  return match
}

/** A file path under DJ Llama's music folder, rewritten to Plex's view of it. */
export function toPlexPath(path: string, musicRoot: string, plexRoot: string): string {
  const root = musicRoot.replace(/\/+$/, '')
  if (path !== root && !path.startsWith(`${root}/`)) return path
  return plexRoot.replace(/\/+$/, '') + path.slice(root.length)
}
