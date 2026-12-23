import { Link2, Loader2, Search } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { toast } from 'sonner'
import {
  type ActivityItem,
  ApiError,
  downloadFromLinkApi,
  type ManualResult,
  type ManualSearchResponse,
  manualSearchApi,
  pickManualResultApi,
} from '../../lib/api'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Modal } from '../ui/modal'

// Admin's way out for a download the automatic search can't finish: search
// every source with their own words, see everything plausible (not just
// what passed the automatic checks), and pick one -- or paste a link.

const SOURCE_NAMES: Record<ManualResult['source'], string> = {
  deezer: 'Deezer',
  soulseek: 'Soulseek',
  usenet: 'Usenet',
  torrent: 'Torrents',
  youtube: 'YouTube Music',
}
const TIER_NAMES: Record<ManualResult['tier'], string> = {
  standard: 'Standard',
  high: 'High',
  lossless: 'Lossless',
  hires: 'Hi-Res',
}

const message = (err: unknown) => (err instanceof ApiError ? err.message : 'That did not work')

function duration(ms?: number) {
  if (!ms) return null
  const s = Math.round(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function size(bytes?: number) {
  if (!bytes) return null
  return bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : `${Math.max(1, Math.round(bytes / 1e6))} MB`
}

export function ManualSearchDialog({
  item,
  onClose,
  onQueued,
}: {
  item: ActivityItem
  onClose: () => void
  onQueued: () => void
}) {
  const [artistName, setArtistName] = useState(item.artistName)
  const [title, setTitle] = useState(item.title)
  const [url, setUrl] = useState('')
  const [searching, setSearching] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [data, setData] = useState<ManualSearchResponse | null>(null)
  const isAlbum = item.kind === 'album'
  const wanted = item.durationMs ? duration(item.durationMs) : null

  async function search(e?: FormEvent) {
    e?.preventDefault()
    if (!artistName.trim() || !title.trim()) return
    setSearching(true)
    setData(null)
    try {
      setData(await manualSearchApi(item.id, artistName.trim(), title.trim()))
    } catch (err) {
      toast.error(message(err))
    } finally {
      setSearching(false)
    }
  }

  async function queue(key: string, fn: () => Promise<void>) {
    setBusy(key)
    try {
      await fn()
      toast.success('Queued -- downloading your choice next')
      onQueued()
      onClose()
    } catch (err) {
      toast.error(message(err))
    } finally {
      setBusy(null)
    }
  }

  const errors = Object.entries(data?.errors ?? {}) as Array<[ManualResult['source'], string]>

  return (
    <Modal title={isAlbum ? 'Find this album' : 'Find this song'} onClose={onClose} size="lg">
      <p className="text-sm text-muted">
        Search every source with your own words and pick the right one. Anything you pick still gets
        the quality and tagging checks, but not the length check.
        {wanted ? ` The song should be about ${wanted} long.` : ''}
      </p>

      <form onSubmit={search} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
        <div className="text-xs text-muted space-y-1">
          <label htmlFor={`artist-${item.id}`}>Artist</label>
          <Input
            id={`artist-${item.id}`}
            value={artistName}
            onChange={(e) => setArtistName(e.target.value)}
          />
        </div>
        <div className="text-xs text-muted space-y-1">
          <label htmlFor={`title-${item.id}`}>{isAlbum ? 'Album' : 'Song'}</label>
          <Input id={`title-${item.id}`} value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div className="flex items-end">
          <Button type="submit" disabled={searching} className="w-full sm:w-auto">
            {searching ? (
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            ) : (
              <Search size={14} aria-hidden="true" />
            )}
            <span className="ml-1.5">Search</span>
          </Button>
        </div>
      </form>

      {searching && (
        <p className="text-sm text-muted" role="status">
          Searching Deezer, Soulseek, Usenet and YouTube Music... Soulseek and Usenet can take up to
          a minute.
        </p>
      )}

      {errors.length > 0 && (
        <ul className="text-xs text-warning space-y-0.5">
          {errors.map(([source, err]) => (
            <li key={source}>
              {SOURCE_NAMES[source]} couldn't search: {err}
            </li>
          ))}
        </ul>
      )}

      {data && data.results.length === 0 && (
        <p className="text-sm text-muted">
          Nothing found. Try fewer words, a different spelling, or{' '}
          {isAlbum ? 'the album' : "the song's album"} name.
        </p>
      )}

      {data && data.results.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border">
          {data.results.map((r) => {
            const d = r.detail ?? {}
            const facts = [
              SOURCE_NAMES[r.source],
              TIER_NAMES[r.tier],
              duration(d.durationMs),
              d.fileCount ? `${d.fileCount} tracks` : null,
              size(d.sizeBytes),
            ].filter(Boolean)
            return (
              <li key={r.id} className="flex items-center gap-3 p-2.5">
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-text break-words">
                    {d.title ? (
                      <>
                        {d.artistName ? `${d.artistName} - ` : ''}
                        {d.title}
                      </>
                    ) : (
                      r.label
                    )}
                  </p>
                  {d.albumTitle && <p className="text-xs text-muted truncate">{d.albumTitle}</p>}
                  <p className="text-xs text-muted">{facts.join(' · ')}</p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => queue(r.id, () => pickManualResultApi(item.id, r.id))}
                >
                  {busy === r.id ? (
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  ) : (
                    'Download'
                  )}
                </Button>
              </li>
            )
          })}
        </ul>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (url.trim()) void queue('link', () => downloadFromLinkApi(item.id, url.trim()))
        }}
        className="space-y-1 border-t border-border pt-4"
      >
        <label htmlFor={`link-${item.id}`} className="text-xs text-muted">
          Or paste a link (
          {isAlbum ? 'a YouTube Music or Deezer album' : 'a YouTube video or Deezer track'})
        </label>
        <div className="flex gap-2">
          <Input
            id={`link-${item.id}`}
            type="url"
            inputMode="url"
            placeholder="https://"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          <Button type="submit" variant="outline" disabled={!url.trim() || busy !== null}>
            {busy === 'link' ? (
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            ) : (
              <Link2 size={14} aria-hidden="true" />
            )}
            <span className="ml-1.5">Use link</span>
          </Button>
        </div>
      </form>
    </Modal>
  )
}
