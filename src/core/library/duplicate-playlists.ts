import { createHttpClient, HttpError } from '@/core/clients/http'

// Pointing Plex playlists at the copy that stays, before another copy goes.
// Works on what Plex says is in each playlist right now, by file path, and
// re-reads the playlist afterwards: nothing counts as done until it shows.

type PlexItem = {
  ratingKey: string
  playlistItemID: number
  title?: string
  Media?: Array<{ Part?: Array<{ file?: string }> }>
}

export type PlaylistUse = {
  playlistKey: string
  title: string
  /** Files (as Plex names them) behind each entry. */
  files: string[][]
}

const nfc = (p: string) => p.normalize('NFC')
const filesOf = (i: PlexItem) =>
  (i.Media ?? []).flatMap((m) => (m.Part ?? []).flatMap((p) => (p.file ? [nfc(p.file)] : [])))

/** Gone once `removed` is: every file behind the entry is being removed. */
export const usesOnly = (files: string[], removed: Set<string>) =>
  files.length > 0 && files.every((f) => removed.has(nfc(f)))

export function createPlexPlaylistEditor(config: { url: string; token: string }) {
  const http = createHttpClient({
    baseUrl: config.url.replace(/\/+$/, ''),
    headers: { 'X-Plex-Token': config.token, Accept: 'application/json' },
    timeout: 30_000,
  })
  const clean = (err: unknown): never => {
    if (err instanceof HttpError) {
      throw new Error(`Plex API ${err.status}: ${err.body.replaceAll(config.token, '[REDACTED]')}`)
    }
    throw err
  }
  const get = <T>(path: string) => http.get<T>(path).catch(clean) as Promise<T>
  // Some edits answer 200 with an empty body; whether they worked is judged by
  // reading the playlist back, so only a real refusal counts here.
  const put = async (path: string) => {
    try {
      await http.put(path, undefined, { retries: 0 })
    } catch (err) {
      if (err instanceof HttpError && err.status < 300) return
      clean(err)
    }
  }

  async function items(playlistKey: string): Promise<PlexItem[]> {
    const res = await get<{ MediaContainer: { totalSize?: number; Metadata?: PlexItem[] } }>(
      `/playlists/${playlistKey}/items`,
    )
    const list = res.MediaContainer.Metadata ?? []
    if (res.MediaContainer.totalSize != null && res.MediaContainer.totalSize > list.length) {
      throw new Error(`Plex returned only ${list.length} of ${res.MediaContainer.totalSize} songs`)
    }
    return list
  }

  return {
    /** Every ordinary audio playlist and the files in it. Smart ones fill themselves. */
    async playlists(): Promise<PlaylistUse[]> {
      const res = await get<{
        MediaContainer: { Metadata?: Array<{ ratingKey: string; title: string; smart?: boolean }> }
      }>('/playlists?playlistType=audio')
      const out: PlaylistUse[] = []
      for (const p of res.MediaContainer.Metadata ?? []) {
        if (p.smart) continue
        out.push({
          playlistKey: p.ratingKey,
          title: p.title,
          files: (await items(p.ratingKey)).map(filesOf),
        })
      }
      return out
    },

    /** Plex's id for a file, found by its title and confirmed by its path. */
    async findByFile(sections: string[], file: string, title: string): Promise<string | null> {
      const want = nfc(file)
      const words = title.split(/\s+/)
      for (const query of new Set([title, words.slice(0, 2).join(' ')])) {
        for (const section of sections) {
          const params = new URLSearchParams({
            type: '10',
            title: query,
            'X-Plex-Container-Start': '0',
            'X-Plex-Container-Size': '1000',
          })
          const res = await get<{ MediaContainer: { Metadata?: PlexItem[] } }>(
            `/library/sections/${encodeURIComponent(section)}/all?${params}`,
          )
          const hit = (res.MediaContainer.Metadata ?? []).find((m) => filesOf(m).includes(want))
          if (hit) return hit.ratingKey
        }
      }
      return null
    },

    /**
     * Replace entries that only point at `removed` files with the master, in
     * place. Throws unless Plex then shows exactly the expected list. Returns
     * the replaced tracks' Plex ids.
     */
    async swap(playlistKey: string, removed: Set<string>, masterKey: string): Promise<string[]> {
      const before = await items(playlistKey)
      const affected = before.filter((i) => usesOnly(filesOf(i), removed))
      if (affected.length === 0) return []
      const dead = new Set(affected.map((i) => i.playlistItemID))
      let present = before.some((i) => i.ratingKey === masterKey && !dead.has(i.playlistItemID))
      const expected: string[] = []
      let replace: PlexItem | null = null
      for (const i of before) {
        if (!dead.has(i.playlistItemID)) expected.push(i.ratingKey)
        else if (!present) {
          expected.push(masterKey)
          replace = i
          present = true
        }
      }

      if (replace) {
        const server = await get<{ MediaContainer: { machineIdentifier: string } }>('/')
        const uri = `server://${server.MediaContainer.machineIdentifier}/com.plexapp.plugins.library/library/metadata/${masterKey}`
        await put(`/playlists/${playlistKey}/items?uri=${encodeURIComponent(uri)}`)
        const known = new Set(before.map((i) => i.playlistItemID))
        const added = (await items(playlistKey)).find(
          (i) => i.ratingKey === masterKey && !known.has(i.playlistItemID),
        )
        if (!added) throw new Error('Plex did not add the master copy')
        await put(
          `/playlists/${playlistKey}/items/${added.playlistItemID}/move?after=${replace.playlistItemID}`,
        )
        // Check the order while the old entry is still there to go back to.
        const moved = (await items(playlistKey)).map((i) => i.playlistItemID)
        if (moved.indexOf(added.playlistItemID) !== moved.indexOf(replace.playlistItemID) + 1) {
          await http
            .delete(`/playlists/${playlistKey}/items/${added.playlistItemID}`, { retries: 0 })
            .catch(clean)
          throw new Error('Plex did not keep the playlist order')
        }
      }
      for (const i of affected) {
        await http
          .delete(`/playlists/${playlistKey}/items/${i.playlistItemID}`, { retries: 0 })
          .catch(clean)
      }
      const after = (await items(playlistKey)).map((i) => i.ratingKey)
      if (after.join() !== expected.join()) {
        throw new Error('The playlist does not look as expected after the change')
      }
      return [...new Set(affected.map((i) => i.ratingKey))]
    },
  }
}

export type PlexPlaylistEditor = ReturnType<typeof createPlexPlaylistEditor>
