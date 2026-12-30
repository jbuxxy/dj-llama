import { mkdir, readdir, realpath, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { exists, moveFile, playsThrough, writeWithTagsOf } from '@/core/acquire/import'
import { toPlexPath } from '@/core/acquire/plex-folder'
import { errMsg } from '@/core/validation'
import type { Database } from '@/db'
import { deleteLibraryTrack, upsertLibraryTrack } from '@/db/queries/downloads'
import {
  addIgnore,
  addTrash,
  cancelUpgradesOf,
  countByFolder,
  deleteTrash,
  getTrackByPath,
  getTrash,
  hasActiveUpgrade,
  listCoverPaths,
  listDuplicateCandidates,
  listExpiredTrash,
  listIgnores,
  listTrash,
  removeIgnore,
  repointPlaylistTracks,
  setTrashPath,
  type TrashRow,
} from '@/db/queries/duplicates'
import {
  dropEmptyAlbums,
  keepUnmonitored,
  listTracksByIds,
  monitorOwned,
} from '@/db/queries/unmonitored'
import type { libraryTracks } from '@/db/schema'
import {
  createPlexPlaylistEditor,
  type PlaylistUse,
  type PlexPlaylistEditor,
  usesOnly,
} from './duplicate-playlists'
import {
  betterSingle,
  type DuplicateCopy,
  type DuplicateSet,
  removableFor,
  type SetWarnings,
  warningsFor,
} from './duplicate-rules'
import { findDuplicateSets, type LibraryTrackRow } from './duplicates'
import { embeddedCover } from './embedded-cover'
import { plexCover } from './plex-cover'

/** The same path but for the extension. */
const sameName = (a: string, b: string) =>
  a !== b && a.replace(/\.[^./]+$/, '') === b.replace(/\.[^./]+$/, '')

// Library > Duplicates: review copies of the same song, keep one, and move
// the rest to a trash folder. For each set, in this order: check the master
// is a healthy file, point every playlist at it, confirm that with Plex, and
// only then move files. Any failure leaves that set's files where they are.
// When a single being removed sounds better than the album's copy, or that copy
// is damaged, the single's audio goes on the album under the master's name and
// tags, and the album's old file goes to the trash.

/** Hidden, so library scans (ours and Plex's) skip it; on the music disk, so moving is instant. */
export const TRASH_DIR = '.djllama-trash'
export const TRASH_DAYS = 30
const PLAYLIST_CACHE_MS = 10 * 60_000

export type PlexAccount = { name: string; url: string; token: string }
export type PlexView =
  | { status: 'none' }
  | { status: 'unmapped'; problem: string }
  | { status: 'ok'; plexPath: string; sectionKeys: string[] }

export type Decision = { setId: string; masterId: number; removeIds: number[] }

export type SetResult = {
  setId: string
  title: string
  ok: boolean
  removed: number
  error?: string
}
export type ResolveJob = {
  running: boolean
  total: number
  results: SetResult[]
  error?: string
}

export type DuplicatesDeps = {
  db: Database
  musicRoot: () => Promise<string | null>
  /** How Plex sees the music folder. */
  plex: () => Promise<PlexView>
  /** The server to ask for artwork, when the files have none. */
  plexServer?: () => Promise<{ url: string; token: string } | null>
  /** Every Plex account whose playlists can be read and changed. */
  accounts: () => Promise<PlexAccount[]>
  /** People on the server whose playlists can't be seen from here. */
  unlinkedUsers: () => Promise<number>
  /** Run with no playlist generation going on at the same time. */
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>
  /** Ask Plex to look at the folders holding these paths. */
  scan: (paths: string[]) => Promise<void>
  editor?: (account: PlexAccount) => PlexPlaylistEditor
  log?: (m: string) => void
}

type AccountPlaylists = { account: PlexAccount; editor: PlexPlaylistEditor; lists: PlaylistUse[] }
type PlaylistIndex = {
  accounts: AccountPlaylists[]
  unreadable: Array<{ name: string; error: string }>
}

/** Files to look in for a cover: some albums have none at all. */
const COVER_TRIES = 4

export class DuplicatesError extends Error {}

export function createDuplicatesService(deps: DuplicatesDeps) {
  const log = deps.log ?? ((m: string) => console.log(`[duplicates] ${m}`))
  const editorFor = deps.editor ?? createPlexPlaylistEditor
  let job: ResolveJob = { running: false, total: 0, results: [] }
  let cache: { at: number; index: PlaylistIndex } | null = null
  let loading: Promise<void> | null = null

  async function root(): Promise<string> {
    const r = (await deps.musicRoot())?.replace(/\/+$/, '')
    if (!r) throw new DuplicatesError('Set the music folder in Settings > Downloader first.')
    return r
  }

  async function coverFromPlex(path: string, music: string): Promise<Buffer | null> {
    const [server, view, track] = await Promise.all([
      deps.plexServer?.(),
      deps.plex(),
      getTrackByPath(deps.db, path),
    ])
    if (!server || view.status !== 'ok' || !track) return null
    const file = toPlexPath(path, music, view.plexPath)
    return plexCover({ ...server, sectionKeys: view.sectionKeys, title: track.title, file })
  }

  async function allSets(): Promise<{ sets: DuplicateSet[]; rows: Map<number, LibraryTrackRow> }> {
    const [rows, folders] = await Promise.all([
      listDuplicateCandidates(deps.db, await root()),
      countByFolder(deps.db),
    ])
    return { sets: findDuplicateSets(rows, folders), rows: new Map(rows.map((r) => [r.id, r])) }
  }

  async function readPlaylists(): Promise<PlaylistIndex> {
    const index: PlaylistIndex = { accounts: [], unreadable: [] }
    // One person can be reached through two tokens; count their playlists once.
    const seen = new Set<string>()
    for (const account of await deps.accounts()) {
      const editor = editorFor(account)
      try {
        const lists = (await editor.playlists()).filter((l) => {
          const key = `${account.url} ${l.playlistKey}`
          return !seen.has(key) && !!seen.add(key)
        })
        index.accounts.push({ account, editor, lists })
      } catch (err) {
        index.unreadable.push({ name: account.name, error: errMsg(err) })
      }
    }
    cache = { at: Date.now(), index }
    return index
  }

  /** Playlist names for the page: shown when known, refreshed in the background. */
  function warmPlaylists() {
    if (loading || (cache && Date.now() - cache.at < PLAYLIST_CACHE_MS)) return
    loading = readPlaylists()
      .then(() => undefined)
      .catch((err) => log(`could not read playlists: ${errMsg(err)}`))
      .finally(() => {
        loading = null
      })
  }

  async function plexPathMap(): Promise<((p: string) => string) | null> {
    const view = await deps.plex()
    if (view.status === 'none') return null
    if (view.status === 'unmapped') {
      throw new DuplicatesError(
        `Can't tell which Plex songs these files are, so playlists can't be protected. ${view.problem}`,
      )
    }
    const r = await root()
    return (p) => toPlexPath(p, r, view.plexPath)
  }

  function playlistsUsing(index: PlaylistIndex, plexPath: string) {
    const out: Array<{ user: string; title: string }> = []
    for (const a of index.accounts) {
      for (const l of a.lists) {
        if (l.files.some((f) => f.includes(plexPath.normalize('NFC')))) {
          out.push({ user: a.account.name, title: l.title })
        }
      }
    }
    return out
  }

  function pick(sets: Map<string, DuplicateSet>, d: Decision) {
    const set = sets.get(d.setId)
    if (!set) throw new DuplicatesError('This set changed since the page loaded. Review it again.')
    const master = set.copies.find((c) => c.id === d.masterId)
    const removed = set.copies.filter((c) => d.removeIds.includes(c.id))
    if (!master || removed.length !== new Set(d.removeIds).size || removed.length === 0) {
      throw new DuplicatesError('Pick a master and at least one other copy to remove.')
    }
    if (removed.includes(master)) throw new DuplicatesError("The master can't be removed.")
    return { set, master, removed }
  }

  async function list(opts: {
    kind: 'leftovers' | 'albums'
    q?: string
    folder?: string
    limit: number
    offset: number
  }) {
    const [{ sets }, ignores] = await Promise.all([allSets(), listIgnores(deps.db)])
    const ignored = ignores.map((i) => new Set(i.paths))
    const open = sets.filter((s) => !ignored.some((i) => s.copies.every((c) => i.has(c.path))))
    const isLeftover = (s: DuplicateSet) =>
      s.copies.some((c) => !c.onAlbum) || s.removeIds.length > 0
    const q = opts.q?.toLowerCase()
    const matching = open.filter(
      (s) =>
        (!q ||
          s.copies.some((c) =>
            `${c.artistName} ${c.title} ${c.albumTitle ?? ''}`.toLowerCase().includes(q),
          )) &&
        (!opts.folder || s.copies.some((c) => c.folder === opts.folder)),
    )
    // Songs with something marked come first, so finishing those doesn't leave
    // the first page full of songs that need a decision.
    const leftovers = matching
      .filter(isLeftover)
      .sort((a, b) => Number(b.removeIds.length > 0) - Number(a.removeIds.length > 0))
    // An album's own view lists everything on it.
    const chosen = opts.folder
      ? matching
      : opts.kind === 'leftovers'
        ? leftovers
        : matching.filter((s) => !isLeftover(s))
    warmPlaylists()
    const toPlex = await plexPathMap().catch(() => null)
    const index = cache?.index
    return {
      items: chosen.slice(opts.offset, opts.offset + opts.limit).map((s) => {
        const copies = s.copies.map((c) => ({
          ...c,
          playlists: index && toPlex ? playlistsUsing(index, toPlex(c.path)) : [],
        }))
        // Of two files that differ in extension alone Plex lists one: keep
        // the one it has in playlists, or they couldn't be switched over.
        const master = copies.find((c) => c.id === s.masterId)
        const listed =
          master && master.playlists.length === 0 && !s.mayDiffer
            ? copies.find(
                (c) =>
                  c.playlists.length > 0 &&
                  c.qualityTier === master.qualityTier &&
                  sameName(c.path, master.path),
              )
            : undefined
        return listed
          ? {
              ...s,
              copies,
              masterId: listed.id,
              removeIds: removableFor(s.copies, listed.id),
            }
          : { ...s, copies }
      }),
      total: chosen.length,
      counts: {
        leftovers: leftovers.length,
        albums: matching.length - leftovers.length,
        ignored: ignores.length,
      },
      playlistsReady: !!index,
    }
  }

  /** Exactly what confirming would do. */
  async function preview(decisions: Decision[]) {
    const { sets } = await allSets()
    const byId = new Map(sets.map((s) => [s.id, s]))
    const toPlex = await plexPathMap()
    const [index, unlinkedUsers] = await Promise.all([
      toPlex ? readPlaylists() : Promise.resolve({ accounts: [], unreadable: [] } as PlaylistIndex),
      deps.unlinkedUsers(),
    ])
    const items: Array<
      SetWarnings & {
        setId: string
        title: string
        master: DuplicateCopy
        removed: DuplicateCopy[]
      }
    > = []
    const playlists = new Map<string, { user: string; title: string; songs: number }>()
    for (const d of decisions) {
      const { set, master, removed } = pick(byId, d)
      items.push({
        setId: set.id,
        title: set.title,
        master,
        removed,
        ...warningsFor(set, master.id, d.removeIds),
      })
      if (!toPlex) continue
      const gone = new Set(removed.map((c) => toPlex(c.path).normalize('NFC')))
      for (const a of index.accounts) {
        for (const l of a.lists) {
          const songs = l.files.filter((f) => usesOnly(f, gone)).length
          if (songs === 0) continue
          const key = `${a.account.name}:${l.playlistKey}`
          const seen = playlists.get(key)
          if (seen) seen.songs += songs
          else playlists.set(key, { user: a.account.name, title: l.title, songs })
        }
      }
    }
    return {
      items,
      playlists: [...playlists.values()],
      unreadable: index.unreadable,
      unlinkedUsers,
    }
  }

  /** The trash entry's id, or null when the file was already gone. */
  async function moveToTrash(
    row: LibraryTrackRow,
    masterPath: string,
    musicRoot: string,
  ): Promise<number | null> {
    const st = await stat(row.path).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    })
    if (!st) {
      // Already gone from disk: only the record is left.
      await deleteLibraryTrack(deps.db, row.path)
      return null
    }
    const now = Date.now()
    const { id: _id, ...track } = row
    const entry = await addTrash(deps.db, {
      originalPath: row.path,
      trashPath: '',
      track,
      masterPath,
      sizeBytes: st.size,
      trashedAt: new Date(now),
      purgeAt: new Date(now + TRASH_DAYS * 24 * 60 * 60_000),
    })
    const trashPath = join(musicRoot, TRASH_DIR, `${entry.id}${extname(row.path)}`)
    try {
      await setTrashPath(deps.db, entry.id, trashPath)
      await moveFile(row.path, trashPath)
    } catch (err) {
      if (await exists(row.path)) {
        await rm(trashPath, { force: true }).catch(() => {})
        await deleteTrash(deps.db, entry.id)
      }
      throw err
    }
    await deleteLibraryTrack(deps.db, row.path)
    await cancelUpgradesOf(deps.db, row.path)
    // Only succeeds when nothing at all is left in the folder.
    await rmdir(dirname(row.path)).catch(() => {})
    log(`moved to trash: ${row.path}${masterPath ? ` (keeping ${masterPath})` : ''}`)
    return entry.id
  }

  /** The artist folder: an emptied album folder may be gone by the time Plex looks. */
  const scanTarget = (path: string, musicRoot: string) =>
    dirname(dirname(path)) === musicRoot ? path : dirname(path)

  /** The single to put in the master's place, or null to keep the master's own audio. */
  async function pickSwap(
    set: DuplicateSet,
    master: DuplicateCopy,
    removed: DuplicateCopy[],
    rows: Map<number, LibraryTrackRow>,
  ): Promise<DuplicateCopy | null> {
    const plays = (c: DuplicateCopy) => playsThrough(c.path, c.durationMs)
    // "Lossless" made from a lossy file only looks better.
    const honest = removed.filter((c) => !rows.get(c.id)?.suspectTranscode).map((c) => c.id)
    const better = betterSingle(set, master.id, honest)
    if (better && (await plays(better)).ok) return better
    const own = await plays(master)
    if (own.ok) return null
    if (master.onAlbum && !set.mayDiffer) {
      const singles = removed
        .filter((c) => !c.onAlbum && c !== better)
        .sort((a, b) => (b.bitrateKbps ?? 0) - (a.bitrateKbps ?? 0))
      for (const c of singles) if ((await plays(c)).ok) return c
    }
    throw new DuplicatesError(`The master doesn't play cleanly: ${own.reason}`)
  }

  const swappedPath = (master: DuplicateCopy, from: DuplicateCopy) =>
    master.path.slice(0, -extname(master.path).length) + extname(from.path).toLowerCase()

  /** Puts `from`'s audio at `dest`, the master's place, and the old master in the trash. */
  async function swapIn(
    from: LibraryTrackRow,
    master: LibraryTrackRow,
    dest: string,
    musicRoot: string,
  ): Promise<void> {
    const made = join(musicRoot, TRASH_DIR, `swap-${master.id}${extname(dest)}`)
    await mkdir(dirname(made), { recursive: true })
    try {
      const cover = (await embeddedCover(master.path))
        ? master.path
        : (await embeddedCover(from.path))
          ? from.path
          : null
      await writeWithTagsOf(from.path, master.path, cover, made, {
        artistName: master.artistName,
        albumArtist: master.albumArtist ?? undefined,
        albumTitle: master.albumTitle ?? master.title,
        title: master.title,
        trackNumber: master.trackNumber ?? undefined,
        discNumber: master.discNumber ?? undefined,
        year: master.releaseYear ? String(master.releaseYear) : undefined,
        isrc: master.isrc ?? undefined,
        releaseGroupMbid: master.releaseGroupMbid ?? undefined,
        albumArtistMbid: master.albumArtistMbid ?? undefined,
      })
      const ok = await playsThrough(made, from.durationMs)
      if (!ok.ok) throw new DuplicatesError(`The better copy couldn't be prepared: ${ok.reason}`)
      const entry = await moveToTrash(master, dest, musicRoot)
      try {
        await moveFile(made, dest)
      } catch (err) {
        if (entry) await restore(entry)
        throw err
      }
      const { id: _i, createdAt: _c, fileMtime: _m, upgradeCheckedAt: _u, ...track } = master
      await upsertLibraryTrack(deps.db, {
        ...track,
        path: dest,
        durationMs: from.durationMs,
        codec: from.codec,
        bitrateKbps: from.bitrateKbps,
        bitDepth: from.bitDepth,
        qualityTier: from.qualityTier,
        suspectTranscode: from.suspectTranscode,
        source: from.source,
        downloadId: from.downloadId,
      })
      log(`put the better copy on the album: ${from.path} -> ${dest}`)
    } finally {
      await rm(made, { force: true }).catch(() => {})
    }
  }

  async function resolveOne(
    d: Decision,
    ctx: {
      index: PlaylistIndex
      toPlex: ((p: string) => string) | null
      sections: string[]
      musicRoot: string
    },
  ): Promise<number> {
    // Fresh each time: an earlier set, or a download, may have changed things.
    const { sets, rows } = await allSets()
    const { set, master, removed } = pick(new Map(sets.map((s) => [s.id, s])), d)

    for (const c of [master, ...removed]) {
      if (!c.path.startsWith(`${ctx.musicRoot}/`)) {
        throw new DuplicatesError(`${c.path} is outside the music folder`)
      }
    }
    const size = (await stat(master.path).catch(() => null))?.size ?? 0
    if (size === 0) throw new DuplicatesError('The master file is missing or empty.')
    const real = await realpath(master.path)
    for (const c of removed) {
      if ((await realpath(c.path).catch(() => null)) === real) {
        throw new DuplicatesError('Two of these copies are the same file on disk.')
      }
    }
    const swap = await pickSwap(set, master, removed, rows)
    const dest = swap ? swappedPath(master, swap) : master.path
    if (dest !== master.path && (await exists(dest))) {
      throw new DuplicatesError('Another file already has the name the better copy would get.')
    }
    for (const c of removed) {
      if (!(await exists(c.path))) {
        throw new DuplicatesError(
          "One of these copies can't be found right now. Is a drive offline?",
        )
      }
    }
    const paths = removed.map((c) => c.path)
    if (await hasActiveUpgrade(deps.db, [master.path, ...paths])) {
      throw new DuplicatesError('A better copy is downloading right now. Try again shortly.')
    }

    if (ctx.toPlex) {
      const toPlex = ctx.toPlex
      const gone = new Set(paths.map((p) => toPlex(p).normalize('NFC')))
      const masterFile = toPlex(master.path)
      // Plex knows a song by its file name. With a new one (.mp3 to .flac) it
      // becomes a new song, which playlists would lose.
      if (
        dest !== master.path &&
        [master.path, ...paths].some((p) => playlistsUsing(ctx.index, toPlex(p)).length > 0)
      ) {
        throw new DuplicatesError(
          "The single is the better copy, but it's a different file type and the song is in a playlist, which would lose it. Choose the single as master to keep it.",
        )
      }
      for (const a of ctx.index.accounts) {
        const lists = a.lists.filter((l) => l.files.some((f) => usesOnly(f, gone)))
        if (lists.length === 0) continue
        const key = await a.editor.findByFile(ctx.sections, masterFile, master.title)
        if (!key) {
          throw new DuplicatesError(
            paths.some((p) => sameName(p, master.path))
              ? "Plex lists only one of two files with the same name, and it isn't the master. Choose the other copy as master."
              : "Plex doesn't know the master file yet. Try after its next scan.",
          )
        }
        for (const l of lists) {
          try {
            const replaced = await a.editor.swap(l.playlistKey, gone, key)
            await repointPlaylistTracks(deps.db, replaced, key)
          } catch (err) {
            throw new DuplicatesError(
              `Couldn't update ${a.account.name}'s playlist "${l.title}": ${errMsg(err)}`,
            )
          }
          // Later sets in this run see the playlist as it is now.
          l.files = l.files.map((f) => (usesOnly(f, gone) ? [masterFile.normalize('NFC')] : f))
        }
      }
    }

    if (swap) {
      const row = (c: DuplicateCopy) => rows.get(c.id) as LibraryTrackRow
      await swapIn(row(swap), row(master), dest, ctx.musicRoot)
      paths.push(dest)
    }
    for (const c of removed) {
      await moveToTrash(rows.get(c.id) as LibraryTrackRow, dest, ctx.musicRoot)
    }
    await deps
      .scan(paths.map((p) => scanTarget(p, ctx.musicRoot)))
      .catch((err) => log(`Plex scan not started: ${errMsg(err)}`))
    return removed.length
  }

  async function runJob(decisions: Decision[], allowUnreadable: boolean) {
    const current = job
    try {
      await deps.exclusive(async () => {
        const [view, musicRoot, toPlex] = [await deps.plex(), await root(), await plexPathMap()]
        const index = toPlex ? await readPlaylists() : { accounts: [], unreadable: [] }
        if (index.unreadable.length > 0 && !allowUnreadable) {
          throw new DuplicatesError(
            `Couldn't read playlists for ${index.unreadable.map((u) => u.name).join(', ')}. Nothing was removed.`,
          )
        }
        const sections = view.status === 'ok' ? view.sectionKeys : []
        for (const d of decisions) {
          const title = titles.get(d.setId) ?? ''
          try {
            const removed = await resolveOne(d, { index, toPlex, sections, musicRoot })
            current.results.push({ setId: d.setId, title, ok: true, removed })
          } catch (err) {
            log(`"${title}" left as it was: ${errMsg(err)}`)
            current.results.push({
              setId: d.setId,
              title,
              ok: false,
              removed: 0,
              error: errMsg(err),
            })
          }
        }
      })
    } catch (err) {
      current.error = errMsg(err)
    } finally {
      cache = null
      current.running = false
    }
  }
  let titles = new Map<string, string>()

  /** Starts in the background; follow it with job(). */
  async function resolve(decisions: Decision[], allowUnreadable: boolean): Promise<void> {
    if (job.running) throw new DuplicatesError('Already working on a batch. Wait for it to finish.')
    job = { running: true, total: decisions.length, results: [] }
    try {
      const { sets } = await allSets()
      const byId = new Map(sets.map((s) => [s.id, s]))
      for (const d of decisions) pick(byId, d)
      titles = new Map(sets.map((s) => [s.id, `${s.artistName} - ${s.title}`]))
    } catch (err) {
      job.running = false
      throw err
    }
    void runJob(decisions, allowUnreadable)
  }

  async function restore(id: number): Promise<void> {
    const entry = await getTrash(deps.db, id)
    if (!entry) throw new DuplicatesError('That file is no longer in the trash.')
    if (!(await exists(entry.trashPath))) {
      throw new DuplicatesError('The file is missing from the trash folder.')
    }
    if (await exists(entry.originalPath)) {
      // A better copy took its place under the same name: they trade places.
      const musicRoot = await root()
      const now =
        entry.masterPath === entry.originalPath
          ? await getTrackByPath(deps.db, entry.originalPath)
          : null
      if (!now) throw new DuplicatesError('Another file is in its place now.')
      await moveToTrash(now, entry.originalPath, musicRoot)
    }
    await moveFile(entry.trashPath, entry.originalPath)
    const {
      createdAt: _c,
      fileMtime: _m,
      upgradeCheckedAt: _u,
      downloadId: _d,
      missingSince: _ms,
      ...track
    } = entry.track as Partial<LibraryTrackRow>
    await upsertLibraryTrack(deps.db, track as typeof libraryTracks.$inferInsert)
    await monitorOwned(deps.db)
    await deleteTrash(deps.db, id)
    await deps
      .scan([entry.originalPath])
      .catch((err) => log(`Plex scan not started: ${errMsg(err)}`))
    log(`restored ${entry.originalPath}`)
  }

  /**
   * Delete songs from the library: files go to the trash, and nothing
   * automatic downloads them again. A missing song only leaves the list.
   */
  async function remove(ids: number[]): Promise<{ removed: number; failed: string[] }> {
    if (job.running)
      throw new DuplicatesError('Duplicates are being cleaned up. Try again shortly.')
    const musicRoot = await root()
    await readdir(musicRoot).catch(() => {
      throw new DuplicatesError("The music folder can't be read right now. Nothing was deleted.")
    })
    const rows = await listTracksByIds(deps.db, ids)
    if (rows.length === 0) throw new DuplicatesError('These songs are no longer in the library.')
    const paths = rows.map((r) => r.path)
    if (paths.some((p) => !p.startsWith(`${musicRoot}/`))) {
      throw new DuplicatesError('These files are outside the music folder.')
    }
    if (await hasActiveUpgrade(deps.db, paths)) {
      throw new DuplicatesError('A better copy is downloading right now. Try again shortly.')
    }
    const done: LibraryTrackRow[] = []
    const failed: string[] = []
    for (const row of rows) {
      try {
        const trashed = await moveToTrash(row, '', musicRoot)
        if (trashed == null) await cancelUpgradesOf(deps.db, row.path)
        done.push(row)
      } catch (err) {
        log(`could not delete ${row.path}: ${errMsg(err)}`)
        failed.push(row.title)
      }
    }
    await keepUnmonitored(deps.db, done, 'deleted')
    await dropEmptyAlbums(deps.db, done)
    if (done.length > 0) {
      await deps
        .scan([...new Set(done.map((r) => scanTarget(r.path, musicRoot)))])
        .catch((err) => log(`Plex scan not started: ${errMsg(err)}`))
    }
    return { removed: done.length, failed }
  }

  async function purge(entries: TrashRow[]): Promise<number> {
    const r = await root()
    let n = 0
    for (const e of entries) {
      // Only ever delete inside the trash folder.
      if (!e.trashPath.startsWith(`${r}/${TRASH_DIR}/`)) {
        log(`not deleting ${e.trashPath || e.originalPath}: outside the trash folder`)
        continue
      }
      // Out of reach (a drive offline): tried again next time.
      if (!(await exists(e.trashPath))) continue
      await rm(e.trashPath, { force: true })
      await deleteTrash(deps.db, e.id)
      n++
    }
    if (n > 0) log(`permanently deleted ${n} file(s) from the trash`)
    return n
  }

  return {
    list,
    preview,
    resolve,
    job: () => job,
    /** The cover inside one copy's file, a neighbour's on the album, or Plex's. */
    async cover(id: number): Promise<Buffer | null> {
      const music = `${await root()}/`
      const paths = (await listCoverPaths(deps.db, id)).filter((p) => p.startsWith(music))
      for (const path of paths.slice(0, COVER_TRIES)) {
        const cover = await embeddedCover(path)
        if (cover) return cover
      }
      return paths[0] ? coverFromPlex(paths[0], music.slice(0, -1)) : null
    },
    async ignore(setId: string) {
      const set = (await allSets()).sets.find((s) => s.id === setId)
      if (!set) throw new DuplicatesError('This set changed since the page loaded.')
      await addIgnore(deps.db, {
        title: set.title,
        artistName: set.artistName,
        paths: set.copies.map((c) => c.path),
      })
    },
    ignored: () => listIgnores(deps.db),
    unignore: (id: number) => removeIgnore(deps.db, id),
    trash: () => listTrash(deps.db),
    restore,
    remove,
    emptyTrash: async () => purge(await listTrash(deps.db)),
    /** Daily: files whose 30 days are up. */
    purgeExpired: async (now = new Date()) => {
      const expired = await listExpiredTrash(deps.db, now)
      return expired.length > 0 ? purge(expired) : 0
    },
  }
}

export type DuplicatesService = ReturnType<typeof createDuplicatesService>
