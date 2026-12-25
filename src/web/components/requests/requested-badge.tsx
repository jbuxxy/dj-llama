import { Check, Clock } from 'lucide-react'
import type { RequestedState } from '../../lib/api'

/** Stands in for the Request button once something has been asked for. */
export function RequestedBadge({ state }: { state: RequestedState }) {
  if (state === 'in_library') {
    return (
      <span className="text-xs px-2 py-0.5 rounded-full bg-approve/15 text-approve whitespace-nowrap">
        In Library
      </span>
    )
  }
  const waiting = state === 'pending'
  const Icon = waiting ? Clock : Check
  return (
    <span
      className={`inline-flex items-center gap-1 text-xs whitespace-nowrap px-2 ${waiting ? 'text-muted' : 'text-approve'}`}
    >
      <Icon size={14} aria-hidden="true" />
      {waiting ? 'Waiting for Approval' : 'Requested'}
    </span>
  )
}
