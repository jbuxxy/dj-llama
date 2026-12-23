// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActivityJob } from '@/core/jobs/activity'
import { JobStatusDock } from '@/web/components/job-status-dock'
import { ACTIVITY_KEY, watchJob } from '@/web/lib/activity'

function job(patch: Partial<ActivityJob> = {}): ActivityJob {
  const now = new Date().toISOString()
  return {
    id: 'job-1',
    kind: 'playlist',
    ref: '6',
    label: '90s Rock',
    status: 'running',
    message: 'Importing tracks...',
    startedAt: now,
    updatedAt: now,
    ...patch,
  }
}

function renderDock(jobs: ActivityJob[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(ACTIVITY_KEY, jobs)
  for (const entry of jobs) watchJob(entry.kind, entry.ref)
  function wrap(ui: ReactElement) {
    return (
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    )
  }
  return render(wrap(<JobStatusDock />))
}

describe('JobStatusDock', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens, collapses, and opens again from the chip', () => {
    renderDock([job()])

    expect(screen.getByRole('button', { name: 'Minimize' })).toBeInTheDocument()
    expect(screen.getByText('Importing tracks...')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(2800)
    })

    const chip = screen.getByRole('button', { name: 'Show status: Importing tracks...' })
    expect(screen.queryByRole('button', { name: 'Minimize' })).toBeNull()

    fireEvent.click(chip)
    expect(screen.getByRole('button', { name: 'Minimize' })).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(screen.getByRole('button', { name: 'Minimize' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }))
    expect(screen.getByRole('button', { name: 'Show status: Importing tracks...' })).toBeInTheDocument()
  })

  it('keeps several imports in one chip', () => {
    renderDock([
      job(),
      job({ id: 'job-2', ref: '7', label: 'Summer', message: 'Importing tracks...' }),
    ])

    act(() => {
      vi.advanceTimersByTime(2800)
    })

    expect(screen.getByRole('button', { name: 'Show status: 2 imports' })).toBeInTheDocument()
  })

  it('stays hidden for work this tab did not start', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(ACTIVITY_KEY, [job({ id: 'background', ref: '9' })])
    render(
      <QueryClientProvider client={client}>
        <JobStatusDock />
      </QueryClientProvider>,
    )
    expect(screen.queryByText('Importing tracks...')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })
})
