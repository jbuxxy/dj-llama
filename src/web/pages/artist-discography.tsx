import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Disc3, Loader2, Plus, User as UserIcon } from 'lucide-react'
import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { toast } from 'sonner'
import { errMsg } from '@/core/validation'
import { queryKeys } from '@/web/lib/query-keys'
import { BackLink } from '../components/back-link'
import { DiscographyDialog, type DiscographyScope } from '../components/discography-dialog'
import { SimilarArtists } from '../components/similar-artists'
import { Button } from '../components/ui/button'
import { useMe } from '../hooks/use-me'
import {
  type ArtistRelease,
  type ArtistRequestDetail,
  createRequest,
  getRequestArtistDetail,
  type ReleaseKind,
} from '../lib/api'
import { requestOutcomeMessage } from '../lib/request-outcome'

// Sections in the order people look for them; live albums and
// compilations last, as they're rarely what someone's after.
const SECTION_PREVIEW = 8

const SECTIONS: Array<{ title: string; kinds: ReleaseKind[] }> = [
  { title: 'Albums', kinds: ['album'] },
  { title: 'EPs', kinds: ['ep'] },
  { title: 'Singles', kinds: ['single'] },
  { title: 'Live & Compilations', kinds: ['live', 'compilation'] },
]

/**
 * An artist's page: who they are and every release from Apple Music
 * (Deezer when Apple has nothing). The URL id is a catalog id from Search,
 * or a MusicBrainz id from Discover and the library.
 */
export function ArtistDiscographyPage() {
  const { mbid: id } = useParams<{ mbid: string }>()
  const queryClient = useQueryClient()
  const [confirmDiscography, setConfirmDiscography] = useState(false)
  const [openSections, setOpenSections] = useState<Set<string>>(new Set())
  // Albums requested this visit, so the row shows "Requested" instead of
  // offering the same request again.
  const [requestedIds, setRequestedIds] = useState<Set<string>>(new Set())
  const { admin, trusted } = useMe()

  const artistQuery = useQuery({
    queryKey: ['request-artist', id],
    queryFn: () => getRequestArtistDetail(id as string),
    enabled: !!id,
    staleTime: 10 * 60_000,
  })
  const artist = artistQuery.data

  const submit = useMutation({
    mutationFn: createRequest,
    onSuccess: (result, variables) => {
      const key = variables.albumId
      if (variables.kind === 'album' && key) setRequestedIds((prev) => new Set(prev).add(key))
      queryClient.invalidateQueries({ queryKey: queryKeys.requests.mine() })
      toast.success(requestOutcomeMessage(result))
    },
    onError: (err) => toast.error(errMsg(err)),
  })

  function requestAlbum(album: ArtistRelease) {
    if (!artist) return
    submit.mutate({
      kind: 'album',
      albumId: album.albumId,
      artistId: artist.artistId,
      artistMbid: artist.artistMbid,
      artistName: artist.artistName,
      albumTitle: album.title,
      coverUrl: album.coverUrl,
    })
  }

  function requestDiscography(scope: DiscographyScope) {
    if (!artist) return
    submit.mutate({
      kind: 'artist',
      artistId: artist.artistId,
      artistMbid: artist.artistMbid,
      artistName: artist.artistName,
      coverUrl: artist.coverUrl,
      monitorOption: scope,
      confirmed: true,
    })
    setConfirmDiscography(false)
  }

  return (
    <div className="max-w-3xl mx-auto px-4 py-6 space-y-6">
      <BackLink fallback="/requests" />

      {artistQuery.isLoading && (
        <div className="bg-surface border border-border rounded-lg p-4 h-24 animate-pulse" />
      )}

      {artistQuery.isError && (
        <p className="text-sm text-reject text-center pt-8">Couldn't find this artist</p>
      )}

      {artist && (
        <ArtistHeader
          artist={artist}
          busy={submit.isPending}
          onDiscography={() => setConfirmDiscography(true)}
        />
      )}

      {artist?.artistMbid && (
        <SimilarArtists mbid={artist.artistMbid} name={artist.artistName} limit={10} />
      )}

      {artist && artist.albums.length === 0 && (
        <p className="text-sm text-muted text-center pt-4">No releases found for this artist</p>
      )}

      {artist &&
        SECTIONS.map((section) => {
          const all = artist.albums.filter((a) => section.kinds.includes(a.kind))
          if (all.length === 0) return null
          // Albums always show in full; long lists of singles and the like
          // are cut so the page stays a page.
          const cut = section.title !== 'Albums' && !openSections.has(section.title)
          const rows = cut ? all.slice(0, SECTION_PREVIEW) : all
          return (
            <section key={section.title} className="space-y-2">
              <h2 className="text-sm font-semibold text-muted uppercase tracking-wide">
                {section.title} ({all.length})
              </h2>
              {rows.map((album) => (
                <div
                  key={album.albumId}
                  className="flex items-center gap-3 p-3 rounded-lg border border-border bg-surface"
                >
                  <AlbumCover url={album.coverUrl} />
                  <Link
                    to={`/requests/album/${album.albumId}`}
                    className="flex-1 min-w-0 hover:underline"
                  >
                    <p className="text-sm font-medium text-text truncate">{album.title}</p>
                    <p className="text-xs text-muted truncate">
                      {album.releaseDate?.slice(0, 4) ?? ''}
                      {album.trackCount
                        ? ` · ${album.trackCount} song${album.trackCount === 1 ? '' : 's'}`
                        : ''}
                    </p>
                  </Link>
                  {album.owned ? (
                    <span className="text-xs px-2 py-0.5 rounded-full bg-approve/15 text-approve whitespace-nowrap">
                      In Library
                    </span>
                  ) : requestedIds.has(album.albumId) ? (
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
                      {submit.isPending && submit.variables?.albumId === album.albumId ? (
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <Plus size={14} aria-hidden="true" />
                      )}
                      Request
                    </Button>
                  )}
                </div>
              ))}
              {rows.length < all.length && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full"
                  onClick={() => setOpenSections((prev) => new Set(prev).add(section.title))}
                >
                  Show all {all.length}
                </Button>
              )}
            </section>
          )
        })}

      {confirmDiscography && artist && (
        <DiscographyDialog
          artistId={artist.artistId}
          artistName={artist.artistName}
          mode="request"
          startsNow={admin}
          onConfirm={requestDiscography}
          onCancel={() => setConfirmDiscography(false)}
        />
      )}
    </div>
  )
}

function ArtistHeader({
  artist,
  busy,
  onDiscography,
}: {
  artist: ArtistRequestDetail
  busy: boolean
  onDiscography: () => void
}) {
  const studio = artist.albums.filter((a) => a.kind === 'album')
  const owned = studio.filter((a) => a.owned).length
  return (
    <div className="flex flex-wrap items-center gap-4 p-4 rounded-lg border border-border bg-surface">
      {artist.coverUrl ? (
        <img
          src={artist.coverUrl}
          alt=""
          className="w-16 h-16 rounded-full object-cover flex-shrink-0"
        />
      ) : (
        <div className="w-16 h-16 rounded-full bg-bg flex items-center justify-center flex-shrink-0">
          <UserIcon size={28} className="text-muted" />
        </div>
      )}
      <div className="flex-1 min-w-0">
        <h1 className="text-xl font-bold text-text truncate">{artist.artistName}</h1>
        {artist.genres.length > 0 && (
          <p className="text-xs text-muted truncate">{artist.genres.slice(0, 4).join(', ')}</p>
        )}
        {studio.length > 0 && (
          <p className="text-xs text-muted">
            You own {owned} of {studio.length} studio album{studio.length === 1 ? '' : 's'}
          </p>
        )}
      </div>
      <Button size="sm" variant="outline" onClick={onDiscography} disabled={busy}>
        <Plus size={14} aria-hidden="true" />
        Whole Discography...
      </Button>
    </div>
  )
}

/** The album's cover, with the disc icon when there isn't one. */
function AlbumCover({ url }: { url?: string }) {
  const [failed, setFailed] = useState(false)
  if (!url || failed) {
    return (
      <div className="w-10 h-10 rounded bg-bg flex items-center justify-center flex-shrink-0">
        <Disc3 size={18} className="text-muted" aria-hidden="true" />
      </div>
    )
  }
  return (
    <img
      src={url.replace(/\/600x600/, '/200x200')}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className="w-10 h-10 rounded object-cover flex-shrink-0 bg-bg"
    />
  )
}
