import { useQuery } from '@tanstack/react-query'
import { BellRing, Disc3, Radio } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { getRequestArtistDetail } from '../lib/api'
import { Button } from './ui/button'

/** Everything now, new releases downloaded automatically, or new releases that each ask first. */
export type DiscographyScope = 'all' | 'new' | 'new_ask'

type Props = {
  /** Catalog id ("apple:123") or MusicBrainz artist id. */
  artistId: string
  artistName: string
  /** Which choice starts selected. */
  initialScope?: DiscographyScope
  /**
   * 'request': someone asking (a member's waits for an admin; an admin's
   * starts right away). 'approve': an admin approving someone else's ask.
   */
  mode: 'request' | 'approve'
  /** Whether confirming starts downloads right away (admin) or asks an admin. */
  startsNow: boolean
  /** Who asked, for the approve wording. */
  requesterName?: string
  onConfirm: (scope: DiscographyScope) => void
  onCancel: () => void
}

/**
 * The one deliberate step in front of every whole-discography or follow:
 * shows how much it is (albums and EPs, how many already owned) and makes the
 * choice between everything now and only new releases explicit.
 */
export function DiscographyDialog({
  artistId,
  artistName,
  initialScope = 'all',
  mode,
  startsNow,
  requesterName,
  onConfirm,
  onCancel,
}: Props) {
  const [scope, setScope] = useState<DiscographyScope>(initialScope)
  const [confirming, setConfirming] = useState(false)
  const titleId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)

  // Same query (and cache) as the artist page.
  const albums = useQuery({
    queryKey: ['request-artist', artistId],
    queryFn: () => getRequestArtistDetail(artistId),
    staleTime: 10 * 60_000,
  })

  useEffect(() => {
    cancelRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onCancel])

  const list = (albums.data?.albums ?? []).filter((a) => a.kind === 'album' || a.kind === 'ep')
  const albumCount = list.filter((a) => a.kind === 'album').length
  const epCount = list.filter((a) => a.kind === 'ep').length
  const total = albumCount + epCount
  const ownedCount = list.filter((a) => a.owned).length
  const toFetch = Math.max(0, total - ownedCount)

  const size = albums.isLoading
    ? 'Counting releases...'
    : total === 0
      ? 'No albums or EPs listed yet.'
      : `${albumCount} album${albumCount === 1 ? '' : 's'}${epCount ? ` and ${epCount} EP${epCount === 1 ? '' : 's'}` : ''}${ownedCount ? `, ${ownedCount} already in the library` : ''}: about ${toFetch} to download.`

  const outcome =
    mode === 'approve'
      ? 'Downloads start as soon as you approve.'
      : startsNow
        ? 'Downloads start as soon as you confirm.'
        : 'An admin reviews this before anything downloads.'

  const confirmLabel =
    mode === 'approve' ? 'Approve' : startsNow ? 'Start Downloading' : 'Send for Approval'

  const options: Array<{
    value: DiscographyScope
    label: string
    detail: string
    icon: typeof Disc3
  }> = [
    {
      value: 'all',
      label: 'Whole discography',
      detail:
        total > 0
          ? size
          : 'Every studio album and EP. Singles, live albums and compilations are skipped.',
      icon: Disc3,
    },
    {
      value: 'new',
      label: 'New releases, automatically',
      detail: 'Nothing now. Each new album or EP is downloaded the day it comes out.',
      icon: Radio,
    },
    {
      value: 'new_ask',
      label: 'New releases, ask me first',
      detail:
        'Nothing now. Each new album or EP waits on the Requests page until an admin says yes.',
      icon: BellRing,
    },
  ]

  return (
    <>
      <div
        className="fixed inset-0 bg-bg/70 backdrop-blur-sm z-50"
        onClick={onCancel}
        aria-hidden="true"
      />
      <div
        className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        {/* biome-ignore lint/a11y/noStaticElementInteractions: dialog content wrapper prevents click-through */}
        <div
          className="bg-surface border border-border rounded-lg shadow-lg w-full max-w-md p-4 space-y-4"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <div>
            <h3 id={titleId} className="text-base font-semibold text-text">
              {mode === 'approve'
                ? `Approve ${requesterName ? `${requesterName}'s` : 'this'} request for ${artistName}?`
                : `Download more from ${artistName}?`}
            </h3>
            <p className="text-sm text-muted mt-1">{outcome}</p>
          </div>

          <fieldset className="space-y-2">
            <legend className="sr-only">What to download</legend>
            {options.map((opt) => {
              const Icon = opt.icon
              const selected = scope === opt.value
              return (
                <label
                  key={opt.value}
                  className={`flex items-start gap-3 rounded-md border p-3 cursor-pointer transition-colors ${
                    selected ? 'border-accent bg-accent/5' : 'border-border hover:bg-bg'
                  }`}
                >
                  <input
                    type="radio"
                    name={`${titleId}-scope`}
                    value={opt.value}
                    checked={selected}
                    onChange={() => setScope(opt.value)}
                    className="mt-1 accent-[var(--color-accent)]"
                  />
                  <Icon size={18} className="text-muted mt-0.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-text">{opt.label}</span>
                    <span className="block text-xs text-muted mt-0.5">{opt.detail}</span>
                  </span>
                </label>
              )
            })}
          </fieldset>

          <div className="flex justify-end gap-2">
            <Button
              ref={cancelRef}
              size="sm"
              variant="outline"
              onClick={onCancel}
              disabled={confirming}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={() => {
                if (confirming) return
                setConfirming(true)
                onConfirm(scope)
              }}
              disabled={confirming}
            >
              {confirmLabel}
            </Button>
          </div>
        </div>
      </div>
    </>
  )
}
