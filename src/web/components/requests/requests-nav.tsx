import type { LucideIcon } from 'lucide-react'

export type RequestsTab = 'search' | 'queue' | 'approvals' | 'mine'

export type RequestsNavItem = {
  id: RequestsTab
  label: string
  /** Shorter label for the phone strip. */
  short: string
  icon: LucideIcon
  count?: number
}

/**
 * Sections of the Requests page. Desktop: a sticky sidebar like Settings'.
 * Phones: a strip that sticks to the top, every section one tap away.
 */
export function RequestsNav({
  items,
  active,
  onChange,
}: {
  items: RequestsNavItem[]
  active: RequestsTab
  onChange: (tab: RequestsTab) => void
}) {
  return (
    <nav
      aria-label="Requests sections"
      className="sticky top-[env(safe-area-inset-top)] z-20 -mx-4 flex border-b border-border bg-bg px-2 md:top-6 md:z-auto md:mx-0 md:block md:space-y-0.5 md:self-start md:border-0 md:bg-transparent md:px-0"
    >
      {items.map(({ id, label, short, icon: Icon, count }) => {
        const selected = id === active
        return (
          <button
            key={id}
            type="button"
            aria-label={count ? `${label}, ${count}` : label}
            aria-current={selected ? 'page' : undefined}
            onClick={() => onChange(id)}
            className={`relative flex min-h-12 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-xs transition-colors before:absolute before:rounded-full before:bg-accent max-md:before:inset-x-3 max-md:before:bottom-0 max-md:before:h-0.5 md:min-h-0 md:w-full md:flex-row md:justify-start md:gap-2.5 md:rounded-md md:px-3 md:py-2 md:text-sm md:before:inset-y-1.5 md:before:left-0 md:before:w-0.5 ${
              selected
                ? 'font-medium text-text md:bg-surface'
                : 'text-muted before:hidden hover:text-text md:hover:bg-surface/60'
            }`}
          >
            <Icon
              size={16}
              aria-hidden="true"
              className={`shrink-0 ${selected ? 'text-accent' : ''}`}
            />
            <span className="md:hidden">{short}</span>
            <span className="hidden md:inline">{label}</span>
            {!!count && (
              <span className="absolute left-1/2 top-1 ml-2 h-4 min-w-4 rounded-full bg-accent px-1 text-center text-micro-sm font-semibold leading-4 text-accent-fg md:static md:ml-auto">
                {count}
              </span>
            )}
          </button>
        )
      })}
    </nav>
  )
}
