import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { toast } from 'sonner'
import { ACTIONS } from '../lib/action-vocab'
import { watchJob } from '../lib/activity'
import {
  deletePlaylistApi,
  duplicatePlaylistApi,
  exportPlaylistApi,
  generatePlaylistApi,
  type PlaylistRow,
  pushPlaylistApi,
  sweepPlaylistLiveTracksApi,
  updatePlaylistApi,
} from '../lib/api'
import {
  clearPlaylistGenerating,
  markPlaylistGenerating,
  useGeneratingPlaylistIds,
} from '../lib/generating-playlists'
import { ConfirmDialog } from './confirm-dialog'
import { Toggle } from './toggle'
import type { ActionMenuItem } from './ui/action-menu'
import { Spinner } from './ui/spinner'

type Size = 'sm' | 'lg' | 'row'

const GENERATE_CLASSES: Record<Size, string> = {
  sm: 'px-2.5 py-1.5 text-xs gap-1.5',
  lg: 'px-3 py-1.5 text-sm gap-1.5',
  // List rows: a square icon button on phones, icon + label from sm up.
  row: 'justify-center h-9 w-9 sm:w-auto sm:px-2.5 text-xs gap-1.5',
}
// The label next to the icon; hidden on phones for list rows (the button
// keeps it as its accessible name).
function ButtonLabel({ size, children }: { size: Size; children: ReactNode }) {
  return <span className={size === 'row' ? 'hidden sm:inline' : undefined}>{children}</span>
}
const ICON_SIZE: Record<Size, number> = { sm: 11, lg: 14, row: 14 }
const SPINNER_SIZE: Record<Size, string | undefined> = {
  sm: undefined,
  lg: 'w-3.5 h-3.5',
  row: 'w-3.5 h-3.5',
}

// Every "kick off a generate" button on the playlists page and its detail
// page shares this exact shape (spinner-while-in-flight via the shared
// generating-playlists cache, same success/failure toasts) -- previously
// copy-pasted into PlaylistCard, CuratedPlaylistsSection, ImportPlaylistSection,
// AdminImportedPlaylistsSection, and PlaylistActions with drifting padding/sizes.
export function GenerateButton({
  playlistId,
  onGenerated,
  size = 'sm',
  generateFn = generatePlaylistApi,
  title = 'Build a fresh set of tracks now',
}: {
  playlistId: number
  onGenerated: () => void
  size?: Size
  generateFn?: (id: number) => Promise<unknown>
  title?: string
}) {
  const queryClient = useQueryClient()
  const generatingIds = useGeneratingPlaylistIds()
  const generating = generatingIds.has(playlistId)
  const Icon = ACTIONS.generate.icon

  async function handleGenerate() {
    markPlaylistGenerating(queryClient, playlistId)
    // Progress (queued -> picking tracks -> N tracks ready) arrives as a live
    // toast via the activity feed; no "started" toast needed here.
    watchJob('playlist', String(playlistId))
    try {
      await generateFn(playlistId)
      onGenerated()
    } catch {
      clearPlaylistGenerating(queryClient, playlistId)
      toast.error('Failed to start generation')
    }
  }

  return (
    <button
      type="button"
      onClick={handleGenerate}
      disabled={generating}
      className={`flex items-center ${GENERATE_CLASSES[size]} bg-accent/15 text-accent rounded-md font-medium hover:bg-accent/25 disabled:opacity-60 disabled:cursor-not-allowed transition-colors`}
      title={title}
      aria-label={generating ? 'Generating...' : ACTIONS.generate.label}
    >
      {generating ? (
        <Spinner className={SPINNER_SIZE[size]} />
      ) : (
        <Icon size={ICON_SIZE[size]} aria-hidden="true" />
      )}
      <ButtonLabel size={size}>{generating ? 'Generating...' : ACTIONS.generate.label}</ButtonLabel>
    </button>
  )
}

export type PlaylistMenuOptions = {
  /** Omit to hide Edit (e.g. Daily Mix, which has nothing to edit). */
  onEdit?: () => void
  /** Imports: opens the schedule / auto-push settings. */
  onSchedule?: () => void
  /** Omit to hide Delete (Daily Mix, seasonal presets). */
  onDeleted?: () => void
  deleteFn?: (id: number) => Promise<unknown>
  /**
   * Admin view of another user's playlist: only actions with admin endpoints
   * (generate, pause, delete) work there, so copy/sweep/download are hidden.
   */
  restricted?: boolean
}

// Every secondary playlist action, built once as labeled menu items for
// ActionMenu -- the rows on the Playlists page, the detail page and the
// admin list all read from here so they offer the same actions with the
// same names and icons. Slow ones report through a single toast.promise
// instead of per-button spinners.
export function usePlaylistMenu(
  playlist: Pick<PlaylistRow, 'id' | 'name' | 'pushedToPlex' | 'status'>,
  { onEdit, onSchedule, onDeleted, deleteFn = deletePlaylistApi, restricted }: PlaylistMenuOptions,
): { items: ActionMenuItem[]; dialogs: ReactNode } {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const pendingReview = playlist.status === 'pending_review'

  function saveCopy() {
    toast.promise(duplicatePlaylistApi(playlist.id), {
      loading: 'Saving a copy to Plex...',
      success: `Saved "${playlist.name} (Copy)" to Plex -- it won't be overwritten`,
      error: 'Failed to save a copy',
    })
  }

  function replaceLive() {
    toast.promise(sweepPlaylistLiveTracksApi(playlist.id), {
      loading: 'Checking for live versions...',
      success: (result) =>
        result.replaced.length > 0
          ? `Replaced ${result.replaced.length} live version(s) with the studio release`
          : 'No live versions found -- nothing to replace',
      error: 'Failed to check for live tracks',
    })
  }

  function download(format: 'm3u' | 'xspf') {
    toast.promise(exportPlaylistApi(playlist.id, format), {
      loading: `Preparing ${format.toUpperCase()}...`,
      success: `${format.toUpperCase()} downloaded`,
      error: 'Failed to download playlist',
    })
  }

  // Rejecting a still-pending AI suggestion that was never pushed is
  // low-stakes by design, so it skips the confirm that a real delete gets.
  async function remove(kind: 'delete' | 'reject') {
    try {
      await deleteFn(playlist.id)
      toast.success(kind === 'reject' ? 'Playlist rejected' : 'Playlist deleted')
      onDeleted?.()
    } catch {
      toast.error(kind === 'reject' ? 'Failed to reject playlist' : 'Failed to delete playlist')
    } finally {
      setConfirmingDelete(false)
    }
  }

  const items: ActionMenuItem[] = [
    { ...ACTIONS.edit, onSelect: () => onEdit?.(), hidden: !onEdit || restricted },
    { ...ACTIONS.schedule, onSelect: () => onSchedule?.(), hidden: !onSchedule || restricted },
    {
      ...ACTIONS.saveCopy,
      description: "A frozen snapshot that future runs won't overwrite",
      onSelect: saveCopy,
      hidden: restricted,
    },
    {
      ...ACTIONS.replaceLive,
      description: 'Swap live, acoustic and demo cuts for studio versions',
      onSelect: replaceLive,
      hidden: restricted || !playlist.pushedToPlex,
    },
    {
      ...ACTIONS.download,
      label: 'Download M3U',
      onSelect: () => download('m3u'),
      hidden: restricted,
    },
    {
      ...ACTIONS.download,
      label: 'Download XSPF',
      onSelect: () => download('xspf'),
      hidden: restricted,
    },
    {
      ...(pendingReview ? ACTIONS.reject : ACTIONS.delete),
      destructive: true,
      onSelect: () => (pendingReview ? remove('reject') : setConfirmingDelete(true)),
      hidden: !onDeleted,
    },
  ]

  const dialogs = confirmingDelete && (
    <ConfirmDialog
      title="Delete Playlist"
      message={`Delete "${playlist.name}"? This cannot be undone.`}
      confirmLabel="Delete"
      onConfirm={() => remove('delete')}
      onCancel={() => setConfirmingDelete(false)}
    />
  )

  return { items, dialogs }
}

// Primary action for a playlist still waiting on review (ai_prompt): push
// the previewed tracks to Plex as-is.
export function PushToPlexButton({
  playlistId,
  onPushed,
  size = 'sm',
}: {
  playlistId: number
  onPushed: () => void
  size?: Size
}) {
  const [pushing, setPushing] = useState(false)
  const Icon = ACTIONS.pushToPlex.icon

  async function handlePush() {
    setPushing(true)
    try {
      await pushPlaylistApi(playlistId)
      toast.success('Pushed to Plex')
      onPushed()
    } catch {
      toast.error('Failed to push playlist')
    } finally {
      setPushing(false)
    }
  }

  return (
    <button
      type="button"
      onClick={handlePush}
      disabled={pushing}
      className={`flex items-center ${GENERATE_CLASSES[size]} bg-approve/15 text-approve rounded-md font-medium hover:bg-approve/25 disabled:opacity-60 disabled:cursor-not-allowed transition-colors`}
      title={ACTIONS.pushToPlex.label}
      aria-label={pushing ? 'Pushing...' : ACTIONS.pushToPlex.label}
    >
      {pushing ? (
        <Spinner className={SPINNER_SIZE[size]} />
      ) : (
        <Icon size={ICON_SIZE[size]} aria-hidden="true" />
      )}
      <ButtonLabel size={size}>{pushing ? 'Pushing...' : ACTIONS.pushToPlex.label}</ButtonLabel>
    </button>
  )
}

// Enabled/disabled switch for a row in the shared ['playlists'] query cache --
// flips immediately with an optimistic update (reverted on failure) rather
// than waiting on a PATCH + refetch round trip, and guards against a second
// click landing mid-flight. PlaylistCard used to skip the optimistic update
// (so its toggle lagged until the next refetch) while CuratedPlaylistsSection
// had it; unified here so every row behaves the same way.
// updateFn/queryKey let the admin All Users list reuse it against its own
// endpoint and cache, the same way GenerateButton/DeleteButton take theirs.
export function EnabledToggle({
  playlistId,
  enabled,
  updateFn = (id, next) => updatePlaylistApi(id, { enabled: next }),
  queryKey = ['playlists'],
}: {
  playlistId: number
  enabled: boolean
  updateFn?: (id: number, enabled: boolean) => Promise<unknown>
  queryKey?: readonly unknown[]
}) {
  const queryClient = useQueryClient()
  const [toggling, setToggling] = useState(false)

  async function handleToggle(next: boolean) {
    if (toggling) return
    setToggling(true)
    queryClient.setQueryData<PlaylistRow[]>(queryKey, (old) =>
      old?.map((p) => (p.id === playlistId ? { ...p, enabled: next } : p)),
    )
    try {
      await updateFn(playlistId, next)
    } catch {
      queryClient.setQueryData<PlaylistRow[]>(queryKey, (old) =>
        old?.map((p) => (p.id === playlistId ? { ...p, enabled: !next } : p)),
      )
      toast.error('Failed to update playlist')
    } finally {
      setToggling(false)
    }
  }

  return (
    <Toggle
      checked={enabled}
      onChange={handleToggle}
      label={enabled ? 'Disable playlist' : 'Enable playlist'}
      disabled={toggling}
    />
  )
}
