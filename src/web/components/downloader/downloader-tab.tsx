import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, ArrowDown, ArrowUp, ChevronDown, RotateCcw, X } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { queryKeys } from '@/web/lib/query-keys'
import {
  cancelDownloadApi,
  type DownloadRecord,
  type DownloadStatus,
  getPlexFolder,
  listDownloadsApi,
  retryDownloadApi,
  testDownloaderSources,
  updateSettings,
} from '../../lib/api'
import { CollapsibleCard } from '../collapsible-card'
import { LidarrImport } from '../lidarr-import'
import { Toggle } from '../toggle'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Segmented } from '../ui/segmented'
import { FollowedArtists } from './followed-artists'
import { QualitySlider, type QualityValue, TIERS } from './quality-slider'

type SourceId = 'deezer' | 'soulseek' | 'usenet' | 'torrent' | 'youtube'
const ALL_SOURCES: SourceId[] = ['deezer', 'soulseek', 'usenet', 'torrent', 'youtube']
const SOURCE_LABELS: Record<SourceId, string> = {
  deezer: 'Deezer',
  soulseek: 'Soulseek (slskd)',
  usenet: 'Usenet (Prowlarr + SABnzbd)',
  torrent: 'Torrents (Prowlarr + qBittorrent)',
  youtube: 'YouTube',
}
const SOURCE_HELP: Record<SourceId, string> = {
  deezer: 'Free accounts give Standard; Premium gives High, HiFi gives Lossless.',
  soulseek: 'Whatever peers share: anything from MP3 128 to 24-bit FLAC.',
  usenet: 'Whole albums only, usually FLAC or 320. Your Prowlarr indexers do the searching.',
  torrent: 'Uses the torrent indexers already enabled in Prowlarr. qBittorrent downloads them.',
  youtube: 'Built in, nothing to set up. Has almost everything, but always Standard quality.',
}

/** Saved order plus any source it predates, slotted in before YouTube (as the server does). */
function completeOrder(saved: readonly string[] | undefined): SourceId[] {
  const out = [...new Set((saved ?? []).filter((s): s is SourceId => s in SOURCE_LABELS))]
  for (const s of ALL_SOURCES) {
    if (out.includes(s)) continue
    const yt = out.indexOf('youtube')
    if (s !== 'youtube' && yt >= 0) out.splice(yt, 0, s)
    else out.push(s)
  }
  return out
}

export type DownloaderSettings = {
  downloaderEnabled?: boolean
  deezerArl?: string | null
  slskdUrl?: string | null
  slskdApiKey?: string | null
  slskdDownloadsPath?: string | null
  prowlarrUrl?: string | null
  prowlarrApiKey?: string | null
  sabnzbdUrl?: string | null
  sabnzbdApiKey?: string | null
  sabnzbdCategory?: string
  usenetDownloadsPath?: string | null
  qbittorrentUrl?: string | null
  qbittorrentUsername?: string | null
  qbittorrentPassword?: string | null
  qbittorrentCategory?: string
  upgradesEnabled?: boolean
  downloaderDisabledSources?: string[]
  downloaderSourceOrder?: string[]
  qualityMinimum?: string
  qualityPreferred?: string
  qualityMaximum?: string
  musicRootPath?: string | null
  plexMusicRootPath?: string | null
  downloaderWorkPath?: string | null
}

function Row({
  label,
  help,
  children,
}: {
  label: string
  help?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="min-w-0">
        <p className="text-sm text-text">{label}</p>
        {help && <p className="text-xs text-muted mt-0.5">{help}</p>}
      </div>
      <div className="sm:w-80 shrink-0">{children}</div>
    </div>
  )
}

export function DownloaderTab({
  settings,
  onSaved,
}: {
  settings: DownloaderSettings
  onSaved: () => void
}) {
  const [enabled, setEnabled] = useState(settings.downloaderEnabled ?? false)
  const [arl, setArl] = useState(settings.deezerArl ?? '')
  const [slskdUrl, setSlskdUrl] = useState(settings.slskdUrl ?? '')
  const [slskdKey, setSlskdKey] = useState(settings.slskdApiKey ?? '')
  const [slskdPath, setSlskdPath] = useState(
    settings.slskdDownloadsPath ?? '/downloads/slskd/complete',
  )
  const [disabled, setDisabled] = useState<Set<string>>(
    new Set(settings.downloaderDisabledSources ?? []),
  )
  const [order, setOrder] = useState<SourceId[]>(completeOrder(settings.downloaderSourceOrder))
  const [prowlarrUrl, setProwlarrUrl] = useState(settings.prowlarrUrl ?? '')
  const [prowlarrKey, setProwlarrKey] = useState(settings.prowlarrApiKey ?? '')
  const [sabUrl, setSabUrl] = useState(settings.sabnzbdUrl ?? '')
  const [sabKey, setSabKey] = useState(settings.sabnzbdApiKey ?? '')
  const [sabCategory, setSabCategory] = useState(settings.sabnzbdCategory ?? 'djllama')
  const [qbitUrl, setQbitUrl] = useState(settings.qbittorrentUrl ?? '')
  const [qbitUser, setQbitUser] = useState(settings.qbittorrentUsername ?? '')
  const [qbitPassword, setQbitPassword] = useState(settings.qbittorrentPassword ?? '')
  const [qbitCategory, setQbitCategory] = useState(settings.qbittorrentCategory ?? 'djllama')
  const [upgrades, setUpgrades] = useState(settings.upgradesEnabled ?? true)
  const [quality, setQuality] = useState<QualityValue>({
    minimum: (settings.qualityMinimum ?? 'standard') as QualityValue['minimum'],
    preferred: (settings.qualityPreferred ?? 'high') as QualityValue['preferred'],
    maximum: (settings.qualityMaximum ?? 'lossless') as QualityValue['maximum'],
  })
  const [musicRoot, setMusicRoot] = useState(settings.musicRootPath ?? '/music')
  const [plexRoot, setPlexRoot] = useState(settings.plexMusicRootPath ?? '')
  const [workPath, setWorkPath] = useState(settings.downloaderWorkPath ?? '/downloads/djllama')
  const qc = useQueryClient()
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResults, setTestResults] = useState<Record<
    string,
    { success: boolean; message: string }
  > | null>(null)

  function move(i: number, dir: -1 | 1) {
    const next = [...order]
    const j = i + dir
    if (j < 0 || j >= next.length) return
    ;[next[i], next[j]] = [next[j] as SourceId, next[i] as SourceId]
    setOrder(next)
  }

  function setSourceOn(id: SourceId, on: boolean) {
    const next = new Set(disabled)
    if (on) next.delete(id)
    else next.add(id)
    setDisabled(next)
  }

  // A switched-on source still does nothing until it's set up.
  const missingSetup: Record<SourceId, string | null> = {
    deezer: arl ? null : 'Not set up: add your Deezer ARL.',
    soulseek: slskdUrl && slskdPath ? null : 'Not set up: add the slskd URL and folder.',
    usenet:
      prowlarrUrl && prowlarrKey && sabUrl && sabKey
        ? null
        : 'Not set up: add Prowlarr and SABnzbd below.',
    torrent:
      prowlarrUrl && prowlarrKey && qbitUrl
        ? null
        : 'Not set up: add Prowlarr and the qBittorrent URL below.',
    youtube: null,
  }
  const needsSetup = order.filter((id) => !disabled.has(id) && missingSetup[id])
  // Settings start folded away once a source is set up.
  const [expanded, setExpanded] = useState<Set<SourceId>>(
    () => new Set(order.filter((id) => missingSetup[id])),
  )
  function toggleExpanded(id: SourceId) {
    const next = new Set(expanded)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setExpanded(next)
  }

  async function handleSave() {
    setSaving(true)
    try {
      await updateSettings({
        downloaderEnabled: enabled,
        deezerArl: arl || null,
        slskdUrl: slskdUrl || null,
        slskdApiKey: slskdKey || null,
        slskdDownloadsPath: slskdPath || null,
        prowlarrUrl: prowlarrUrl || null,
        prowlarrApiKey: prowlarrKey || null,
        sabnzbdUrl: sabUrl || null,
        sabnzbdApiKey: sabKey || null,
        sabnzbdCategory: sabCategory || 'djllama',
        qbittorrentUrl: qbitUrl || null,
        qbittorrentUsername: qbitUser || null,
        qbittorrentPassword: qbitPassword || null,
        qbittorrentCategory: qbitCategory || 'djllama',
        upgradesEnabled: upgrades,
        downloaderDisabledSources: order.filter((id) => disabled.has(id)),
        downloaderSourceOrder: order,
        qualityMinimum: quality.minimum,
        qualityPreferred: quality.preferred,
        qualityMaximum: quality.maximum,
        musicRootPath: musicRoot || null,
        plexMusicRootPath: plexRoot || null,
        downloaderWorkPath: workPath || null,
      })
      toast.success('Downloader settings saved')
      await qc.invalidateQueries({ queryKey: ['plex-folder'] })
      void qc.invalidateQueries({ queryKey: queryKeys.sourceAlerts })
      onSaved()
    } catch (err) {
      toast.error(`Failed to save: ${err instanceof Error ? err.message : 'unknown error'}`)
    } finally {
      setSaving(false)
    }
  }

  async function handleTest() {
    setTesting(true)
    try {
      setTestResults(await testDownloaderSources())
      // The test also updates each getter's health: refresh the dashboard
      // banner / profile badge so a fix clears them right away.
      void qc.invalidateQueries({ queryKey: queryKeys.sourceAlerts })
    } catch {
      toast.error('Could not test the sources')
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="space-y-4">
      <CollapsibleCard
        title="Built-In Downloader"
        subtitle="DJ Llama downloads music itself: missing playlist songs, requests and approved recommendations."
        headerExtra={
          <Toggle checked={enabled} onChange={setEnabled} label="Enable built-in downloader" />
        }
      >
        <p className="text-xs text-muted">
          Your music folder is the record of what you own. Switching this off pauses all
          downloading; requests wait until it's back on.
        </p>
      </CollapsibleCard>

      <CollapsibleCard
        title="Quality"
        subtitle="Drag the three handles: minimum, preferred (accent) and maximum."
      >
        <QualitySlider value={quality} onChange={setQuality} />
        <div className="mt-4 pt-4 border-t border-border">
          <Row
            label="Upgrade Automatically"
            help="Songs below your preferred quality (and “lossless” files that turn out to be disguised MP3s) are swapped for a better copy when one turns up. Checked weekly, 50 songs a day."
          >
            <div className="flex sm:justify-end">
              <Toggle checked={upgrades} onChange={setUpgrades} label="Upgrade automatically" />
            </div>
          </Row>
        </div>
      </CollapsibleCard>

      <CollapsibleCard
        title="Sources"
        subtitle="Asked top to bottom; the first one with your preferred quality wins. Switch a source off to skip it."
        headerExtra={
          needsSetup.length > 0 ? (
            <Badge variant="destructive">
              {needsSetup.length === 1 ? '1 needs setup' : `${needsSetup.length} need setup`}
            </Badge>
          ) : undefined
        }
      >
        <ol className="space-y-2">
          {order.map((id, i) => {
            const on = !disabled.has(id)
            const rank = order.slice(0, i + 1).filter((o) => !disabled.has(o)).length
            const problem = on ? missingSetup[id] : null
            const configurable = id !== 'youtube'
            const open = configurable && expanded.has(id)
            const panelId = `source-settings-${id}`
            return (
              <li key={id} className="rounded-md border border-border">
                <div className="flex items-center gap-3 px-3 py-2.5">
                  <span className="text-xs text-muted w-4 tabular-nums" aria-hidden="true">
                    {on ? rank : '–'}
                  </span>
                  <div className={`min-w-0 flex-1 ${on ? '' : 'opacity-50'}`}>
                    {configurable ? (
                      <button
                        type="button"
                        onClick={() => toggleExpanded(id)}
                        aria-expanded={open}
                        aria-controls={panelId}
                        className="flex items-center gap-1.5 text-sm text-text hover:text-accent"
                      >
                        <ChevronDown
                          size={14}
                          className={`text-muted transition-transform ${open ? '' : '-rotate-90'}`}
                          aria-hidden="true"
                        />
                        {SOURCE_LABELS[id]}
                        {problem && (
                          <AlertCircle size={14} className="text-reject" aria-label="Not set up" />
                        )}
                      </button>
                    ) : (
                      <p className="text-sm text-text pl-5">{SOURCE_LABELS[id]}</p>
                    )}
                    <p className={`text-xs pl-5 ${problem ? 'text-reject' : 'text-muted'}`}>
                      {on ? (problem ?? SOURCE_HELP[id]) : 'Off: never asked.'}
                    </p>
                  </div>
                  {testResults?.[id] && (
                    <Badge
                      variant={testResults[id].success ? 'success' : 'destructive'}
                      title={testResults[id].message}
                    >
                      {testResults[id].success ? 'OK' : 'Error'}
                    </Badge>
                  )}
                  <Toggle
                    checked={on}
                    onChange={(v) => setSourceOn(id, v)}
                    label={`Use ${SOURCE_LABELS[id]}`}
                  />
                  <div className="flex">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => move(i, -1)}
                      disabled={i === 0}
                      aria-label={`Move ${SOURCE_LABELS[id]} up`}
                    >
                      <ArrowUp size={14} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => move(i, 1)}
                      disabled={i === order.length - 1}
                      aria-label={`Move ${SOURCE_LABELS[id]} down`}
                    >
                      <ArrowDown size={14} />
                    </Button>
                  </div>
                </div>
                {open && id === 'deezer' && (
                  <div id={panelId} className="border-t border-border px-3 py-3">
                    <Row label="ARL" help="The arl cookie from a logged-in deezer.com session.">
                      <Input
                        type="password"
                        value={arl}
                        onChange={(e) => setArl(e.target.value)}
                        autoComplete="off"
                        aria-label="Deezer ARL"
                      />
                    </Row>
                  </div>
                )}
                {open && id === 'soulseek' && (
                  <div
                    id={panelId}
                    className="border-t border-border px-3 py-3 divide-y divide-border"
                  >
                    <Row label="slskd URL" help="e.g. http://slskd:5030">
                      <Input
                        value={slskdUrl}
                        onChange={(e) => setSlskdUrl(e.target.value)}
                        aria-label="slskd URL"
                      />
                    </Row>
                    <Row label="API Key" help="Leave empty if slskd's web auth is disabled.">
                      <Input
                        type="password"
                        value={slskdKey}
                        onChange={(e) => setSlskdKey(e.target.value)}
                        autoComplete="off"
                        aria-label="slskd API key"
                      />
                    </Row>
                    <Row
                      label="Downloads Folder"
                      help="slskd's finished-downloads folder, as mounted in DJ Llama."
                    >
                      <Input
                        value={slskdPath}
                        onChange={(e) => setSlskdPath(e.target.value)}
                        aria-label="slskd downloads folder"
                      />
                    </Row>
                  </div>
                )}
                {open && id === 'usenet' && (
                  <div
                    id={panelId}
                    className="border-t border-border px-3 py-3 divide-y divide-border"
                  >
                    <Row
                      label="Prowlarr URL"
                      help="e.g. http://192.168.1.10:9696 (an address in Prowlarr's Allowed Hosts)"
                    >
                      <Input
                        value={prowlarrUrl}
                        onChange={(e) => setProwlarrUrl(e.target.value)}
                        aria-label="Prowlarr URL"
                      />
                    </Row>
                    <Row label="Prowlarr API Key" help="Prowlarr → Settings → General.">
                      <Input
                        type="password"
                        value={prowlarrKey}
                        onChange={(e) => setProwlarrKey(e.target.value)}
                        autoComplete="off"
                        aria-label="Prowlarr API key"
                      />
                    </Row>
                    <Row
                      label="SABnzbd URL"
                      help="e.g. http://192.168.1.10:8085 (an IP, or a host in SABnzbd's whitelist)"
                    >
                      <Input
                        value={sabUrl}
                        onChange={(e) => setSabUrl(e.target.value)}
                        aria-label="SABnzbd URL"
                      />
                    </Row>
                    <Row label="SABnzbd API Key" help="SABnzbd → Config → General.">
                      <Input
                        type="password"
                        value={sabKey}
                        onChange={(e) => setSabKey(e.target.value)}
                        autoComplete="off"
                        aria-label="SABnzbd API key"
                      />
                    </Row>
                    <Row
                      label="Category"
                      help="A category of its own, so other apps never grab DJ Llama's downloads."
                    >
                      <Input
                        value={sabCategory}
                        onChange={(e) => setSabCategory(e.target.value)}
                        aria-label="SABnzbd category"
                      />
                    </Row>
                  </div>
                )}
                {open && id === 'torrent' && (
                  <div
                    id={panelId}
                    className="border-t border-border px-3 py-3 divide-y divide-border"
                  >
                    <Row
                      label="Prowlarr URL"
                      help="The same Prowlarr the Usenet source uses. Its torrent indexers do the searching."
                    >
                      <Input
                        value={prowlarrUrl}
                        onChange={(e) => setProwlarrUrl(e.target.value)}
                        aria-label="Torrent Prowlarr URL"
                      />
                    </Row>
                    <Row label="Prowlarr API Key" help="Prowlarr → Settings → General.">
                      <Input
                        type="password"
                        value={prowlarrKey}
                        onChange={(e) => setProwlarrKey(e.target.value)}
                        autoComplete="off"
                        aria-label="Torrent Prowlarr API key"
                      />
                    </Row>
                    <Row
                      label="qBittorrent URL"
                      help="e.g. http://192.168.1.10:8080. Leave the username empty when its subnet whitelist already allows this machine."
                    >
                      <Input
                        value={qbitUrl}
                        onChange={(e) => setQbitUrl(e.target.value)}
                        aria-label="qBittorrent URL"
                      />
                    </Row>
                    <Row label="qBittorrent Username" help="Only if the WebUI requires a login.">
                      <Input
                        value={qbitUser}
                        onChange={(e) => setQbitUser(e.target.value)}
                        autoComplete="off"
                        aria-label="qBittorrent username"
                      />
                    </Row>
                    <Row label="qBittorrent Password">
                      <Input
                        type="password"
                        value={qbitPassword}
                        onChange={(e) => setQbitPassword(e.target.value)}
                        autoComplete="off"
                        aria-label="qBittorrent password"
                      />
                    </Row>
                    <Row
                      label="Category"
                      help="A category of its own, saved under the downloads folder."
                    >
                      <Input
                        value={qbitCategory}
                        onChange={(e) => setQbitCategory(e.target.value)}
                        aria-label="qBittorrent category"
                      />
                    </Row>
                  </div>
                )}
              </li>
            )
          })}
        </ol>
        {testResults && (
          <ul className="mt-3 space-y-1 text-xs">
            {Object.entries(testResults).map(([id, r]) => (
              <li key={id} className={r.success ? 'text-approve' : 'text-reject'}>
                {SOURCE_LABELS[id as SourceId] ?? id}: {r.message}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3">
          <Button variant="outline" size="sm" onClick={handleTest} disabled={testing}>
            {testing ? 'Testing...' : 'Test Sources'}
          </Button>
        </div>
      </CollapsibleCard>

      <CollapsibleCard
        title="Folders"
        subtitle="Where finished music goes. Plex's view of the same folder is found automatically."
      >
        <div className="divide-y divide-border">
          <Row label="Music Library" help="Where finished music is saved, as DJ Llama sees it.">
            <Input value={musicRoot} onChange={(e) => setMusicRoot(e.target.value)} />
          </Row>
          <PlexFolderRow value={plexRoot} onChange={setPlexRoot} />
          <Row
            label="Work Folder"
            help="Downloads are assembled and checked here, then moved into the library, so half-finished files never reach Plex."
          >
            <Input value={workPath} onChange={(e) => setWorkPath(e.target.value)} />
          </Row>
        </div>
      </CollapsibleCard>

      <div className="flex justify-end">
        <Button onClick={handleSave} disabled={saving}>
          {saving ? 'Saving...' : 'Save'}
        </Button>
      </div>

      <DownloadsList />

      <FollowedArtists />

      <CollapsibleCard
        defaultCollapsed
        title="Import from Lidarr"
        subtitle="Download the albums Lidarr was monitoring but never got. Artists aren't followed. Nothing from Lidarr is kept."
      >
        <LidarrImport mode="settings" />
      </CollapsibleCard>
    </div>
  )
}

// --- Plex's view of the music folder ---------------------------------------

/**
 * Plex sees the music folder under its own path; DJ Llama finds it by
 * matching artist folders, so this is normally hands-off. The manual field
 * is only for when detection can't work.
 */
function PlexFolderRow({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [manual, setManual] = useState(value !== '')
  const { data, isFetching, refetch } = useQuery({
    queryKey: ['plex-folder'],
    queryFn: () => getPlexFolder(),
  })
  const detected = data?.source === 'detected' && data.plexPath
  return (
    <div className="py-3 last:pb-0 space-y-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <p className="text-sm text-text">Plex</p>
          <p className="text-xs text-muted mt-0.5">
            So Plex picks up new files right away instead of on its next scan.
          </p>
        </div>
        <div className="sm:w-80 shrink-0 text-xs">
          {manual ? (
            <Input
              value={value}
              onChange={(e) => onChange(e.target.value)}
              placeholder="The same folder, as Plex sees it"
              aria-label="Music folder as Plex sees it"
            />
          ) : isFetching && !data ? (
            <p className="text-muted">Looking for it in Plex...</p>
          ) : detected ? (
            <p className="text-approve">
              Found: Plex library "{data.sectionTitle}" at <code>{data.plexPath}</code>
            </p>
          ) : (
            <p className="text-reject flex gap-1.5">
              <AlertCircle size={14} className="shrink-0 mt-px" aria-hidden="true" />
              {data?.problem ?? 'Not found in Plex.'}
            </p>
          )}
          <div className="flex gap-3 mt-1.5">
            {!manual && (
              <button
                type="button"
                className="text-muted hover:text-text underline-offset-2 hover:underline"
                onClick={() => getPlexFolder(true).then(() => refetch())}
              >
                Check again
              </button>
            )}
            <button
              type="button"
              className="text-muted hover:text-text underline-offset-2 hover:underline"
              onClick={() => {
                if (manual) onChange('')
                setManual(!manual)
              }}
            >
              {manual ? 'Detect automatically' : 'Set manually'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// --- Live downloads list ---------------------------------------------------

const FILTERS: Array<{ value: string; label: string; statuses?: DownloadStatus[] }> = [
  {
    value: 'active',
    label: 'Active',
    statuses: ['queued', 'searching', 'downloading', 'importing'],
  },
  { value: 'done', label: 'Done', statuses: ['imported'] },
  { value: 'problems', label: 'Problems', statuses: ['not_found', 'failed'] },
  { value: 'all', label: 'All' },
]

const STATUS_STYLE: Record<
  DownloadStatus,
  { label: string; variant: 'default' | 'outline' | 'success' | 'destructive' | 'info' }
> = {
  queued: { label: 'Queued', variant: 'outline' },
  searching: { label: 'Searching', variant: 'info' },
  downloading: { label: 'Downloading', variant: 'info' },
  importing: { label: 'Importing', variant: 'info' },
  imported: { label: 'Imported', variant: 'success' },
  not_found: { label: 'Not Found', variant: 'outline' },
  failed: { label: 'Failed', variant: 'destructive' },
}

function DownloadsList() {
  const [filter, setFilter] = useState('active')
  const qc = useQueryClient()
  const statuses = FILTERS.find((f) => f.value === filter)?.statuses
  const { data, isLoading } = useQuery({
    queryKey: ['downloads', filter],
    queryFn: () => listDownloadsApi(statuses),
    refetchInterval: filter === 'active' ? 3_000 : 15_000,
  })

  async function act(fn: () => Promise<void>, ok: string) {
    try {
      await fn()
      toast.success(ok)
      await qc.invalidateQueries({ queryKey: ['downloads'] })
    } catch {
      toast.error('That did not work')
    }
  }

  return (
    <CollapsibleCard
      title="Downloads"
      subtitle="What the downloader is fetching right now, and what it got."
    >
      <Segmented
        label="Filter downloads"
        options={FILTERS.map((f) => ({ value: f.value, label: f.label }))}
        value={filter}
        onChange={setFilter}
        size="sm"
        className="mb-3"
      />
      {isLoading ? (
        <p className="text-xs text-muted">Loading...</p>
      ) : !data?.length ? (
        <p className="text-xs text-muted">Nothing here.</p>
      ) : (
        <ul className="divide-y divide-border">
          {data.map((d) => (
            <DownloadRow
              key={d.id}
              d={d}
              onRetry={() => act(() => retryDownloadApi(d.id), 'Queued again')}
              onCancel={() => act(() => cancelDownloadApi(d.id), 'Cancelled')}
            />
          ))}
        </ul>
      )}
    </CollapsibleCard>
  )
}

function DownloadRow({
  d,
  onRetry,
  onCancel,
}: {
  d: DownloadRecord
  onRetry: () => void
  onCancel: () => void
}) {
  const style = STATUS_STYLE[d.status]
  const tier = TIERS.find((t) => t.value === d.qualityTier)
  const busy = d.status === 'searching' || d.status === 'downloading' || d.status === 'importing'
  return (
    <li className="py-2.5 flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm text-text truncate">
          {d.artistName} — {d.title}
          <span className="text-xs text-muted ml-2">{d.kind === 'album' ? 'album' : 'song'}</span>
        </p>
        <p className="text-xs text-muted truncate">
          {[
            d.kind === 'album' && d.wantedTrackTitle ? `for "${d.wantedTrackTitle}"` : null,
            d.source ? `via ${d.source}` : null,
            tier ? tier.label : null,
            d.status === 'downloading' && d.progress != null ? `${d.progress}%` : null,
            d.status === 'imported' && d.files
              ? `${d.files.length} file${d.files.length === 1 ? '' : 's'}`
              : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
        {d.error && <p className="text-xs text-muted mt-0.5 line-clamp-2">{d.error}</p>}
      </div>
      <Badge variant={style.variant}>{style.label}</Badge>
      {(d.status === 'failed' || d.status === 'not_found') && (
        <Button variant="ghost" size="sm" onClick={onRetry} aria-label="Retry">
          <RotateCcw size={14} />
        </Button>
      )}
      {(d.status === 'queued' || busy || d.status === 'not_found') && (
        <Button variant="ghost" size="sm" onClick={onCancel} aria-label="Cancel">
          <X size={14} />
        </Button>
      )}
    </li>
  )
}
