import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { toast } from 'sonner'
import { strategyPolicy } from '@/core/playlists/policy'
import { isHttpUrl } from '@/core/validation'
import { CollapsibleCard } from '../components/collapsible-card'
import { Hint } from '../components/hint'
import { ImportSettingsDialog } from '../components/import-playlist'
import { MissingTracksList } from '../components/missing-tracks-list'
import { PlaylistDownloadApproval } from '../components/playlist-download-approval'
import { EnergyArc, OrderToggle, TrackAudioBadges } from '../components/playlist-energy'
import { PlaylistForm } from '../components/playlist-form'
import {
  GenerateButton,
  PushToPlexButton,
  usePlaylistMenu,
} from '../components/playlist-row-actions'
import { ActionMenu } from '../components/ui/action-menu'
import { Button } from '../components/ui/button'
import { Loading } from '../components/ui/loading'
import { ACTIONS } from '../lib/action-vocab'
import {
  getPlaylist,
  getPlaylistMissingTracks,
  type PlaylistInsert,
  type PlaylistMissingTrack,
  type PlaylistRow,
  type PlaylistTrackRow,
  updatePlaylistApi,
} from '../lib/api'
import { formatPlaylistRelativeTime, formatSchedule, strategyBadge } from '../lib/playlist-format'

const SOURCE_BADGES: Record<string, { label: string; className: string }> = {
  local: { label: 'Local', className: 'bg-surface text-muted border border-border' },
  spotify: { label: 'Spotify', className: 'bg-green-500/15 text-green-400' },
  deezer: { label: 'Deezer', className: 'bg-purple-500/15 text-purple-400' },
  musicbrainz: { label: 'MusicBrainz', className: 'bg-blue-500/15 text-blue-400' },
}

function detectSource(track: PlaylistTrackRow): string {
  if (track.localPath) return 'local'
  if (track.spotifyUri) return 'spotify'
  if (track.deezerId) return 'deezer'
  if (track.mbid) return 'musicbrainz'
  return 'local'
}

function DetailSkeleton() {
  return (
    <div className="p-6 max-w-4xl mx-auto">
      <Loading className="h-[60vh] bg-transparent" />
    </div>
  )
}

// Imports mirror a source playlist into Plex, so what matters per track is
// whether it's in the library yet, not where the metadata came from.
const IMPORT_BADGES = {
  found: { label: 'In Library', className: 'bg-accent/15 text-accent' },
  missing: { label: 'Missing', className: 'bg-amber-500/15 text-amber-400' },
}

const trackKey = (artistName: string, trackName: string | null) =>
  `${artistName.toLowerCase()}::${(trackName ?? '').toLowerCase()}`

function TrackRow({
  track,
  index,
  missing,
}: {
  track: PlaylistTrackRow
  index: number
  /** Imports only: undefined = not an import, null = matched in Plex. */
  missing?: PlaylistMissingTrack | null
}) {
  const source = detectSource(track)
  const badge =
    missing !== undefined
      ? IMPORT_BADGES[missing ? 'missing' : 'found']
      : (SOURCE_BADGES[source] ?? {
          label: source,
          className: 'bg-surface text-muted border border-border',
        })
  const requesting = missing?.resolvedAlbumTitle

  return (
    <div className="flex items-center gap-3 px-3 py-2 rounded-lg hover:bg-surface transition-colors">
      <span className="w-6 text-right text-xs text-muted shrink-0">{index + 1}</span>
      <div className="flex-1 min-w-0">
        <p className="text-sm text-text truncate">
          {track.trackName ?? <span className="text-muted italic">Unknown track</span>}
        </p>
        <p className="text-xs text-muted truncate">
          {track.artistName}
          {requesting && ` · Requesting ${requesting}`}
        </p>
      </div>
      <TrackAudioBadges audio={track.audio} />
      <span
        className={`shrink-0 text-micro font-medium px-1.5 py-0.5 rounded ${badge.className}`}
        title={
          missing
            ? missing.reason === 'search_error'
              ? 'Plex search failed last sync -- this may resolve on its own next sync.'
              : 'Not in your Plex library yet -- DJ Llama downloads it.'
            : undefined
        }
      >
        {badge.label}
      </span>
    </div>
  )
}

function countMissing(
  tracks: PlaylistTrackRow[],
  missingByKey: Map<string, PlaylistMissingTrack>,
): number {
  return tracks.filter((t) => missingByKey.has(trackKey(t.artistName, t.trackName))).length
}

function PlaylistActions({
  playlist,
  onEdit,
  onSchedule,
  onRefetch,
  onDeleted,
}: {
  playlist: PlaylistRow
  onEdit?: () => void
  onSchedule?: () => void
  onRefetch: () => void
  onDeleted?: () => void
}) {
  const { items, dialogs } = usePlaylistMenu(playlist, { onSchedule, onDeleted })
  const section = strategyPolicy(playlist.strategy).section
  const pendingReview = playlist.status === 'pending_review' && section === 'custom'

  return (
    <div className="flex items-center gap-2 flex-wrap">
      {/* Seasonal playlists are generated and torn down by their window. */}
      {section === 'seasonal' ? null : pendingReview ? (
        <PushToPlexButton playlistId={playlist.id} onPushed={onRefetch} size="lg" />
      ) : (
        <GenerateButton playlistId={playlist.id} onGenerated={onRefetch} size="lg" />
      )}
      {onEdit && (
        <Button variant="outline" size="sm" onClick={onEdit}>
          <ACTIONS.edit.icon size={14} aria-hidden="true" />
          {ACTIONS.edit.label}
        </Button>
      )}
      <ActionMenu label={`More actions for ${playlist.name}`} items={items} align="left" />
      {dialogs}
    </div>
  )
}

function SourceGoneNotice({ playlist }: { playlist: PlaylistRow }) {
  const url = playlist.config?.importPlaylistId
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString(undefined, { month: 'long', day: 'numeric' })
  return (
    <div
      role="status"
      className="rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-text space-y-1"
    >
      <p className="font-medium">This playlist is private or was deleted on Spotify</p>
      <p className="text-muted">
        {playlist.lastGeneratedAt
          ? `It last synced on ${day(playlist.lastGeneratedAt)}, and the songs from then are kept. `
          : ''}
        If it's private, make it public on Spotify, then tap Generate.
        {playlist.enabled && playlist.sourceRetryAt
          ? ` DJ Llama tries again by itself after ${day(playlist.sourceRetryAt)}.`
          : ''}
      </p>
      {url && isHttpUrl(url) && (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-block text-accent hover:underline"
        >
          Open on Spotify
        </a>
      )}
    </div>
  )
}

export function PlaylistDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const numId = Number(id)

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['playlists', numId],
    queryFn: () => getPlaylist(numId),
    enabled: !Number.isNaN(numId),
  })

  const isImport = !!data && strategyPolicy(data.playlist.strategy).generation === 'import'
  // Same key as the Playlists page's missing-tracks list, so both stay in
  // sync and refresh on the same 'playlists' invalidation.
  const { data: missingTracks } = useQuery({
    queryKey: ['playlists', numId, 'missing-tracks'],
    queryFn: () => getPlaylistMissingTracks(numId),
    enabled: isImport,
  })
  const missingByKey = useMemo(
    () => new Map((missingTracks ?? []).map((m) => [trackKey(m.artistName, m.trackName), m])),
    [missingTracks],
  )

  const queryClient = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [syncSettingsOpen, setSyncSettingsOpen] = useState(false)

  // Back keeps the Playlists filter you came from; a direct link falls
  // back to the list.
  function goBack() {
    if ((window.history.state as { idx?: number } | null)?.idx) navigate(-1)
    else navigate('/playlists')
  }

  function refreshAll() {
    refetch()
    queryClient.invalidateQueries({ queryKey: ['playlists'] })
  }

  async function handleSave(update: PlaylistInsert) {
    try {
      await updatePlaylistApi(numId, update)
      toast.success('Playlist updated')
      setEditing(false)
      refreshAll()
    } catch {
      toast.error('Failed to update playlist')
    }
  }

  if (isLoading) return <DetailSkeleton />

  if (error || !data) {
    return (
      <div className="p-6 max-w-4xl mx-auto">
        <button
          type="button"
          onClick={goBack}
          className="text-sm text-muted hover:text-text transition-colors"
        >
          &larr; Back to Playlists
        </button>
        <div className="py-16 text-center">
          <p className="text-muted text-sm">Playlist not found.</p>
        </div>
      </div>
    )
  }

  const { playlist, tracks } = data
  const badge = strategyBadge(playlist.strategy)
  const section = strategyPolicy(playlist.strategy).section

  return (
    <div className="p-6 space-y-6 max-w-4xl mx-auto pb-24 md:pb-6">
      {/* Back nav */}
      <button
        type="button"
        onClick={goBack}
        className="text-sm text-muted hover:text-text transition-colors"
      >
        &larr; Back to Playlists
      </button>

      {/* Title + meta */}
      <div className="space-y-3">
        <div className="flex items-start gap-3 flex-wrap">
          <h1 className="text-2xl font-bold text-text leading-tight">{playlist.name}</h1>
          <span
            className={`mt-0.5 text-micro-lg font-medium px-2 py-0.5 rounded-full ${badge.className}`}
          >
            {badge.label}
          </span>
        </div>
        <div className="flex flex-wrap gap-4 text-xs text-muted">
          <span>
            Schedule: <span className="text-text">{formatSchedule(playlist.schedule)}</span>
          </span>
          <span>
            Last Generated:{' '}
            <span className="text-text">
              {formatPlaylistRelativeTime(playlist.lastGeneratedAt, 'Never')}
            </span>
          </span>
          {playlist.trackCount != null && (
            <span>
              Tracks: <span className="text-text">{playlist.trackCount}</span>
            </span>
          )}
          {!playlist.enabled && <span className="text-muted/60 italic">Paused</span>}
        </div>
      </div>

      {playlist.sourceGoneAt && <SourceGoneNotice playlist={playlist} />}

      {isImport ? (
        <Hint id="playlist-detail-import-tip" type="inline">
          This playlist mirrors one from another service. Each sync matches its songs against your
          Plex library and downloads the missing ones.
        </Hint>
      ) : (
        <Hint id="playlist-detail-intro-tip" type="inline">
          Generate builds a fresh set of tracks. Downloads and a frozen copy for Plex are under the
          ⋯ menu.
        </Hint>
      )}

      {/* Actions */}
      <PlaylistActions
        playlist={playlist}
        onEdit={section === 'curated' || section === 'custom' ? () => setEditing(true) : undefined}
        onSchedule={isImport ? () => setSyncSettingsOpen(true) : undefined}
        onRefetch={refreshAll}
        onDeleted={
          section === 'daily-mix' || section === 'seasonal'
            ? undefined
            : () => {
                queryClient.invalidateQueries({ queryKey: ['playlists'] })
                navigate('/playlists', { replace: true })
              }
        }
      />

      {isImport && missingTracks && missingTracks.length > 0 && (
        <CollapsibleCard
          defaultCollapsed
          title={`Missing Tracks (${missingTracks.length})`}
          subtitle="Not in Plex yet. DJ Llama downloads them; dismiss any you don't want."
        >
          <MissingTracksList playlistId={playlist.id} />
        </CollapsibleCard>
      )}
      {isImport && missingTracks && missingTracks.length > 0 && (
        <PlaylistDownloadApproval playlistId={playlist.id} />
      )}

      {!isImport && <EnergyArc tracks={[...tracks].sort((a, b) => a.position - b.position)} />}

      {/* Track listing */}
      <div className="space-y-1">
        <div className="flex items-center justify-between mb-2 gap-2">
          <p className="text-xs text-muted uppercase tracking-wide font-semibold">Tracks</p>
          <div className="flex items-center gap-3">
            {strategyPolicy(playlist.strategy).sequencing === 'dj' && (
              <OrderToggle
                playlistId={playlist.id}
                config={playlist.config}
                onSaved={() => refetch()}
              />
            )}
            {tracks.length > 0 && (
              <span className="text-xs text-muted">
                {isImport && missingTracks
                  ? `${tracks.length} total · ${countMissing(tracks, missingByKey)} missing`
                  : `${tracks.length} total`}
              </span>
            )}
          </div>
        </div>
        {tracks.length === 0 ? (
          <div className="py-12 text-center bg-surface border border-border rounded-lg">
            <p className="text-muted text-sm">
              {isImport
                ? 'No tracks yet. Generate to sync it from the source playlist.'
                : 'No tracks yet. Generate the playlist to populate it.'}
            </p>
          </div>
        ) : (
          <div className="bg-surface border border-border rounded-lg divide-y divide-border overflow-hidden">
            {tracks
              .slice()
              .sort((a, b) => a.position - b.position)
              .map((track, i) => (
                <TrackRow
                  key={track.id}
                  track={track}
                  index={i}
                  missing={
                    isImport
                      ? (missingByKey.get(trackKey(track.artistName, track.trackName)) ?? null)
                      : undefined
                  }
                />
              ))}
          </div>
        )}
      </div>
      {editing && (
        <PlaylistForm playlist={playlist} onSave={handleSave} onCancel={() => setEditing(false)} />
      )}
      {syncSettingsOpen && (
        <ImportSettingsDialog
          playlist={playlist}
          onSaved={refreshAll}
          onClose={() => setSyncSettingsOpen(false)}
        />
      )}
    </div>
  )
}
