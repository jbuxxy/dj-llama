import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { errMsg, isHttpUrl } from '@/core/validation'
import { watchJob } from '../lib/activity'
import {
  createPlaylistApi,
  generatePlaylistApi,
  type PlaylistRow,
  updatePlaylistApi,
} from '../lib/api'
import { clearPlaylistGenerating, markPlaylistGenerating } from '../lib/generating-playlists'
import { CronPicker } from './cron-picker'
import { Toggle } from './toggle'
import { Button } from './ui/button'
import { Modal } from './ui/modal'

type ImportSource = 'spotify' | 'deezer' | 'youtube_music' | 'apple_music'

// Branding for each import source's badge -- same visual language as the
// recommendation cards' StreamingLinks pills (colored initials, CSS-var
// per-service color), reused here as a clickable link back to the original
// playlist rather than a search fallback.
export const IMPORT_SOURCE_META: Record<
  ImportSource,
  { label: string; initials: string; color: string }
> = {
  spotify: { label: 'Spotify', initials: 'SP', color: 'var(--color-svc-spotify)' },
  deezer: { label: 'Deezer', initials: 'DZ', color: 'var(--color-svc-deezer)' },
  youtube_music: { label: 'YouTube Music', initials: 'YT', color: 'var(--color-svc-youtube)' },
  apple_music: { label: 'Apple Music', initials: 'AM', color: 'var(--color-svc-apple)' },
}

// Auto-detects which of the 4 supported sources a pasted playlist link (or
// bare ID/URI) belongs to, so the import form can stay a single box instead
// of one per source.
export function detectImportSource(raw: string): ImportSource | null {
  const value = raw.trim()
  if (/spotify\.com|^spotify:/i.test(value)) return 'spotify'
  if (/deezer\.com|^deezer:/i.test(value)) return 'deezer'
  if (/music\.youtube\.com|youtube\.com|youtu\.be/i.test(value)) return 'youtube_music'
  if (/music\.apple\.com/i.test(value)) return 'apple_music'
  return null
}

export function ImportSourceBadge({ source, url }: { source: string; url?: string }) {
  const meta = IMPORT_SOURCE_META[source as ImportSource]
  if (!meta) return null
  const href = url && isHttpUrl(url) ? url : undefined
  const commonProps = {
    title: href ? `Open on ${meta.label}` : meta.label,
    style: { borderColor: `${meta.color}40`, color: meta.color },
    className:
      'inline-flex items-center justify-center px-1.5 py-0.5 rounded text-micro font-bold border bg-surface/50 hover:opacity-80 transition-opacity',
  }
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      {...commonProps}
    >
      {meta.initials}
    </a>
  ) : (
    <span {...commonProps}>{meta.initials}</span>
  )
}

// Popup for adding a new imported playlist -- URL plus the two settings
// worth deciding up front (auto-push to Plex, keep it in sync on a schedule).
// Both default on: an import someone bothers to paste a link for is almost
// always meant to be live in Plex and stay current.
export function ImportPlaylistDialog({
  onImported,
  onCancel,
}: {
  onImported: () => void
  onCancel: () => void
}) {
  const queryClient = useQueryClient()
  const [url, setUrl] = useState('')
  const [autoPushToPlex, setAutoPushToPlex] = useState(true)
  const [useSchedule, setUseSchedule] = useState(true)
  const [schedule, setSchedule] = useState('0 5 * * *')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const urlInputRef = useRef<HTMLInputElement>(null)
  const detected = url.trim() ? detectImportSource(url) : null

  useEffect(() => {
    urlInputRef.current?.focus()
  }, [])

  async function handleSubmit(e?: React.FormEvent) {
    e?.preventDefault()
    if (!url.trim()) return
    const source = detectImportSource(url)
    if (!source) {
      setError(
        "Couldn't tell which service that link is from -- paste a Spotify, Deezer, YouTube Music, or Apple Music playlist URL.",
      )
      return
    }
    setError(null)
    setSubmitting(true)
    let createdId: number | undefined
    try {
      const created = await createPlaylistApi({
        name: `${IMPORT_SOURCE_META[source].label} Playlist`,
        strategy: 'import',
        schedule: useSchedule ? schedule : null,
        autoPushToPlex,
        config: {
          size: 0,
          trackSourcePriority: ['local'],
          importSource: source,
          importPlaylistId: url.trim(),
        },
        enabled: true,
      })
      createdId = created.id
      markPlaylistGenerating(queryClient, created.id)
      watchJob('playlist', String(created.id))
      await generatePlaylistApi(created.id)
      onImported()
    } catch (err) {
      if (createdId != null) clearPlaylistGenerating(queryClient, createdId)
      setError(errMsg(err) || 'Import failed')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      title="Import a Playlist"
      onClose={onCancel}
      footer={
        <>
          <Button variant="outline" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => handleSubmit()} disabled={submitting || !url.trim()}>
            {submitting ? 'Importing...' : 'Import'}
          </Button>
        </>
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="text-sm text-reject bg-reject/10 border border-reject/20 rounded px-3 py-2">
            {error}
          </div>
        )}

        <div>
          <label htmlFor="import-url" className="block text-sm font-medium text-text mb-1">
            Playlist Link
          </label>
          <input
            id="import-url"
            ref={urlInputRef}
            type="text"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://open.spotify.com/playlist/..."
            className="w-full px-3 py-2 bg-surface border border-border rounded text-sm text-text placeholder:text-muted focus:border-accent focus:outline-none"
          />
          <p className="text-xs text-muted mt-1">
            {detected
              ? `${IMPORT_SOURCE_META[detected].label} playlist detected.`
              : 'Spotify, Deezer, YouTube Music or Apple Music. The playlist must be Public.'}
          </p>
        </div>

        <ImportSyncSettings
          autoPushToPlex={autoPushToPlex}
          onAutoPushChange={setAutoPushToPlex}
          scheduled={useSchedule}
          onScheduledChange={setUseSchedule}
          schedule={schedule}
          onScheduleChange={setSchedule}
        />
      </form>
    </Modal>
  )
}

function ImportSyncSettings({
  autoPushToPlex,
  onAutoPushChange,
  scheduled,
  onScheduledChange,
  schedule,
  onScheduleChange,
}: {
  autoPushToPlex: boolean
  onAutoPushChange: (v: boolean) => void
  scheduled: boolean
  onScheduledChange: (v: boolean) => void
  schedule: string
  onScheduleChange: (v: string) => void
}) {
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm text-text">Auto-Push to Plex</p>
          <p className="text-xs text-muted">Update the Plex playlist after every sync.</p>
        </div>
        <Toggle checked={autoPushToPlex} onChange={onAutoPushChange} label="Auto-Push to Plex" />
      </div>
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm text-text">Refresh Automatically</p>
          <p className="text-xs text-muted">Re-sync from the source on a schedule.</p>
        </div>
        <Toggle checked={scheduled} onChange={onScheduledChange} label="Refresh Automatically" />
      </div>
      {scheduled && <CronPicker value={schedule} onChange={onScheduleChange} />}
    </div>
  )
}

// Sync settings for an existing import -- opened from the row's menu
// ("Sync Settings"), replacing the old pair of unlabeled clock / upload toggle
// icons on every row.
export function ImportSettingsDialog({
  playlist,
  onSaved,
  onClose,
}: {
  playlist: PlaylistRow
  onSaved: () => void
  onClose: () => void
}) {
  const [autoPushToPlex, setAutoPushToPlex] = useState(playlist.autoPushToPlex)
  const [scheduled, setScheduled] = useState(playlist.schedule != null)
  const [schedule, setSchedule] = useState(playlist.schedule ?? '0 5 * * *')
  const [saving, setSaving] = useState(false)

  async function save() {
    setSaving(true)
    try {
      await updatePlaylistApi(playlist.id, {
        autoPushToPlex,
        schedule: scheduled ? schedule : null,
      })
      toast.success('Sync settings saved')
      onSaved()
      onClose()
    } catch {
      toast.error('Failed to update playlist')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title="Sync Settings"
      onClose={onClose}
      size="sm"
      footer={
        <>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" onClick={save} disabled={saving}>
            {saving ? 'Saving...' : 'Save'}
          </Button>
        </>
      }
    >
      <p className="text-sm text-muted truncate">{playlist.name}</p>
      <ImportSyncSettings
        autoPushToPlex={autoPushToPlex}
        onAutoPushChange={setAutoPushToPlex}
        scheduled={scheduled}
        onScheduledChange={setScheduled}
        schedule={schedule}
        onScheduleChange={setSchedule}
      />
    </Modal>
  )
}
