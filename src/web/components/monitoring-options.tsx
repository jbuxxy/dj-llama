import { useEffect, useId, useRef, useState } from 'react'
import { useMe } from '../hooks/use-me'
import { DiscographyDialog } from './discography-dialog'
import { Button } from './ui/button'

export type MonitorOption = 'all' | 'new' | 'new_ask' | 'selected' | 'popular' | 'none'

type Props = {
  /** The artist, for the whole-discography / follow confirm. */
  artistMbid: string
  artistName: string
  onApprove: (option: MonitorOption, selectedAlbumIds?: string[]) => void
  onOpenAlbumPicker: () => void
  loading?: boolean
  fill?: boolean
  /** When false, the "Popular albums" option is disabled (no Spotify source). */
  popularAvailable?: boolean
}

export function MonitoringOptions({
  artistMbid,
  artistName,
  onApprove,
  onOpenAlbumPicker,
  loading,
  fill,
  popularAvailable = true,
}: Props) {
  const [open, setOpen] = useState(false)
  const [confirmScope, setConfirmScope] = useState<'all' | 'new' | 'new_ask' | null>(null)
  const { admin, trusted } = useMe()
  const ask = admin ? '' : ' (needs approval)'
  const menuId = useId()
  const toggleRef = useRef<HTMLButtonElement>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const allOptions: Array<{
    value: MonitorOption
    label: string
    description: string
    disabled?: boolean
  }> = [
    {
      value: 'popular',
      label: 'Top 3 Albums',
      description: popularAvailable
        ? 'Download their three most popular albums'
        : 'Popular albums unavailable',
      disabled: !popularAvailable,
    },
    {
      value: 'selected',
      label: 'Choose Albums...',
      description: 'Pick which albums to download',
    },
    {
      value: 'all',
      label: `Whole Discography...${ask}`,
      description: 'Every studio album and EP',
    },
    {
      value: 'new',
      label: `New Releases Only...${ask}`,
      description: 'Nothing now; new albums as they come out',
    },
  ]
  // Members without Auto-Approve can't pick albums here (an admin decides);
  // they can still ask for a discography or a follow.
  const options = trusted
    ? allOptions
    : allOptions.filter((o) => o.value === 'all' || o.value === 'new')

  function handleOptionClick(option: MonitorOption) {
    setOpen(false)
    if (option === 'selected') {
      onOpenAlbumPicker()
    } else if (option === 'all' || option === 'new') {
      setConfirmScope(option)
    } else {
      onApprove(option)
    }
  }

  // When the menu opens, move focus onto the first enabled item so keyboard
  // users land inside the menu (WAI-ARIA menu-button pattern).
  useEffect(() => {
    if (open) itemRefs.current.find((el) => el && !el.disabled)?.focus()
  }, [open])

  function closeAndRestoreFocus() {
    setOpen(false)
    toggleRef.current?.focus()
  }

  function focusItemByOffset(from: number, dir: 1 | -1) {
    const n = options.length
    for (let step = 1; step <= n; step += 1) {
      const idx = (from + dir * step + n) % n
      if (!options[idx]?.disabled) {
        itemRefs.current[idx]?.focus()
        return
      }
    }
  }

  function handleMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const current = itemRefs.current.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'Escape') {
      e.preventDefault()
      closeAndRestoreFocus()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      focusItemByOffset(current < 0 ? -1 : current, 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      focusItemByOffset(current < 0 ? 0 : current, -1)
    } else if (e.key === 'Home') {
      e.preventDefault()
      focusItemByOffset(-1, 1)
    } else if (e.key === 'End') {
      e.preventDefault()
      focusItemByOffset(0, -1)
    }
  }

  return (
    <div className={`relative inline-flex ${fill ? 'w-full' : ''}`}>
      {/* Primary approve: likes the pick without downloading anything.
          Downloads are the deliberate choices in the dropdown. */}
      <Button
        size="sm"
        variant="outline"
        className={`rounded-r-none text-approve border-approve/40 hover:bg-approve/10 hover:text-approve border-r-0 ${fill ? 'flex-1 py-2 text-sm' : ''}`}
        disabled={loading}
        onClick={(e) => {
          e.stopPropagation()
          onApprove('none')
        }}
        title="Approve without downloading anything"
      >
        Approve
      </Button>
      <button
        ref={toggleRef}
        type="button"
        disabled={loading}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((prev) => !prev)
        }}
        onKeyDown={(e) => {
          // Open with the keyboard and dive straight into the menu.
          if (!open && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault()
            setOpen(true)
          }
        }}
        className={`inline-flex items-center justify-center px-1.5 py-1.5 rounded-r-md text-xs border border-approve/40 text-approve hover:bg-approve/10 transition-colors disabled:pointer-events-none disabled:opacity-50 ${fill ? 'px-2 py-2' : ''}`}
        aria-label="Download options"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-controls={open ? menuId : undefined}
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="w-3 h-3"
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      {open && (
        <>
          {/* Click-away overlay */}
          <div
            className="fixed inset-0 z-40"
            onClick={(e) => {
              e.stopPropagation()
              setOpen(false)
            }}
            aria-hidden="true"
          />
          <div
            id={menuId}
            role="menu"
            aria-label="Download options"
            onKeyDown={handleMenuKeyDown}
            className="absolute right-0 bottom-full mb-1 z-50 bg-surface border border-border rounded-lg shadow-lg py-1 min-w-[200px]"
          >
            {options.map((opt, i) => (
              <button
                key={opt.value}
                ref={(el) => {
                  itemRefs.current[i] = el
                }}
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={opt.disabled}
                title={opt.disabled ? opt.description : undefined}
                onClick={(e) => {
                  e.stopPropagation()
                  if (opt.disabled) return
                  handleOptionClick(opt.value)
                }}
                className="w-full text-left px-3 py-2 transition-colors enabled:hover:bg-bg/50 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <div className="text-sm text-text font-medium">{opt.label}</div>
                <div className="text-xs text-muted mt-0.5">{opt.description}</div>
              </button>
            ))}
          </div>
        </>
      )}
      {confirmScope && (
        <DiscographyDialog
          artistId={artistMbid}
          artistName={artistName}
          initialScope={confirmScope}
          mode="request"
          startsNow={admin}
          onConfirm={(scope) => {
            setConfirmScope(null)
            onApprove(scope)
          }}
          onCancel={() => setConfirmScope(null)}
        />
      )}
    </div>
  )
}
