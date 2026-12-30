import { cn } from '../../lib/utils'
import { Spinner } from './spinner'

/** A placeholder block with a spinning ring, for content that takes a moment. */
export function Loading({ className }: { className?: string }) {
  return (
    <div
      role="status"
      className={cn(
        'flex h-64 w-full items-center justify-center rounded-lg bg-surface text-accent',
        className,
      )}
    >
      <Spinner className="h-8 w-8" />
      <span className="sr-only">Loading...</span>
    </div>
  )
}
