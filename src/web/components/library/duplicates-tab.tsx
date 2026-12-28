import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Disc3, ListMusic, RotateCcw, Trash2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { betterSingle, removableFor } from '@/core/library/duplicate-rules'
import { errMsg } from '@/core/validation'
import { useDebouncedValue } from '../../hooks/use-debounced-value'
import {
  type DuplicateCopyView,
  type DuplicateDecision,
  type DuplicateKind,
  type DuplicateSetView,
  duplicateCoverUrl,
  emptyDuplicateTrash,
  getDuplicateJob,
  getDuplicates,
  getDuplicateTrash,
  getIgnoredDuplicates,
  ignoreDuplicate,
  previewDuplicates,
  resolveDuplicates,
  restoreDuplicate,
  unignoreDuplicate,
} from '../../lib/api'
import { formatRelativeTime } from '../../lib/format-time'
import { ConfirmDialog } from '../confirm-dialog'
import { PagerBar } from '../pager-bar'
import { AlbumCover } from '../requests/album-cover'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Modal } from '../ui/modal'
import { Segmented } from '../ui/segmented'
import { Skeleton } from '../ui/skeleton'

// Library > Duplicates (admins): keep one copy of a song, move the rest to
// the trash. Nothing happens before the review dialog is confirmed.

type View = DuplicateKind | 'ignored' | 'trash'
type Choice = { masterId: number; removeIds: number[] }
type Album = { folder: string; title: string }

const PAGE = 25
const ALBUM_PAGE = 200
const TIERS: Record<string, string> = {
  hires: 'Hi-Res',
  lossless: 'Lossless',
  high: 'High',
  standard: 'Standard',
}
const HINT: Record<View, string> = {
  leftovers:
    'Singles you also have elsewhere. Only the singles are marked; other albums with the song are shown for reference.',
  albums:
    'The same song on more than one full album. Removing one leaves a gap in that album, so nothing is picked for you.',
  ignored: 'Sets you chose to leave alone. One comes back by itself if another copy turns up.',
  trash: 'Removed copies stay here for 30 days, still using disk space, then are deleted for good.',
}
const plural = (n: number, one: string) => `${n.toLocaleString()} ${n === 1 ? one : `${one}s`}`
const length = (ms: number | null) =>
  ms == null
    ? null
    : `${Math.floor(Math.round(ms / 1000) / 60)}:${String(Math.round(ms / 1000) % 60).padStart(2, '0')}`
const quality = (c: {
  qualityTier: string | null
  codec: string | null
  bitrateKbps: number | null
}) =>
  [
    TIERS[c.qualityTier ?? ''] ?? 'Unknown quality',
    c.codec?.toUpperCase(),
    c.bitrateKbps ? `${c.bitrateKbps} kbps` : null,
  ]
    .filter(Boolean)
    .join(' · ')

/** The suggestion, or the chosen album's copy when an album is the master. */
function defaultChoice(set: DuplicateSetView, album: Album | null): Choice {
  const own = album && set.copies.find((c) => c.folder === album.folder)
  if (!own) return { masterId: set.masterId, removeIds: set.removeIds }
  return { masterId: own.id, removeIds: set.mayDiffer ? [] : removableFor(set.copies, own.id) }
}

export function DuplicatesTab() {
  const qc = useQueryClient()
  const [view, setView] = useState<View>('leftovers')
  const [album, setAlbum] = useState<Album | null>(null)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [choices, setChoices] = useState<Record<string, Choice>>({})
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [reviewing, setReviewing] = useState<DuplicateDecision[] | null>(null)
  const q = useDebouncedValue(search.trim(), 250)
  const listing = view === 'leftovers' || view === 'albums'
  const size = album ? ALBUM_PAGE : PAGE

  const list = useQuery({
    queryKey: ['duplicates', 'list', listing ? view : 'leftovers', q, album?.folder, page],
    queryFn: () =>
      getDuplicates({
        kind: listing ? view : 'leftovers',
        q: album ? undefined : q || undefined,
        folder: album?.folder,
        limit: size,
        offset: page * size,
      }),
    placeholderData: keepPreviousData,
    // Playlist names are read from Plex in the background the first time.
    refetchInterval: (query) => (query.state.data?.playlistsReady === false ? 4_000 : false),
  })
  const job = useQuery({
    queryKey: ['duplicates', 'job'],
    queryFn: getDuplicateJob,
    refetchInterval: (query) => (query.state.data?.running ? 1_500 : false),
  })

  // Report a batch once, when it goes from running to done.
  const wasRunning = useRef(false)
  useEffect(() => {
    const j = job.data
    if (!j) return
    if (wasRunning.current && !j.running) {
      const removed = j.results.reduce((n, r) => n + r.removed, 0)
      const failed = j.results.filter((r) => !r.ok).length
      if (j.error) toast.error(j.error)
      else if (failed > 0)
        toast.warning(`${plural(failed, 'song')} left as they were. See why below.`)
      if (removed > 0)
        toast.success(`${plural(removed, 'copy').replace('copys', 'copies')} moved to the trash`)
      void qc.invalidateQueries({ queryKey: ['duplicates'] })
      void qc.invalidateQueries({ queryKey: ['library-summary'] })
    }
    wasRunning.current = j.running
  }, [job.data, qc])

  const ignore = useMutation({
    mutationFn: ignoreDuplicate,
    onSuccess: () => {
      toast.success('Ignored. Undo it any time under Ignored.')
      return qc.invalidateQueries({ queryKey: ['duplicates'] })
    },
    onError: (err) => toast.error(errMsg(err)),
  })

  function go(next: { view?: View; album?: Album | null; page?: number }) {
    if (next.view) setView(next.view)
    if (next.album !== undefined) setAlbum(next.album)
    setPage(next.page ?? 0)
    setSelected(new Set())
    setChoices({})
  }

  const items = list.data?.items ?? []
  const choiceFor = (s: DuplicateSetView) => choices[s.id] ?? defaultChoice(s, album)
  const ready = items.filter((s) => choiceFor(s).removeIds.length > 0)
  const picked = ready.filter((s) => selected.has(s.id))
  const running = !!job.data?.running
  const failures = running ? [] : (job.data?.results.filter((r) => !r.ok) ?? [])
  const counts = list.data?.counts

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Segmented<View>
          label="Duplicates view"
          size="sm"
          value={view}
          onChange={(v) => go({ view: v, album: null })}
          options={[
            {
              value: 'leftovers',
              label: 'Singles',
              count: album ? 0 : counts?.leftovers,
            },
            { value: 'albums', label: 'On several albums', count: album ? 0 : counts?.albums },
            { value: 'ignored', label: 'Ignored', count: counts?.ignored },
            { value: 'trash', label: 'Trash' },
          ]}
        />
        {listing && !album && (
          <Input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              go({})
            }}
            placeholder="Find a song, artist or album..."
            aria-label="Find duplicates"
            className="sm:w-72"
          />
        )}
      </div>

      {album ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-accent/40 bg-accent/5 px-4 py-3">
          <p className="text-sm text-text min-w-0">
            <span className="font-medium">{album.title}</span> is the master for every song on it.
          </p>
          <Button size="sm" variant="outline" onClick={() => go({ album: null })}>
            <X size={14} aria-hidden="true" className="mr-1" />
            Back to all
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted">{HINT[view]}</p>
      )}

      {running && (
        <p
          role="status"
          className="rounded-lg border border-border bg-surface px-4 py-3 text-sm text-text"
        >
          Updating playlists and moving files: {job.data?.results.length} of {job.data?.total}
        </p>
      )}
      {(failures.length > 0 || (!running && job.data?.error)) && (
        <div className="rounded-lg border border-reject/40 bg-reject/5 px-4 py-3 text-sm space-y-1">
          <p className="font-medium text-text">Left as they were last time</p>
          {job.data?.error && <p className="text-muted">{job.data.error}</p>}
          <ul className="space-y-0.5 text-muted">
            {failures.map((f) => (
              <li key={f.setId}>
                {f.title}: {f.error}
              </li>
            ))}
          </ul>
        </div>
      )}

      {view === 'ignored' ? (
        <IgnoredList />
      ) : view === 'trash' ? (
        <TrashList />
      ) : list.isLoading ? (
        <Skeleton className="h-64 w-full rounded-lg" />
      ) : list.isError ? (
        <p className="text-sm text-reject">{errMsg(list.error)}</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted">No duplicates here.</p>
      ) : (
        <>
          <div className="sticky top-0 z-10 flex items-center justify-between gap-3 bg-bg py-2">
            <label className="flex items-center gap-2 text-sm text-text">
              <input
                type="checkbox"
                className="accent-accent h-4 w-4"
                checked={ready.length > 0 && picked.length === ready.length}
                disabled={ready.length === 0}
                onChange={(e) =>
                  setSelected(new Set(e.target.checked ? ready.map((s) => s.id) : []))
                }
              />
              Select all {ready.length} marked on this page
            </label>
            <Button
              size="sm"
              disabled={picked.length === 0 || running}
              onClick={() => setReviewing(picked.map((s) => ({ setId: s.id, ...choiceFor(s) })))}
            >
              {picked.length > 0 ? `Review ${plural(picked.length, 'song')}` : 'Review'}
            </Button>
          </div>
          <ul className={`space-y-3 ${list.isPlaceholderData ? 'opacity-70' : ''}`}>
            {items.map((s) => (
              <SetCard
                key={s.id}
                set={s}
                choice={choiceFor(s)}
                selected={selected.has(s.id)}
                playlistsReady={!!list.data?.playlistsReady}
                albumMode={!!album}
                onSelect={(on) =>
                  setSelected((prev) => {
                    const next = new Set(prev)
                    if (on) next.add(s.id)
                    else next.delete(s.id)
                    return next
                  })
                }
                onChoice={(c) => setChoices((prev) => ({ ...prev, [s.id]: c }))}
                onAlbum={(c) =>
                  go({ album: { folder: c.folder, title: c.albumTitle ?? 'This album' } })
                }
                onIgnore={() => ignore.mutate(s.id)}
                busy={running || ignore.isPending}
              />
            ))}
          </ul>
          <PagerBar
            page={page}
            totalPages={Math.ceil((list.data?.total ?? 0) / size)}
            onPageChange={(p) => go({ page: p })}
          />
        </>
      )}

      {reviewing && (
        <ReviewDialog
          decisions={reviewing}
          onClose={() => setReviewing(null)}
          onStarted={() => {
            setReviewing(null)
            setSelected(new Set())
            wasRunning.current = true
            void qc.invalidateQueries({ queryKey: ['duplicates', 'job'] })
          }}
        />
      )}
    </div>
  )
}

function SetCard({
  set,
  choice,
  selected,
  playlistsReady,
  albumMode,
  onSelect,
  onChoice,
  onAlbum,
  onIgnore,
  busy,
}: {
  set: DuplicateSetView
  choice: Choice
  selected: boolean
  playlistsReady: boolean
  albumMode: boolean
  onSelect: (on: boolean) => void
  onChoice: (c: Choice) => void
  onAlbum: (c: DuplicateCopyView) => void
  onIgnore: () => void
  busy: boolean
}) {
  const nothing = choice.removeIds.length === 0
  const better = betterSingle(set, choice.masterId, choice.removeIds)
  return (
    <li className="rounded-lg border border-border bg-surface p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <label className="flex items-start gap-3 min-w-0">
          <input
            type="checkbox"
            className="accent-accent h-4 w-4 mt-1 shrink-0"
            checked={selected && !nothing}
            disabled={nothing}
            onChange={(e) => onSelect(e.target.checked)}
            aria-label={`Select ${set.title}`}
          />
          <span className="min-w-0">
            <span className="block text-sm font-medium text-text">{set.title}</span>
            <span className="block text-xs text-muted">{set.artistName}</span>
          </span>
        </label>
        <Button size="sm" variant="outline" onClick={onIgnore} disabled={busy}>
          Ignore
        </Button>
      </div>
      {set.mayDiffer && (
        <p className="text-xs text-muted">
          These may be different recordings, such as a remaster or a clean version. Listen before
          removing one.
        </p>
      )}
      {better && (
        <p className="text-xs text-muted">
          The single sounds better, so its audio takes the album copy's place. The album's old file
          goes to the trash.
        </p>
      )}
      {nothing && !set.mayDiffer && (
        <p className="text-xs text-muted">
          Nothing is marked here. Tick Remove on a copy to select this song.
        </p>
      )}
      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {set.copies.map((c) => {
          const master = c.id === choice.masterId
          const removing = choice.removeIds.includes(c.id)
          return (
            <li
              key={c.id}
              className={`rounded-md border p-3 space-y-2 ${master ? 'border-accent bg-accent/5' : 'border-border bg-bg'}`}
            >
              <div className="flex items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-xs text-text">
                  <input
                    type="radio"
                    name={`master-${set.id}`}
                    className="accent-accent"
                    checked={master}
                    onChange={() =>
                      onChoice({
                        masterId: c.id,
                        removeIds: set.mayDiffer ? [] : removableFor(set.copies, c.id),
                      })
                    }
                    aria-label={`Keep the copy from ${c.albumTitle ?? 'an unknown album'} as master`}
                  />
                  Master
                </label>
                {!master && (
                  <label className="flex items-center gap-2 text-xs text-text">
                    <input
                      type="checkbox"
                      className="accent-accent"
                      checked={removing}
                      onChange={(e) =>
                        onChoice({
                          ...choice,
                          removeIds: e.target.checked
                            ? [...choice.removeIds, c.id]
                            : choice.removeIds.filter((id) => id !== c.id),
                        })
                      }
                      aria-label={`Remove the copy from ${c.albumTitle ?? 'an unknown album'}`}
                    />
                    Remove
                  </label>
                )}
              </div>
              <div className={`flex gap-3 ${removing ? 'opacity-60' : ''}`}>
                <AlbumCover url={duplicateCoverUrl(c.id)} large />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-text break-words">
                    {c.albumTitle ?? 'Unknown album'}
                  </p>
                  <p className="text-sm text-text break-words">
                    {c.onAlbum && c.trackNumber ? `${c.trackNumber}. ` : ''}
                    {c.title}
                  </p>
                  <p className="text-xs text-muted">
                    {c.onAlbum ? `Album, ${plural(c.folderCount, 'song')}` : 'Single'}
                    {c.year ? ` · ${c.year}` : ''}
                  </p>
                  <p className="text-xs text-muted">
                    {[quality(c), length(c.durationMs)].filter(Boolean).join(' · ')}
                  </p>
                  <p
                    className="text-xs text-muted flex items-start gap-1 mt-1"
                    title={c.playlists.map((p) => `${p.title} (${p.user})`).join('\n')}
                  >
                    <ListMusic size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                    {!playlistsReady
                      ? 'Checking playlists...'
                      : c.playlists.length === 0
                        ? 'Not in a playlist'
                        : c.playlists.length <= 2
                          ? c.playlists.map((p) => p.title).join(', ')
                          : `${c.playlists[0]?.title} and ${c.playlists.length - 1} more`}
                  </p>
                </div>
              </div>
              {c.onAlbum && !albumMode && (
                <button
                  type="button"
                  onClick={() => onAlbum(c)}
                  className="inline-flex items-center gap-1 text-xs text-accent hover:underline"
                >
                  <Disc3 size={12} aria-hidden="true" />
                  Use this album as master
                </button>
              )}
            </li>
          )
        })}
      </ul>
    </li>
  )
}

function ReviewDialog({
  decisions,
  onClose,
  onStarted,
}: {
  decisions: DuplicateDecision[]
  onClose: () => void
  onStarted: () => void
}) {
  const [allowUnreadable, setAllowUnreadable] = useState(false)
  const preview = useQuery({
    queryKey: ['duplicates', 'preview', decisions],
    queryFn: () => previewDuplicates(decisions),
    gcTime: 0,
    staleTime: 0,
    retry: false,
  })
  const run = useMutation({
    mutationFn: () => resolveDuplicates(decisions, allowUnreadable),
    onSuccess: onStarted,
    onError: (err) => toast.error(errMsg(err)),
  })
  const p = preview.data
  const files = p?.items.reduce((n, i) => n + i.removed.length, 0) ?? 0
  const gaps = [...new Set(p?.items.flatMap((i) => i.gaps) ?? [])]
  const worse = p?.items.filter((i) => i.lowerQuality) ?? []
  const blocked = (p?.unreadable.length ?? 0) > 0 && !allowUnreadable

  return (
    <Modal
      title="Review before removing"
      size="lg"
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={!p || blocked || run.isPending}
            onClick={() => run.mutate()}
          >
            Move {plural(files, 'file')} to trash
          </Button>
        </>
      }
    >
      {preview.isLoading ? (
        <p className="text-sm text-muted">Reading everyone's playlists from Plex...</p>
      ) : preview.isError ? (
        <p className="text-sm text-reject">{errMsg(preview.error)}</p>
      ) : p ? (
        <>
          {(gaps.length > 0 ||
            worse.length > 0 ||
            p.unlinkedUsers > 0 ||
            p.unreadable.length > 0) && (
            <ul className="rounded-md border border-reject/40 bg-reject/5 p-3 text-sm text-text space-y-2">
              {gaps.length > 0 && <li>These albums will be missing a song: {gaps.join(', ')}.</li>}
              {worse.length > 0 && (
                <li>
                  The master sounds worse than a copy being removed:{' '}
                  {worse.map((w) => w.title).join(', ')}.
                </li>
              )}
              {p.unlinkedUsers > 0 && (
                <li>
                  {plural(p.unlinkedUsers, 'person').replace('persons', 'people')} on your server
                  {p.unlinkedUsers === 1 ? " hasn't" : " haven't"} linked Plex, so their playlists
                  can't be checked or updated. A removed copy would drop out of them.
                </li>
              )}
              {p.unreadable.length > 0 && (
                <li className="space-y-1">
                  <span className="block">
                    Couldn't read playlists for {p.unreadable.map((u) => u.name).join(', ')}.
                  </span>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      className="accent-accent"
                      checked={allowUnreadable}
                      onChange={(e) => setAllowUnreadable(e.target.checked)}
                    />
                    Go ahead without updating theirs
                  </label>
                </li>
              )}
            </ul>
          )}

          <section className="space-y-1">
            <h3 className="text-sm font-medium text-text">Playlists that switch to the master</h3>
            {p.playlists.length === 0 ? (
              <p className="text-sm text-muted">None use these copies.</p>
            ) : (
              <ul className="text-sm text-muted">
                {p.playlists.map((l) => (
                  <li key={`${l.user}-${l.title}`}>
                    {l.title} ({l.user}): {plural(l.songs, 'song')}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-medium text-text">Files</h3>
            <ul className="space-y-3">
              {p.items.map((i) => (
                <li key={i.setId} className="text-xs space-y-1">
                  <p className="text-sm text-text">{i.title}</p>
                  <p className="text-muted break-all">
                    <Badge variant="success">Keep</Badge> {i.master.path}
                  </p>
                  {i.swapFrom && (
                    <p className="text-muted">
                      With the better audio from {i.swapFrom.albumTitle ?? 'the single'} (
                      {quality(i.swapFrom)}). The album's old file goes to the trash.
                    </p>
                  )}
                  {i.removed.map((c) => (
                    <p key={c.id} className="text-muted break-all">
                      <Badge variant="destructive">Trash</Badge> {c.path}
                    </p>
                  ))}
                </li>
              ))}
            </ul>
          </section>
          <p className="text-xs text-muted">
            Playlists are switched and checked first. If one can't be updated, that song's files
            stay where they are. If an album's copy turns out to be damaged, a healthy single being
            removed takes its place. You can restore from the trash for 30 days, but restoring
            doesn't change playlists back.
          </p>
        </>
      ) : null}
    </Modal>
  )
}

function IgnoredList() {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({
    queryKey: ['duplicates', 'ignored'],
    queryFn: getIgnoredDuplicates,
  })
  const undo = useMutation({
    mutationFn: unignoreDuplicate,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['duplicates'] }),
    onError: (err) => toast.error(errMsg(err)),
  })
  if (isLoading) return <Skeleton className="h-32 w-full rounded-lg" />
  if (!data?.items.length) return <p className="text-sm text-muted">Nothing ignored.</p>
  return (
    <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
      {data.items.map((i) => (
        <li key={i.id} className="flex items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0">
            <p className="text-sm text-text truncate">{i.title}</p>
            <p className="text-xs text-muted">
              {i.artistName} · {i.paths.length} copies · ignored {formatRelativeTime(i.createdAt)}
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={undo.isPending}
            onClick={() => undo.mutate(i.id)}
          >
            Undo
          </Button>
        </li>
      ))}
    </ul>
  )
}

function TrashList() {
  const qc = useQueryClient()
  const [emptying, setEmptying] = useState(false)
  const { data, isLoading } = useQuery({
    queryKey: ['duplicates', 'trash'],
    queryFn: getDuplicateTrash,
  })
  const refresh = () => qc.invalidateQueries({ queryKey: ['duplicates'] })
  const restore = useMutation({
    mutationFn: restoreDuplicate,
    onSuccess: () => {
      toast.success('Restored')
      return refresh()
    },
    onError: (err) => toast.error(errMsg(err)),
  })
  const empty = useMutation({
    mutationFn: emptyDuplicateTrash,
    onSuccess: (r) => {
      toast.success(`${plural(r.deleted, 'file')} deleted for good`)
      return refresh()
    },
    onError: (err) => toast.error(errMsg(err)),
  })
  if (isLoading) return <Skeleton className="h-32 w-full rounded-lg" />
  const items = data?.items ?? []
  if (items.length === 0) return <p className="text-sm text-muted">The trash is empty.</p>
  const mb = Math.round(items.reduce((n, i) => n + (i.sizeBytes ?? 0), 0) / 1_000_000)
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-text">
          {plural(items.length, 'file')}, {mb.toLocaleString()} MB
        </p>
        <Button size="sm" variant="outline" onClick={() => setEmptying(true)}>
          <Trash2 size={14} aria-hidden="true" className="mr-1" />
          Empty trash
        </Button>
      </div>
      <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
        {items.map((t) => (
          <li key={t.id} className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <p className="text-sm text-text truncate">{t.title}</p>
              <p className="text-xs text-muted">
                {t.artistName}
                {t.albumTitle ? ` · ${t.albumTitle}` : ''} · deleted for good on{' '}
                {new Date(t.purgeAt).toLocaleDateString()}
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={restore.isPending}
              onClick={() => restore.mutate(t.id)}
            >
              <RotateCcw size={14} aria-hidden="true" className="mr-1" />
              Restore
            </Button>
          </li>
        ))}
      </ul>
      {emptying && (
        <ConfirmDialog
          title="Empty the trash?"
          message={`This deletes ${plural(items.length, 'file')} for good. They can't be restored.`}
          confirmLabel="Delete for good"
          onCancel={() => setEmptying(false)}
          onConfirm={() => {
            setEmptying(false)
            empty.mutate()
          }}
        />
      )}
    </div>
  )
}
