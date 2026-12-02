import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Disc3, Loader2, Plus, User as UserIcon } from 'lucide-react'
import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { toast } from 'sonner'
import { errMsg } from '@/core/validation'
import { queryKeys } from '@/web/lib/query-keys'
import { BackLink } from '../components/back-link'
import { DiscographyDialog, type DiscographyScope } from '../components/discography-dialog'
import { LibraryAlbumCoverageBadge } from '../components/library-album-coverage-badge'
import { SimilarArtists } from '../components/similar-artists'
import { Button } from '../components/ui/button'
import { useMe } from '../hooks/use-me'
import {
  createRequest,
  getAlbums,
  getLibraryAlbumCoverage,
  getRequestArtistDetail,
  type ReleaseGroup,
} from '../lib/api'
import { requestOutcomeMessage } from '../lib/request-outcome'

export function ArtistDiscographyPage() {
  const { mbid } = useParams<{ mbid: string }>()
  const queryClient = useQueryClient()
  const [confirmDiscography, setConfirmDiscography] = useState(false)
  // Albums requested this visit, so the row shows "Requested" instead of
  // offering the same request again.
  const [requestedIds, setRequestedIds] = useState<Set<string>>(new Set())
  const { admin, trusted } = useMe()

  const artistQuery = useQuery({
    queryKey: ['request-artist', mbid],
    queryFn: () => getRequestArtistDetail(mbid as string),
    enabled: !!mbid,
  })

  const albumsQuery = useQuery({
    queryKey: ['request-artist-albums', mbid],
    queryFn: () => getAlbums(mbid as string),
    enabled: !!mbid,
  })

  // Reused for both the header's aggregate badge and per-row "owned" marks,
  // rather than fetching coverage twice.
  const coverageQuery = useQuery({
    queryKey: ['library-album-coverage', mbid],
    queryFn: () => getLibraryAlbumCoverage(mbid as string),
    enabled: !!mbid,
    staleTime: 5 * 60_000,
  })
  const ownedAlbumMbids = new Set(coverageQuery.data?.owned.map((a) => a.albumMbid) ?? [])

  const submit = useMutation({
    mutationFn: createRequest,
    onSuccess: (result, variables) => {
      if (variables.kind === 'album' && variables.releaseGroupMbid) {
        const id = variables.releaseGroupMbid
        setRequestedIds((prev) => new Set(prev).add(id))
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.requests.mine() })
      toast.success(requestOutcomeMessage(result))
    },
    onError: (err) => toast.error(errMsg(err)),
  })

  function requestAlbum(album: ReleaseGroup) {
    if (!artistQuery.data || !mbid) return
    submit.mutate({
      kind: 'album',
      artistMbid: mbid,
      artistName: artistQuery.data.artistName,
      releaseGroupMbid: album.id,
      albumTitle: album.title,
    })
  }

  function requestDiscography(scope: DiscographyScope) {
    if (!artistQuery.data || !mbid) return
    submit.mutate({
      kind: 'artist',
      artistMbid: mbid,
      artistName: artistQuery.data.artistName,
      monitorOption: scope,
      confirmed: true,
    })
    setConfirmDiscography(false)
  }

  const albums = [...(albumsQuery.data ?? [])].sort((a, b) => {
    const ay = a.firstReleaseDate ? Number.parseInt(a.firstReleaseDate.slice(0, 4), 10) : 9999
    const by = b.firstReleaseDate ? Number.parseInt(b.firstReleaseDate.slice(0, 4), 10) : 9999
    return ay - by
  })

  return (
    <div className="max-w-3xl mx-auto px-4 py-6 space-y-6">
      <BackLink fallback="/requests" />

      {artistQuery.isLoading && (
        <div className="bg-surface border border-border rounded-lg p-4 h-24 animate-pulse" />
      )}

      {artistQuery.isError && (
        <p className="text-sm text-reject text-center pt-8">Failed to load artist</p>
      )}

      {artistQuery.data && (
        <div className="flex items-center gap-4 p-4 rounded-lg border border-border bg-surface">
          {artistQuery.data.coverUrl ? (
            <img
              src={artistQuery.data.coverUrl}
              alt=""
              className="w-16 h-16 rounded-full object-cover flex-shrink-0"
            />
          ) : (
            <div className="w-16 h-16 rounded-full bg-bg flex items-center justify-center flex-shrink-0">
              <UserIcon size={28} className="text-muted" />
            </div>
          )}
          <div className="flex-1 min-w-0">
            <h1 className="text-xl font-bold text-text truncate">{artistQuery.data.artistName}</h1>
            {artistQuery.data.genres.length > 0 && (
              <p className="text-xs text-muted truncate">
                {artistQuery.data.genres.slice(0, 4).join(', ')}
              </p>
            )}
            <LibraryAlbumCoverageBadge artistMbid={mbid as string} />
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setConfirmDiscography(true)}
            disabled={submit.isPending}
          >
            <Plus size={14} aria-hidden="true" />
            Whole Discography...
          </Button>
        </div>
      )}

      {artistQuery.data && mbid && (
        <SimilarArtists mbid={mbid} name={artistQuery.data.artistName} limit={10} />
      )}

      {albumsQuery.isLoading && (
        <div className="grid gap-2">
          {['disc-skeleton-1', 'disc-skeleton-2', 'disc-skeleton-3'].map((key) => (
            <div
              key={key}
              className="bg-surface border border-border rounded-lg p-3 h-14 animate-pulse"
            />
          ))}
        </div>
      )}

      {albumsQuery.isError && (
        <p className="text-sm text-reject text-center pt-4">Failed to load discography</p>
      )}

      {!albumsQuery.isLoading && albums.length === 0 && (
        <p className="text-sm text-muted text-center pt-4">No albums found for this artist</p>
      )}

      {albums.length > 0 && (
        <div className="space-y-2">
          {albums.map((album) => (
            <div
              key={album.id}
              className="flex items-center gap-3 p-3 rounded-lg border border-border bg-surface"
            >
              <AlbumCover id={album.id} />
              <Link to={`/requests/album/${album.id}`} className="flex-1 min-w-0 hover:underline">
                <p className="text-sm font-medium text-text truncate">{album.title}</p>
                <p className="text-xs text-muted truncate">
                  {album.type}
                  {album.firstReleaseDate ? ` · ${album.firstReleaseDate.slice(0, 4)}` : ''}
                </p>
              </Link>
              {ownedAlbumMbids.has(album.id) ? (
                <span className="text-xs px-2 py-0.5 rounded-full bg-approve/15 text-approve whitespace-nowrap">
                  In Library
                </span>
              ) : requestedIds.has(album.id) ? (
                <span className="inline-flex items-center gap-1 text-xs text-approve whitespace-nowrap px-2">
                  <Check size={14} aria-hidden="true" />
                  Requested
                </span>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  className="shrink-0"
                  onClick={() => requestAlbum(album)}
                  disabled={submit.isPending}
                  aria-label={`Request ${album.title}`}
                  title={trusted ? 'Download this album' : 'Ask an admin for this album'}
                >
                  {submit.isPending && submit.variables?.releaseGroupMbid === album.id ? (
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Plus size={14} aria-hidden="true" />
                  )}
                  Request
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {confirmDiscography && artistQuery.data && mbid && (
        <DiscographyDialog
          artistMbid={mbid}
          artistName={artistQuery.data.artistName}
          mode="request"
          startsNow={admin}
          onConfirm={requestDiscography}
          onCancel={() => setConfirmDiscography(false)}
        />
      )}
    </div>
  )
}

/** Cover from the Cover Art Archive, with the disc icon when there isn't one. */
function AlbumCover({ id }: { id: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) {
    return (
      <div className="w-10 h-10 rounded bg-bg flex items-center justify-center flex-shrink-0">
        <Disc3 size={18} className="text-muted" aria-hidden="true" />
      </div>
    )
  }
  return (
    <img
      src={`https://coverartarchive.org/release-group/${id}/front-250`}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className="w-10 h-10 rounded object-cover flex-shrink-0 bg-bg"
    />
  )
}
