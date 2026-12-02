import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, Download, ListMusic, Sparkles, Sun } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { type StrategyPolicy, strategyPolicy } from '@/core/playlists/policy'
import { SEASONAL_PRESETS } from '@/core/playlists/seasonal-presets'
import { errMsg } from '@/core/validation'
import { CollapsibleCard } from '../components/collapsible-card'
import { DescribeVibeDialog, useAiConfigured } from '../components/describe-vibe-dialog'
import { ImportPlaylistDialog, ImportSettingsDialog } from '../components/import-playlist'
import { PlaylistForm } from '../components/playlist-form'
import { PlaylistRow as PlaylistRowView } from '../components/playlist-row'
import { SeasonCover } from '../components/season-cover'
import { SeasonalTrackEditor } from '../components/seasonal-track-editor'
import { Toggle } from '../components/toggle'
import { Button } from '../components/ui/button'
import { Modal } from '../components/ui/modal'
import { Segmented } from '../components/ui/segmented'
import { Skeleton } from '../components/ui/skeleton'
import { ACTIONS } from '../lib/action-vocab'
import { watchJob } from '../lib/activity'
import {
  type AdminImportedPlaylistRow,
  createPlaylistApi,
  deleteAdminImportedPlaylistApi,
  deletePlaylistApi,
  generateAdminImportedPlaylistApi,
  generatePlaylistApi,
  getAdminImportedPlaylists,
  getAuthStatus,
  getPlaylistScheduler,
  getPlaylists,
  getSettings,
  type PlaylistInsert,
  type PlaylistRow,
  setAdminImportedPlaylistEnabledApi,
  updatePlaylistApi,
  updateSettings,
} from '../lib/api'
import { clearPlaylistGenerating, markPlaylistGenerating } from '../lib/generating-playlists'
import { formatSchedule } from '../lib/playlist-format'

function formatNextRun(nextRun: string): string {
  const date = new Date(nextRun)
  const diffMinutes = Math.round((date.getTime() - Date.now()) / 60_000)
  const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  if (diffMinutes < 0) return formatter.format(diffMinutes, 'minute')
  if (diffMinutes < 60) return formatter.format(diffMinutes, 'minute')
  const diffHours = Math.round(diffMinutes / 60)
  if (diffHours < 24) return formatter.format(diffHours, 'hour')
  return formatter.format(Math.round(diffHours / 24), 'day')
}

function formatSchedulerSubtitle(info: {
  nextRun: string | null
  cron: string | null
  hasSchedule?: boolean
  enabled: boolean
}): string {
  if (info.enabled && info.nextRun) {
    return `Next generation ${formatNextRun(info.nextRun)}`
  }
  if (info.enabled && info.cron) {
    return `Scheduled: ${formatSchedule(info.cron)}`
  }
  if (!info.enabled && (info.cron || info.hasSchedule)) {
    return 'Automatic refreshes paused'
  }
  // No playlist refreshes on its own (imports, one-off mixes): nothing to say.
  return 'Your mixes, synced to Plex'
}

const MONTH_ABBR = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

type SeasonalWindow = { startMonth: number; startDay: number; endMonth: number; endDay: number }

function formatWindow(window: SeasonalWindow): string {
  const start = `${MONTH_ABBR[window.startMonth - 1]} ${window.startDay}`
  const end = `${MONTH_ABBR[window.endMonth - 1]} ${window.endDay}`
  return `${start} – ${end}`
}

// One preset's row: on/off toggle plus an optional window-override editor.
// Editing is only possible once the row exists (preset toggled on) since the
// override lives on that playlist's own `config` jsonb.
function isTodayInWindow(window: SeasonalWindow): boolean {
  const now = new Date()
  const value = (now.getMonth() + 1) * 100 + now.getDate()
  const start = window.startMonth * 100 + window.startDay
  const end = window.endMonth * 100 + window.endDay
  return start <= end ? value >= start && value <= end : value >= start || value <= end
}

function SeasonalPresetRow({
  presetKey,
  row,
  window,
  label,
  enabled,
  hasOverride,
  disabled,
  onToggle,
  onSaveWindow,
  onResetWindow,
  onChanged,
}: {
  presetKey: string
  row: PlaylistRow | undefined
  window: SeasonalWindow
  label: string
  enabled: boolean
  hasOverride: boolean
  disabled: boolean
  onToggle: (next: boolean) => void
  onSaveWindow: (window: SeasonalWindow) => Promise<void>
  onResetWindow: () => Promise<void>
  onChanged: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<SeasonalWindow>(window)
  const [saving, setSaving] = useState(false)

  function openEditor() {
    setDraft(window)
    setEditing(true)
  }

  async function save() {
    setSaving(true)
    try {
      await onSaveWindow(draft)
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  async function reset() {
    setSaving(true)
    try {
      await onResetWindow()
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  function numberField(label: string, value: number, max: number, onChange: (v: number) => void) {
    return (
      <label className="flex items-center gap-1 text-xs text-muted">
        {label}
        <input
          type="number"
          min={1}
          max={max}
          value={value}
          onChange={(e) => onChange(Number(e.target.value) || 1)}
          className="w-14 px-1.5 py-1 text-xs bg-bg border border-border rounded text-text"
        />
      </label>
    )
  }

  const inSeason = isTodayInWindow(window)
  const status = !row
    ? 'Off'
    : row.status === 'active' && row.pushedToPlex
      ? 'Live in Plex'
      : inSeason
        ? 'Going live shortly'
        : `Goes live automatically ${MONTH_ABBR[window.startMonth - 1]} ${window.startDay}`

  return (
    <div className="py-2.5 space-y-2">
      <div className="flex items-start gap-2.5">
        <SeasonCover presetKey={presetKey} />
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              disabled={!row}
              className="flex items-center gap-1.5 text-sm text-text hover:text-accent transition-colors min-w-0 disabled:hover:text-text"
              aria-expanded={expanded}
            >
              {row &&
                (expanded ? (
                  <ChevronDown size={14} aria-hidden="true" className="shrink-0" />
                ) : (
                  <ChevronRight size={14} aria-hidden="true" className="shrink-0" />
                ))}
              <span className="truncate">{label}</span>
            </button>
            <Toggle checked={enabled} disabled={disabled} label={label} onChange={onToggle} />
          </div>
          <div className={`flex items-center flex-wrap gap-x-2 gap-y-1 mt-1 ${row ? 'ml-5' : ''}`}>
            <span className="text-xs text-muted">{formatWindow(window)}</span>
            {enabled && (
              <button
                type="button"
                onClick={() => (editing ? setEditing(false) : openEditor())}
                className="text-xs text-accent hover:underline"
              >
                Edit Window
              </button>
            )}
          </div>
          {row && (
            <div className="flex items-center flex-wrap gap-2 mt-1.5 ml-5">
              <span className="text-xs text-muted">
                {row.trackCount ? `${row.trackCount} songs · ` : ''}
                {status}
              </span>
            </div>
          )}
          {row && expanded && (
            <div className="mt-2 ml-5">
              <SeasonalTrackEditor playlistId={row.id} onChanged={onChanged} />
            </div>
          )}
        </div>
      </div>
      {editing && (
        <div className="flex flex-wrap items-end gap-3 pl-0.5">
          <div className="flex items-end gap-1.5">
            {numberField('Start', draft.startMonth, 12, (v) =>
              setDraft((d) => ({ ...d, startMonth: v })),
            )}
            {numberField('/', draft.startDay, 31, (v) => setDraft((d) => ({ ...d, startDay: v })))}
          </div>
          <div className="flex items-end gap-1.5">
            {numberField('End', draft.endMonth, 12, (v) =>
              setDraft((d) => ({ ...d, endMonth: v })),
            )}
            {numberField('/', draft.endDay, 31, (v) => setDraft((d) => ({ ...d, endDay: v })))}
          </div>
          <button
            type="button"
            onClick={save}
            disabled={saving}
            className="px-2.5 py-1 text-xs font-medium rounded-md bg-accent text-accent-fg disabled:opacity-50"
          >
            Save
          </button>
          {hasOverride && (
            <button
              type="button"
              onClick={reset}
              disabled={saving}
              className="px-2.5 py-1 text-xs font-medium rounded-md border border-border text-muted hover:text-text disabled:opacity-50"
            >
              Reset to Default
            </button>
          )}
        </div>
      )}
    </div>
  )
}

// Seasonal playlists section -- built-in presets toggled on/off, distinct
// from the custom-playlist grid below. Each preset maps to one 'seasonal'
// strategy playlists row (created on toggle-on, deleted on toggle-off); the
// scheduler's daily tick handles the actual generate/push and window-close
// teardown (src/index.ts's tickSeasonalPlaylists), not this UI. Tristate:
// this per-preset row is the inner toggle, gated by the outer master toggle
// (`masterEnabled`) which the parent page owns since it's a global preference,
// not a per-playlist setting.
function SeasonalPlaylistsSection({
  playlists,
  masterEnabled,
  onToggleMaster,
  onChanged,
  defaultCollapsed,
}: {
  playlists: PlaylistRow[]
  masterEnabled: boolean
  onToggleMaster: (next: boolean) => void
  onChanged: () => void
  defaultCollapsed: boolean
}) {
  const [pendingKey, setPendingKey] = useState<string | null>(null)

  const seasonalByPreset = new Map(
    playlists
      .filter((p) => inSection('seasonal')(p) && p.config?.presetKey)
      .map((p) => [p.config?.presetKey as string, p]),
  )

  async function toggle(presetKey: string, label: string, enabled: boolean) {
    setPendingKey(presetKey)
    try {
      if (enabled) {
        await createPlaylistApi({
          name: label,
          strategy: 'seasonal',
          config: { size: 25, presetKey, trackSourcePriority: ['local', 'spotify', 'deezer'] },
          enabled: true,
        })
      } else {
        const existing = seasonalByPreset.get(presetKey)
        if (existing) await deletePlaylistApi(existing.id)
      }
      onChanged()
    } catch (err) {
      toast.error(errMsg(err))
    } finally {
      setPendingKey(null)
    }
  }

  async function saveWindow(presetKey: string, window: SeasonalWindow) {
    const existing = seasonalByPreset.get(presetKey)
    if (!existing) return
    try {
      await updatePlaylistApi(existing.id, {
        config: {
          ...(existing.config ?? { size: 25, trackSourcePriority: [] }),
          windowOverride: window,
        },
      })
      onChanged()
    } catch (err) {
      toast.error(errMsg(err))
    }
  }

  async function resetWindow(presetKey: string) {
    const existing = seasonalByPreset.get(presetKey)
    if (!existing) return
    try {
      const { windowOverride: _drop, ...rest } = existing.config ?? {
        size: 25,
        trackSourcePriority: [],
      }
      await updatePlaylistApi(existing.id, { config: rest })
      onChanged()
    } catch (err) {
      toast.error(errMsg(err))
    }
  }

  return (
    <CollapsibleCard
      defaultCollapsed={defaultCollapsed}
      title="Seasonal Playlists"
      subtitle="Holiday and summer songs from your library, live in Plex only while the season runs."
      headerExtra={
        <Toggle
          checked={masterEnabled}
          label="Enable Seasonal Playlists"
          onChange={onToggleMaster}
        />
      }
    >
      <div className={`divide-y divide-border ${masterEnabled ? '' : 'opacity-50'}`}>
        {SEASONAL_PRESETS.map((preset) => {
          const row = seasonalByPreset.get(preset.key)
          const enabled = row != null
          const windowOverride = row?.config?.windowOverride
          return (
            <SeasonalPresetRow
              key={preset.key}
              presetKey={preset.key}
              row={row}
              onChanged={onChanged}
              label={preset.label}
              window={windowOverride ?? preset.window}
              hasOverride={windowOverride != null}
              enabled={enabled}
              disabled={pendingKey === preset.key}
              onToggle={(next) => toggle(preset.key, preset.label, next)}
              onSaveWindow={(w) => saveWindow(preset.key, w)}
              onResetWindow={() => resetWindow(preset.key)}
            />
          )
        })}
      </div>
    </CollapsibleCard>
  )
}

const DAILY_MIX_COUNT = 3
type Section = StrategyPolicy['section']
const inSection = (section: Section) => (p: { strategy: string }) =>
  strategyPolicy(p.strategy).section === section

type Filter = 'all' | Section | 'all-users'

const FILTER_LABELS: Record<Filter, string> = {
  all: 'All',
  'daily-mix': 'Daily Mix',
  curated: 'Curated',
  custom: 'Custom',
  imported: 'Imported',
  seasonal: 'Seasonal',
  'all-users': 'All Users',
}

// Order rows appear in under "All": the always-on mixes first, then the
// ones you made, then imports and anything seasonal.
const SECTION_ORDER: Section[] = ['daily-mix', 'curated', 'custom', 'imported', 'seasonal']

const EMPTY_TEXT: Partial<Record<Filter, string>> = {
  curated:
    'No curated playlists yet. Weekly Digest, Genre Focus, Mood Mix and Rediscover live here.',
  custom: 'No custom playlists yet. Describe a vibe and DJ Llama builds one from your library.',
  imported:
    'No imported playlists yet. Paste a Spotify, Deezer, YouTube Music or Apple Music link.',
  all: 'No playlists yet.',
}

function RowSkeleton() {
  return (
    <div className="divide-y divide-border">
      {[1, 2, 3, 4].map((i) => (
        <div key={i} className="flex items-center gap-3 py-3">
          <Skeleton className="h-11 w-11 rounded" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-3 w-56" />
          </div>
          <Skeleton className="h-7 w-24 rounded" />
        </div>
      ))}
    </div>
  )
}

type CreateKind = 'curated' | 'vibe' | 'import'

function ChooserOption({
  icon,
  title,
  description,
  onSelect,
  disabledReason,
}: {
  icon: ReactNode
  title: string
  description: string
  onSelect: () => void
  disabledReason?: string
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={!!disabledReason}
      className="flex w-full items-start gap-3 rounded-lg border border-border bg-surface p-3 text-left transition-colors enabled:hover:border-accent/50 disabled:opacity-50 disabled:cursor-not-allowed"
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-accent/15 text-accent">
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-medium text-text">{title}</span>
        <span className="block text-xs text-muted mt-0.5">{disabledReason ?? description}</span>
      </span>
    </button>
  )
}

// "New Playlist" asks what kind first -- the four ways to get a playlist
// used to be four separately collapsed sections, each with its own "+".
function NewPlaylistChooser({
  aiConfigured,
  onChoose,
  onSeasonal,
  onClose,
}: {
  aiConfigured: boolean
  onChoose: (kind: CreateKind) => void
  onSeasonal: () => void
  onClose: () => void
}) {
  return (
    <Modal title="New Playlist" onClose={onClose} size="sm">
      <div className="space-y-2">
        <ChooserOption
          icon={<Sparkles size={18} aria-hidden="true" />}
          title="Describe a Vibe"
          description="Pick a mood or type one. AI builds it from your library."
          disabledReason={aiConfigured ? undefined : 'Connect an AI provider in Settings first.'}
          onSelect={() => onChoose('vibe')}
        />
        <ChooserOption
          icon={<ListMusic size={18} aria-hidden="true" />}
          title="Curated Playlist"
          description="Weekly Digest, Genre Focus, Mood Mix or Rediscover, refreshed on a schedule."
          onSelect={() => onChoose('curated')}
        />
        <ChooserOption
          icon={<Download size={18} aria-hidden="true" />}
          title="Import a Playlist"
          description="Mirror a Spotify, Deezer, YouTube Music or Apple Music playlist into Plex."
          onSelect={() => onChoose('import')}
        />
        <ChooserOption
          icon={<Sun size={18} aria-hidden="true" />}
          title="Seasonal Playlists"
          description="Halloween, Christmas and summer, live only while the season runs."
          onSelect={onSeasonal}
        />
      </div>
    </Modal>
  )
}

// Admin-only oversight of every user's imported playlist -- spot-check what's
// being mirrored into Plex, regenerate a stuck one, or remove one, without
// logging in as each user. Same row as everywhere else, restricted to the
// actions that have admin endpoints.
const ADMIN_IMPORTS_QUERY_KEY = ['playlists', 'admin-imports'] as const

function AdminImportsList({
  rows,
  isLoading,
}: {
  rows: AdminImportedPlaylistRow[]
  isLoading: boolean
}) {
  const queryClient = useQueryClient()
  function refetch() {
    queryClient.invalidateQueries({ queryKey: ADMIN_IMPORTS_QUERY_KEY })
  }
  if (isLoading) return <RowSkeleton />
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted py-6 text-center">No one has imported a playlist yet.</p>
    )
  }
  return (
    <div className="divide-y divide-border">
      {rows.map((row) => (
        <PlaylistRowView
          key={row.id}
          playlist={row}
          owner={row.ownerUsername}
          onChanged={refetch}
          generateFn={generateAdminImportedPlaylistApi}
          enabledUpdateFn={setAdminImportedPlaylistEnabledApi}
          enabledQueryKey={ADMIN_IMPORTS_QUERY_KEY}
          menu={{ restricted: true, onDeleted: refetch, deleteFn: deleteAdminImportedPlaylistApi }}
        />
      ))}
    </div>
  )
}

export function PlaylistsPage() {
  const queryClient = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const filter = (searchParams.get('filter') as Filter | null) ?? 'all'
  const [creating, setCreating] = useState<CreateKind | 'choose' | null>(null)
  const [editingPlaylist, setEditingPlaylist] = useState<PlaylistRow | null>(null)
  const [syncSettingsFor, setSyncSettingsFor] = useState<PlaylistRow | null>(null)
  const [provisioning, setProvisioning] = useState(false)
  const aiConfigured = useAiConfigured()

  function setFilter(next: Filter) {
    setSearchParams(next === 'all' ? {} : { filter: next }, { replace: true })
  }

  const { data: playlists = [], isLoading } = useQuery<PlaylistRow[]>({
    queryKey: ['playlists'],
    queryFn: getPlaylists,
  })

  const { data: authStatus } = useQuery({ queryKey: ['auth-status'], queryFn: getAuthStatus })
  const isAdmin = authStatus?.isAdmin ?? false

  const { data: adminImports = [], isLoading: adminLoading } = useQuery<AdminImportedPlaylistRow[]>(
    {
      queryKey: ADMIN_IMPORTS_QUERY_KEY,
      queryFn: getAdminImportedPlaylists,
      enabled: isAdmin,
    },
  )

  const { data: schedulerInfo } = useQuery<{
    nextRun: string | null
    cron: string | null
    hasSchedule?: boolean
    enabled: boolean
  }>({
    queryKey: ['playlists', 'scheduler'],
    queryFn: getPlaylistScheduler,
  })

  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: getSettings,
  })
  const prefs = (settings?.preferences as Record<string, unknown> | undefined) ?? {}
  const seasonalMasterEnabled = Boolean(prefs.seasonalPlaylistsEnabled)

  // Tristate outer switch for the seasonal category as a whole -- individual
  // presets keep their own on/off underneath (SeasonalPlaylistsSection).
  const toggleSeasonalMaster = useMutation({
    mutationFn: (enabled: boolean) =>
      updateSettings({ preferences: { seasonalPlaylistsEnabled: enabled } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['settings'] }),
    onError: (err) => toast.error(errMsg(err)),
  })

  const mixCount = playlists.filter(inSection('daily-mix')).length

  // Daily Mix is always on -- if this user doesn't have their
  // DAILY_MIX_COUNT rows yet (new account, or one created before this
  // became default-on), create them once, after the playlists fetch has
  // resolved so an empty still-loading list never triggers it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally one-shot -- must only re-check when the mix count changes, or it risks creating duplicate mixes
  useEffect(() => {
    if (isLoading || provisioning || mixCount > 0) return
    setProvisioning(true)
    Promise.all(
      Array.from({ length: DAILY_MIX_COUNT }, (_, mixIndex) =>
        createPlaylistApi({
          name: `Daily Mix ${mixIndex + 1}`,
          strategy: 'daily_mix',
          schedule: '0 5 * * *',
          config: { size: 25, trackSourcePriority: ['local'], mixIndex },
          enabled: true,
        }),
      ),
    )
      .then(refetch)
      .catch(() => toast.error('Failed to create playlist'))
      .finally(() => setProvisioning(false))
  }, [mixCount, isLoading])

  function refetch() {
    queryClient.invalidateQueries({ queryKey: ['playlists'] })
  }

  function closeForm() {
    setCreating(null)
    setEditingPlaylist(null)
  }

  async function handleSave(data: PlaylistInsert) {
    try {
      if (editingPlaylist) {
        await updatePlaylistApi(editingPlaylist.id, data)
        toast.success('Playlist updated')
      } else {
        const created = await createPlaylistApi(data)
        toast.success('Playlist created')
        // The user already previewed an ai_prompt playlist before creating
        // it (enforced in PlaylistForm) -- generate and push immediately.
        if (data.strategy === 'ai_prompt') {
          markPlaylistGenerating(queryClient, created.id)
          watchJob('playlist', String(created.id))
          generatePlaylistApi(created.id).catch(() => {
            clearPlaylistGenerating(queryClient, created.id)
            toast.error('Failed to start generation')
          })
        }
      }
      closeForm()
      refetch()
    } catch {
      toast.error(editingPlaylist ? 'Failed to update playlist' : 'Failed to create playlist')
    }
  }

  const bySection = (section: Section) => {
    const rows = playlists.filter(inSection(section))
    return section === 'daily-mix'
      ? rows.sort((a, b) => (a.config?.mixIndex ?? 0) - (b.config?.mixIndex ?? 0))
      : rows
  }
  const counts = Object.fromEntries(SECTION_ORDER.map((s) => [s, bySection(s).length])) as Record<
    Section,
    number
  >
  // Seasonal rows only join the main list while they're live in Plex; the
  // rest of the year they live under the Seasonal filter's preset panel.
  const isLiveSeasonal = (p: PlaylistRow) => p.status === 'active' && p.pushedToPlex
  const visibleRows =
    filter === 'all'
      ? SECTION_ORDER.flatMap((s) =>
          s === 'seasonal' ? bySection(s).filter(isLiveSeasonal) : bySection(s),
        )
      : filter === 'all-users' || filter === 'seasonal'
        ? []
        : bySection(filter)

  const filterOptions = (Object.keys(FILTER_LABELS) as Filter[])
    .filter((f) => f !== 'all-users' || isAdmin)
    .map((f) => ({
      value: f,
      label: FILTER_LABELS[f],
      count:
        f === 'all'
          ? playlists.length
          : f === 'all-users'
            ? adminImports.length
            : counts[f as Section],
    }))

  function menuFor(row: PlaylistRow) {
    const section = strategyPolicy(row.strategy).section
    const editable = section === 'curated' || section === 'custom'
    const deletable = section !== 'daily-mix' && section !== 'seasonal'
    return {
      onEdit: editable ? () => setEditingPlaylist(row) : undefined,
      onSchedule: section === 'imported' ? () => setSyncSettingsFor(row) : undefined,
      onDeleted: deletable ? refetch : undefined,
    }
  }

  return (
    <div className="p-4 sm:p-6 space-y-5 max-w-5xl mx-auto pb-24 md:pb-6">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-display tracking-wide text-text">Playlists</h1>
          <p className="text-xs text-muted mt-0.5">
            {schedulerInfo ? formatSchedulerSubtitle(schedulerInfo) : 'Your mixes, synced to Plex'}
          </p>
        </div>
        <Button onClick={() => setCreating('choose')} className="shrink-0">
          <ACTIONS.create.icon size={16} aria-hidden="true" />
          {ACTIONS.create.label}
        </Button>
      </div>

      <Segmented
        label="Filter playlists"
        options={filterOptions}
        value={filter}
        onChange={setFilter}
      />

      {filter === 'seasonal' ? (
        <SeasonalPlaylistsSection
          playlists={playlists}
          masterEnabled={seasonalMasterEnabled}
          onToggleMaster={(next) => toggleSeasonalMaster.mutate(next)}
          onChanged={refetch}
          defaultCollapsed={false}
        />
      ) : filter === 'all-users' ? (
        <AdminImportsList rows={adminImports} isLoading={adminLoading} />
      ) : isLoading ? (
        <RowSkeleton />
      ) : visibleRows.length === 0 ? (
        <div className="py-10 text-center space-y-3">
          <p className="text-sm text-muted">{EMPTY_TEXT[filter] ?? EMPTY_TEXT.all}</p>
          <Button variant="outline" size="sm" onClick={() => setCreating('choose')}>
            <ACTIONS.create.icon size={14} aria-hidden="true" />
            {ACTIONS.create.label}
          </Button>
        </div>
      ) : (
        <div className="divide-y divide-border">
          {visibleRows.map((row) => (
            <PlaylistRowView key={row.id} playlist={row} onChanged={refetch} menu={menuFor(row)} />
          ))}
        </div>
      )}

      {creating === 'choose' && (
        <NewPlaylistChooser
          aiConfigured={aiConfigured}
          onChoose={setCreating}
          onSeasonal={() => {
            setCreating(null)
            setFilter('seasonal')
          }}
          onClose={() => setCreating(null)}
        />
      )}
      {creating === 'vibe' && (
        <DescribeVibeDialog onCreated={refetch} onClose={() => setCreating(null)} />
      )}
      {creating === 'import' && (
        <ImportPlaylistDialog
          onImported={() => {
            setCreating(null)
            setFilter('imported')
            refetch()
          }}
          onCancel={() => setCreating(null)}
        />
      )}
      {(creating === 'curated' || editingPlaylist) && (
        <PlaylistForm
          playlist={editingPlaylist ?? undefined}
          onSave={handleSave}
          onCancel={closeForm}
        />
      )}
      {syncSettingsFor && (
        <ImportSettingsDialog
          playlist={syncSettingsFor}
          onSaved={refetch}
          onClose={() => setSyncSettingsFor(null)}
        />
      )}
    </div>
  )
}
