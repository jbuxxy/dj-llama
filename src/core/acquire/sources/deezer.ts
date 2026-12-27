import { createDecipheriv, createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { sameAlbum } from '@/core/catalog/album-title'
import {
  artistCreditMatches,
  durationTolerance,
  foldAccents,
  searchTitle,
  titleMatches,
} from '@/core/catalog/match'
import { errMsg } from '@/core/validation'
import type { QualityTier } from '../quality'
import type { AcquireSource, DownloadedFile, SourceCandidate, Wanted } from '../types'

// Deezer source: the same protocol Lidarr's Deezer plugin and deemix use.
// An ARL session cookie unlocks the private gateway (gw-light) for track
// tokens; media.deezer.com hands back a stream URL whose every third
// 2048-byte chunk is Blowfish-CBC encrypted with a per-track key.
// The account decides the ceiling: Free -> MP3 128 only, Premium -> 320,
// HiFi -> FLAC (read from getUserData, not assumed).

const GW = 'https://www.deezer.com/ajax/gw-light.php'
const PUBLIC_API = 'https://api.deezer.com'
const MEDIA = 'https://media.deezer.com/v1/get_url'
const BF_SECRET = 'g4el58wc0zvf9na1'
const BF_IV = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])
const CHUNK = 2048
const STALL_MS = 60_000

type Format = 'MP3_128' | 'MP3_320' | 'FLAC'
const FORMAT_TIER: Record<Format, QualityTier> = {
  MP3_128: 'standard',
  MP3_320: 'high',
  FLAC: 'lossless',
}
const FORMAT_EXT: Record<Format, string> = { MP3_128: 'mp3', MP3_320: 'mp3', FLAC: 'flac' }

/** Per-track Blowfish key: md5(SNG_ID) halves XORed with the shared secret. */
export function trackKey(songId: string): Buffer {
  const md5 = createHash('md5').update(songId, 'ascii').digest('hex')
  const key = Buffer.alloc(16)
  for (let i = 0; i < 16; i++) {
    key[i] = md5.charCodeAt(i) ^ md5.charCodeAt(i + 16) ^ BF_SECRET.charCodeAt(i)
  }
  return key
}

/** Decrypts one 2048-byte chunk (only every third full chunk is encrypted). */
export function decryptChunk(chunk: Buffer, key: Buffer): Buffer {
  const d = createDecipheriv('bf-cbc', key, BF_IV)
  d.setAutoPadding(false)
  return Buffer.concat([d.update(chunk), d.final()])
}

type Session = {
  cookie: string
  apiToken: string
  licenseToken: string
  formats: Format[]
  offer: string
}

type PublicAlbum = {
  id: number
  title: string
  nb_tracks?: number
  artist?: { name: string }
}

type PublicTrack = {
  id: number
  title: string
  duration: number
  isrc?: string
  readable?: boolean
  track_position?: number
  disk_number?: number
  release_date?: string
  artist: { name: string }
  album: { id: number; title: string; cover_xl?: string; release_date?: string }
}

export function createDeezerSource(opts: { arl: string; fetchImpl?: typeof fetch }): AcquireSource {
  const f = opts.fetchImpl ?? fetch
  let session: Session | null = null

  async function gw<T>(method: string, body: unknown = {}): Promise<T> {
    const s = await getSession()
    const res = await f(
      `${GW}?method=${method}&input=3&api_version=1.0&api_token=${encodeURIComponent(s.apiToken)}`,
      {
        method: 'POST',
        headers: { Cookie: s.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    )
    const json = (await res.json()) as { results: T; error?: unknown }
    if (json.error && Object.keys(json.error as object).length > 0) {
      throw new Error(`Deezer ${method}: ${JSON.stringify(json.error)}`)
    }
    return json.results
  }

  async function getSession(): Promise<Session> {
    if (session) return session
    const res = await f(`${GW}?method=deezer.getUserData&input=3&api_version=1.0&api_token=`, {
      headers: { Cookie: `arl=${opts.arl}` },
    })
    const setCookie = res.headers.get('set-cookie') ?? ''
    const sid = setCookie.match(/sid=([^;]+)/)?.[1]
    const json = (await res.json()) as {
      results: {
        checkForm: string
        OFFER_NAME?: string
        USER: { USER_ID: number; OPTIONS: Record<string, unknown> }
      }
    }
    const r = json.results
    if (!r?.USER?.USER_ID) {
      throw new Error('Deezer ARL is invalid or expired -- paste a fresh one in Settings')
    }
    const o = r.USER.OPTIONS
    const formats: Format[] = ['MP3_128']
    if (o.web_hq) formats.push('MP3_320')
    if (o.web_lossless) formats.push('FLAC')
    session = {
      cookie: `arl=${opts.arl}${sid ? `; sid=${sid}` : ''}`,
      apiToken: r.checkForm,
      licenseToken: String(o.license_token ?? ''),
      formats,
      offer: r.OFFER_NAME ?? 'Deezer',
    }
    return session
  }

  async function publicGet<T>(path: string): Promise<T> {
    const res = await f(`${PUBLIC_API}${path}`)
    const json = (await res.json()) as T & { error?: { message?: string } }
    if (json && typeof json === 'object' && 'error' in json && json.error) {
      throw new Error(`Deezer API ${path}: ${json.error.message ?? 'error'}`)
    }
    return json
  }

  /** The Deezer track for an ISRC, or a verified search hit when the ISRC isn't on Deezer. */
  async function findTrack(wanted: Wanted): Promise<PublicTrack | null> {
    if (wanted.isrc) {
      const byIsrc = await publicGet<PublicTrack>(
        `/track/isrc:${encodeURIComponent(wanted.isrc)}`,
      ).catch(() => null)
      if (byIsrc?.id && byIsrc.readable !== false) return byIsrc
    }
    // The strict query misses titles Deezer extends ("The Tiki, Tiki, Tiki
    // Room (From \"The Enchanted Tiki Room\")"); the plain one finds them.
    const title = searchTitle(wanted.title)
    const artist = foldAccents(wanted.artistName)
    const queries = [`artist:"${artist}" track:"${title}"`, `${artist} ${title}`]
    const seen = new Set<number>()
    for (const query of queries) {
      const hit = await firstVerified(query, wanted, seen, false)
      if (hit) return hit
    }
    // Credited to someone else (a soundtrack under its composer): the same
    // title on the same album, at the right length.
    if (wanted.albumTitle) {
      const hit = await firstVerified(
        `track:"${title}" album:"${searchTitle(wanted.albumTitle)}"`,
        wanted,
        seen,
        true,
      )
      if (hit) return hit
      // Deezer's album:"..." filter often finds nothing even when the album
      // is there (every Disney/compilation song we checked): open the album
      // itself and look the song up in its tracklist.
      if (wanted.durationMs) {
        const fromAlbum = await fromAlbumTracklist(wanted as Wanted & { albumTitle: string }, seen)
        if (fromAlbum) return fromAlbum
      }
    }
    return null
  }

  /**
   * The wanted song in its album's tracklist: same title and length (within
   * 3 s), whoever Deezer credits. Apple credits compilations to a compiler or
   * narrator ("Bob Moline", "Fil Callendar") where Deezer has the performer,
   * so the credit can't be required -- album + title + length must all agree.
   */
  async function fromAlbumTracklist(
    wanted: Wanted & { albumTitle: string },
    seen: Set<number>,
  ): Promise<PublicTrack | null> {
    const q = encodeURIComponent(searchTitle(wanted.albumTitle))
    const albums = await publicGet<{ data?: PublicAlbum[] }>(`/search/album?q=${q}&limit=5`)
    const matching = (albums.data ?? []).filter((a) => sameAlbum(a.title, wanted.albumTitle))
    for (const album of matching.slice(0, 3)) {
      const tracks = await publicGet<{ data?: PublicTrack[] }>(
        `/album/${album.id}/tracks?limit=300`,
      )
      for (const t of tracks.data ?? []) {
        if (seen.has(t.id)) continue
        if (!titleMatches(t.title, wanted.title)) continue
        if (Math.abs(t.duration * 1000 - (wanted.durationMs ?? 0)) > 3_000) continue
        seen.add(t.id)
        const full = await publicGet<PublicTrack>(`/track/${t.id}`)
        if (wanted.isrc && full.isrc && full.isrc !== wanted.isrc) continue
        if (full.readable === false) continue
        return full
      }
    }
    return null
  }

  /**
   * The album with this barcode. Apple pads some to 14 digits
   * ("00881061506423"); Deezer only knows them unpadded, at 12 or 13.
   */
  async function albumByUpc(upc: string): Promise<number | null> {
    const bare = upc.replace(/^0+/, '')
    for (const form of new Set([bare.padStart(12, '0'), bare.padStart(13, '0'), bare, upc])) {
      const album = await publicGet<{ id?: number }>(
        `/album/upc:${encodeURIComponent(form)}`,
      ).catch(() => null)
      if (album?.id) return album.id
    }
    return null
  }

  /**
   * The same release under another barcode (Apple and Deezer often list
   * different ones): same title, and exactly the same songs. The artist only
   * helps the search -- soundtracks are credited differently everywhere.
   */
  async function albumByTitle(wanted: Wanted): Promise<number | null> {
    const expected = wanted.tracks ?? []
    if (expected.length === 0) return null
    const title = searchTitle(wanted.title)
    const seen = new Set<number>()
    for (const query of [`${foldAccents(wanted.artistName)} ${title}`, title]) {
      const res = await publicGet<{ data?: PublicAlbum[] }>(
        `/search/album?q=${encodeURIComponent(query)}&limit=10`,
      )
      for (const album of res.data ?? []) {
        if (seen.has(album.id)) continue
        seen.add(album.id)
        if (!sameAlbum(album.title, wanted.title)) continue
        if (album.nb_tracks != null && album.nb_tracks !== expected.length) continue
        const tracks = await publicGet<{ data?: PublicTrack[] }>(
          `/album/${album.id}/tracks?limit=200`,
        )
        if (sameSongs(tracks.data ?? [], expected)) return album.id
      }
    }
    return null
  }

  /** Every expected song is there and playable, by ISRC or by title and length, and nothing else. */
  function sameSongs(tracks: PublicTrack[], expected: NonNullable<Wanted['tracks']>): boolean {
    if (tracks.length !== expected.length) return false
    const left = tracks.filter((t) => t.readable !== false)
    return expected.every((e) => {
      let i = left.findIndex((t) => !!e.isrc && t.isrc === e.isrc)
      if (i < 0) {
        i = left.findIndex(
          (t) =>
            titleMatches(t.title, e.title) &&
            e.durationMs != null &&
            Math.abs(t.duration * 1000 - e.durationMs) <= durationTolerance(e.durationMs),
        )
      }
      if (i < 0) return false
      left.splice(i, 1)
      return true
    })
  }

  async function firstVerified(
    query: string,
    wanted: Wanted,
    seen: Set<number>,
    byAlbum: boolean,
  ): Promise<PublicTrack | null> {
    const q = encodeURIComponent(query)
    const res = await publicGet<{ data?: PublicTrack[] }>(`/search?q=${q}&limit=10`)
    for (const hit of res.data ?? []) {
      if (seen.has(hit.id)) continue
      seen.add(hit.id)
      if (!titleMatches(hit.title, wanted.title)) continue
      if (
        byAlbum
          ? !sameAlbum(hit.album.title, wanted.albumTitle) || !wanted.durationMs
          : !artistCreditMatches(hit.artist.name, wanted.artistName)
      )
        continue
      if (wanted.durationMs && Math.abs(hit.duration * 1000 - wanted.durationMs) > 3_000) continue
      // Search hits lack ISRC; fetch the full record so the match is by recording.
      const full = await publicGet<PublicTrack>(`/track/${hit.id}`)
      if (wanted.isrc && full.isrc && full.isrc !== wanted.isrc) continue
      if (full.readable === false) continue
      return full
    }
    return null
  }

  async function bestFormat(songId: string): Promise<Format | null> {
    const s = await getSession()
    const data = await gw<Record<string, unknown>>('song.getData', { sng_id: songId })
    const available = s.formats.filter((fmt) => Number(data[`FILESIZE_${fmt}`] ?? 0) > 0)
    return available.at(-1) ?? null
  }

  async function mediaUrl(songId: string, format: Format): Promise<string> {
    const s = await getSession()
    const data = await gw<{ TRACK_TOKEN: string }>('song.getData', { sng_id: songId })
    const res = await f(MEDIA, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        license_token: s.licenseToken,
        media: [{ type: 'FULL', formats: [{ cipher: 'BF_CBC_STRIPE', format }] }],
        track_tokens: [data.TRACK_TOKEN],
      }),
    })
    const json = (await res.json()) as {
      data?: Array<{ media?: Array<{ sources?: Array<{ url: string }> }>; errors?: unknown }>
    }
    const url = json.data?.[0]?.media?.[0]?.sources?.[0]?.url
    if (!url) throw new Error(`Deezer has no ${format} stream for track ${songId}`)
    return url
  }

  async function downloadTrack(
    songId: string,
    format: Format,
    dest: string,
    onBytes?: (got: number, total: number) => void,
  ): Promise<void> {
    const url = await mediaUrl(songId, format)
    // Abort a stream that stops sending data (no bytes for 60 s) instead of
    // hanging the worker slot forever.
    const controller = new AbortController()
    let stallTimer = setTimeout(() => controller.abort(), STALL_MS)
    const res = await f(url, { signal: controller.signal })
    if (!res.ok || !res.body) throw new Error(`Deezer stream HTTP ${res.status}`)
    const total = Number(res.headers.get('content-length') ?? 0)
    const key = trackKey(songId)
    const out = createWriteStream(dest)
    let pending = Buffer.alloc(0)
    let index = 0
    let got = 0
    const reader = res.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read().catch((err) => {
          throw controller.signal.aborted ? new Error('Deezer stream stalled') : err
        })
        clearTimeout(stallTimer)
        stallTimer = setTimeout(() => controller.abort(), STALL_MS)
        if (value) {
          got += value.length
          pending = Buffer.concat([pending, Buffer.from(value)])
          while (pending.length >= CHUNK) {
            const chunk = pending.subarray(0, CHUNK)
            pending = pending.subarray(CHUNK)
            out.write(index % 3 === 0 ? decryptChunk(chunk, key) : chunk)
            index++
          }
          onBytes?.(got, total)
        }
        if (done) break
      }
      // A trailing partial chunk is never encrypted.
      if (pending.length > 0) out.write(pending)
    } finally {
      clearTimeout(stallTimer)
      await new Promise<void>((resolve, reject) =>
        out.end((err?: Error | null) => (err ? reject(err) : resolve())),
      )
    }
  }

  function hintFrom(t: PublicTrack) {
    return {
      title: t.title,
      artistName: t.artist.name,
      albumTitle: t.album.title,
      trackNumber: t.track_position,
      discNumber: t.disk_number,
      isrc: t.isrc,
      durationMs: t.duration * 1000,
      coverUrl: t.album.cover_xl,
      releaseDate: t.album.release_date ?? t.release_date,
    }
  }

  async function bestTier(): Promise<QualityTier> {
    const s = await getSession()
    return FORMAT_TIER[s.formats.at(-1) ?? 'MP3_128']
  }

  function trackCandidate(t: PublicTrack, format: Format): SourceCandidate {
    return {
      source: 'deezer',
      tier: FORMAT_TIER[format],
      label: `Deezer ${format.replace('_', ' ')}: ${t.artist.name} - ${t.title}`,
      ref: { trackIds: [t.id], format },
      detail: {
        artistName: t.artist.name,
        title: t.title,
        albumTitle: t.album?.title,
        durationMs: t.duration * 1000,
      },
    }
  }

  function albumCandidate(a: PublicAlbum, tier: QualityTier): SourceCandidate {
    return {
      source: 'deezer',
      tier,
      label: `Deezer album: ${a.artist?.name ?? ''} - ${a.title}`,
      ref: { albumId: a.id },
      detail: { artistName: a.artist?.name, title: a.title, fileCount: a.nb_tracks },
    }
  }

  return {
    id: 'deezer',

    async deliverable() {
      const s = await getSession()
      return s.formats.map((fmt) => FORMAT_TIER[fmt])
    },

    async search(wanted) {
      if (wanted.kind === 'track') {
        const track = await findTrack(wanted)
        if (!track) return []
        const format = await bestFormat(String(track.id))
        if (!format) return []
        // Found on its album under another credit: tag it as the source credits it.
        const credited = artistCreditMatches(track.artist.name, wanted.artistName)
          ? {}
          : { creditedArtist: track.artist.name }
        return [
          {
            source: 'deezer',
            tier: FORMAT_TIER[format],
            label: `Deezer ${format.replace('_', ' ')}`,
            ref: { trackIds: [track.id], format, ...credited },
          },
        ]
      }

      // Album: by UPC, else by the wanted song's own album, else by title.
      let albumId: number | null = null
      if (wanted.upc) albumId = await albumByUpc(wanted.upc)
      if (!albumId && wanted.wantedTrackTitle) {
        const song = await findTrack({ ...wanted, kind: 'track', title: wanted.wantedTrackTitle })
        if (song && titleMatches(song.album.title, wanted.title)) albumId = song.album.id
      }
      if (!albumId) albumId = await albumByTitle(wanted)
      if (!albumId) return []
      const tracks = await publicGet<{ data?: PublicTrack[] }>(`/album/${albumId}/tracks?limit=200`)
      const ids = (tracks.data ?? []).filter((t) => t.readable !== false).map((t) => t.id)
      if (ids.length === 0) return []
      // Must actually contain the song that triggered the album fetch.
      if (
        wanted.wantedTrackTitle &&
        !(tracks.data ?? []).some((t) => titleMatches(t.title, wanted.wantedTrackTitle as string))
      ) {
        return []
      }
      const format = await bestFormat(String(ids[0]))
      if (!format) return []
      return [
        {
          source: 'deezer',
          tier: FORMAT_TIER[format],
          label: `Deezer ${format.replace('_', ' ')} album (${ids.length} tracks)`,
          ref: { albumId, trackIds: ids, format },
        },
      ]
    },

    async download(candidate, destDir, onProgress) {
      let ids = (candidate.ref.trackIds as number[] | undefined) ?? []
      // A manually chosen album carries only its id.
      if (ids.length === 0 && typeof candidate.ref.albumId === 'number') {
        const tracks = await publicGet<{ data?: PublicTrack[] }>(
          `/album/${candidate.ref.albumId}/tracks?limit=200`,
        )
        ids = (tracks.data ?? []).filter((t) => t.readable !== false).map((t) => t.id)
        if (ids.length === 0) throw new Error('That Deezer album has no playable tracks')
      }
      const format =
        (candidate.ref.format as Format | undefined) ?? (await bestFormat(String(ids[0])))
      if (!format) throw new Error('Not available on this Deezer account')
      await mkdir(destDir, { recursive: true })
      const files: DownloadedFile[] = []
      for (let i = 0; i < ids.length; i++) {
        const id = String(ids[i])
        const meta = await publicGet<PublicTrack>(`/track/${id}`)
        const path = join(destDir, `${String(i + 1).padStart(3, '0')}-${id}.${FORMAT_EXT[format]}`)
        await downloadTrack(id, format, path, (got, total) => {
          if (total > 0) onProgress?.(Math.round(((i + got / total) / ids.length) * 100))
        })
        files.push({ path, hint: hintFrom(meta) })
      }
      onProgress?.(100)
      return files
    },

    async browse(query) {
      const q = encodeURIComponent(`${query.artistName} ${query.title}`.trim())
      if (query.kind === 'track') {
        const res = await publicGet<{ data?: PublicTrack[] }>(`/search?q=${q}&limit=12`)
        const out: SourceCandidate[] = []
        for (const t of (res.data ?? []).filter((t) => t.readable !== false).slice(0, 10)) {
          const format = await bestFormat(String(t.id)).catch(() => null)
          if (!format) continue
          out.push(trackCandidate(t, format))
        }
        return out
      }
      const res = await publicGet<{ data?: PublicAlbum[] }>(`/search/album?q=${q}&limit=10`)
      const tier = await bestTier()
      return (res.data ?? []).map((a) => albumCandidate(a, tier))
    },

    async fromLink(url, kind) {
      const m = url.match(
        /^https?:\/\/(?:www\.)?deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(track|album)\/(\d{1,12})(?:[/?#]|$)/i,
      )
      if (!m) return null
      const [, type, id] = m
      if (type?.toLowerCase() === 'track') {
        if (kind === 'album')
          throw new Error('That is a Deezer song link; this download is an album')
        const t = await publicGet<PublicTrack>(`/track/${id}`)
        if (!t?.id) throw new Error('Deezer has no track with that link')
        const format = await bestFormat(String(t.id))
        if (!format) throw new Error('That Deezer track is not playable on this account')
        return trackCandidate(t, format)
      }
      if (kind === 'track') throw new Error('That is a Deezer album link; this download is a song')
      const a = await publicGet<PublicAlbum>(`/album/${id}`)
      if (!a?.id) throw new Error('Deezer has no album with that link')
      return albumCandidate(a, await bestTier())
    },

    async testConnection() {
      try {
        session = null
        const s = await getSession()
        const best = FORMAT_TIER[s.formats.at(-1) ?? 'MP3_128']
        return { success: true, message: `Connected to ${s.offer} (best quality: ${best})` }
      } catch (err) {
        return { success: false, message: errMsg(err) }
      }
    },
  }
}
