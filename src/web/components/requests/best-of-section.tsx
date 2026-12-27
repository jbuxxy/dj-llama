import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Plus, Snowflake } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { errMsg } from '@/core/validation'
import { queryKeys } from '@/web/lib/query-keys'
import { useMe } from '../../hooks/use-me'
import { markRequested, useRequested } from '../../hooks/use-requested'
import {
  type ArtistRequestDetail,
  type BestOfAlbumView,
  type CreateRequestInput,
  createRequest,
  getArtistBestOf,
  type SeasonalAlbumView,
  type TopSongView,
} from '../../lib/api'
import { requestOutcomeMessage } from '../../lib/request-outcome'
import { ConfirmDialog } from '../confirm-dialog'
import { Button } from '../ui/button'
import { Skeleton } from '../ui/skeleton'
import { AlbumCover } from './album-cover'
import { RequestedBadge } from './requested-badge'

// The artist page's best-of: the album with most of their popular songs, a
// few others, or the songs themselves when there's no such album.

const facts = (a: SeasonalAlbumView) =>
  [a.releaseDate?.slice(0, 4), `${a.songs} songs`].filter(Boolean).join(' · ')
const covers = (a: BestOfAlbumView) => `Has ${a.hits} of their ${a.of} most popular songs`

export function BestOfSection({ id, artist }: { id: string; artist: ArtistRequestDetail }) {
  const queryClient = useQueryClient()
  const requestedState = useRequested()
  const { trusted } = useMe()
  const [confirming, setConfirming] = useState(false)
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['request-artist', id, 'best-of'],
    queryFn: () => getArtistBestOf(id),
    staleTime: 10 * 60_000,
    retry: false,
  })

  const submit = useMutation({
    mutationFn: createRequest,
    onSuccess: (result, input) => {
      markRequested(queryClient, input, result.status)
      void queryClient.invalidateQueries({ queryKey: queryKeys.requests.mine() })
      toast.success(requestOutcomeMessage(result))
    },
    onError: (err) => toast.error(errMsg(err)),
  })
  const submitAll = useMutation({
    mutationFn: async (songs: TopSongView[]) => {
      const failed: string[] = []
      for (const s of songs) {
        const input = songInput(s)
        try {
          markRequested(queryClient, input, (await createRequest(input)).status)
        } catch {
          failed.push(s.title)
        }
      }
      return { sent: songs.length - failed.length, failed }
    },
    onSuccess: ({ sent, failed }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.requests.mine() })
      if (sent > 0) {
        toast.success(
          `${sent} ${sent === 1 ? 'song' : 'songs'} ${trusted ? 'requested' : 'sent to an admin for approval'}`,
        )
      }
      if (failed.length > 0) toast.error(`Couldn't request: ${failed.join(', ')}`)
    },
  })
  const busy = submit.isPending || submitAll.isPending

  const albumInput = (a: SeasonalAlbumView): CreateRequestInput => ({
    kind: 'album',
    albumId: a.albumId,
    artistId: artist.artistId,
    artistMbid: artist.artistMbid,
    artistName: artist.artistName,
    albumTitle: a.title,
    coverUrl: a.coverUrl,
  })
  const songInput = (s: TopSongView): CreateRequestInput => ({
    kind: 'track',
    artistName: s.artistName,
    trackTitle: s.title,
    isrc: s.isrc,
    durationMs: s.durationMs,
    coverUrl: s.coverUrl,
    albumTitle: s.albumTitle,
  })

  function action(input: CreateRequestInput, owned: boolean, name: string) {
    const state = requestedState(input)
    if (owned) return <RequestedBadge state="in_library" />
    const submitting =
      submit.isPending &&
      submit.variables?.albumId === input.albumId &&
      submit.variables?.trackTitle === input.trackTitle
    if (state && !submitting) return <RequestedBadge state={state} />
    return (
      <Button
        size="sm"
        variant="outline"
        className="shrink-0"
        onClick={() => submit.mutate(input)}
        disabled={busy}
        aria-label={`Request ${name} (Best Of)`}
        title={trusted ? 'Download this' : 'Ask an admin for this'}
      >
        {submitting ? (
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
        ) : (
          <Plus size={14} aria-hidden="true" />
        )}
        Request
      </Button>
    )
  }

  const [pick, ...others] = data?.albums ?? []
  const songs = data?.topSongs ?? []
  const wanted = songs.filter((s) => !s.owned && !requestedState(songInput(s)))
  const seasonal = data?.seasonal
  if (data && !pick && !seasonal && songs.length === 0) return null

  return (
    <section className="space-y-2" aria-labelledby="best-of-heading">
      <h2 id="best-of-heading" className="text-sm font-semibold text-muted uppercase tracking-wide">
        Best Of
      </h2>
      {isLoading && <Skeleton className="h-28 w-full rounded-lg" />}
      {isError && (
        <p className="text-sm text-muted flex items-center gap-2">
          Couldn't look up best-of albums.
          <Button size="sm" variant="outline" onClick={() => void refetch()}>
            Retry
          </Button>
        </p>
      )}

      {pick && (
        <div className="flex items-start gap-4 p-4 rounded-lg border border-accent/40 bg-accent/5">
          <AlbumCover url={pick.coverUrl} large />
          <div className="flex-1 min-w-0 space-y-1">
            <Link to={`/requests/album/${pick.albumId}`} className="hover:underline">
              <p className="font-medium text-text break-words">{pick.title}</p>
            </Link>
            <p className="text-xs text-muted">{facts(pick)}</p>
            <p className="text-sm text-text">{covers(pick)}</p>
            {pick.missing.length > 0 && (
              <p className="text-xs text-muted break-words">Not on it: {pick.missing.join(', ')}</p>
            )}
            <div className="pt-1">{action(albumInput(pick), pick.owned, pick.title)}</div>
          </div>
        </div>
      )}
      {seasonal && (
        <div className="flex items-center gap-3 p-3 rounded-lg border border-accent/40 bg-surface">
          <AlbumCover url={seasonal.coverUrl} />
          <Link
            to={`/requests/album/${seasonal.albumId}`}
            className="flex-1 min-w-0 hover:underline"
          >
            <p className="flex items-center gap-1 text-xs text-accent">
              <Snowflake size={12} aria-hidden="true" />
              For the holidays
            </p>
            <p className="text-sm font-medium text-text truncate">{seasonal.title}</p>
            <p className="text-xs text-muted truncate">{facts(seasonal)}</p>
          </Link>
          {action(albumInput(seasonal), seasonal.owned, seasonal.title)}
        </div>
      )}
      {others.map((a) => (
        <div
          key={a.albumId}
          className="flex items-center gap-3 p-3 rounded-lg border border-border bg-surface"
        >
          <AlbumCover url={a.coverUrl} />
          <Link to={`/requests/album/${a.albumId}`} className="flex-1 min-w-0 hover:underline">
            <p className="text-sm font-medium text-text truncate">{a.title}</p>
            <p className="text-xs text-muted truncate">
              {facts(a)} · {a.hits} of top {a.of}
            </p>
          </Link>
          {action(albumInput(a), a.owned, a.title)}
        </div>
      ))}

      {data && !pick && songs.length > 0 && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-muted">No best-of album yet. Here are their top songs.</p>
            {wanted.length > 0 && (
              <Button size="sm" disabled={busy} onClick={() => setConfirming(true)}>
                {submitAll.isPending && (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                )}
                Get the missing ones ({wanted.length})
              </Button>
            )}
          </div>
          <ol className="divide-y divide-border rounded-lg border border-border bg-surface">
            {songs.map((s, i) => (
              <li key={s.trackId} className="flex items-center gap-3 px-3 py-2">
                <span className="w-5 text-right text-xs text-muted tabular-nums">{i + 1}</span>
                <AlbumCover url={s.coverUrl} />
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-text truncate">{s.title}</p>
                  <p className="text-xs text-muted truncate">{s.albumTitle ?? s.artistName}</p>
                </div>
                {action(songInput(s), s.owned, s.title)}
              </li>
            ))}
          </ol>
        </>
      )}

      {confirming && (
        <ConfirmDialog
          title={`Get ${wanted.length} ${wanted.length === 1 ? 'song' : 'songs'}?`}
          message="Each song looks for its original album first, so this can bring in several whole albums."
          confirmLabel={trusted ? 'Get them' : 'Ask an admin'}
          destructive={false}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false)
            submitAll.mutate(wanted)
          }}
        />
      )}
    </section>
  )
}
