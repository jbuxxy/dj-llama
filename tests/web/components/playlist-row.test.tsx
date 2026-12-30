// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import { PlaylistRow } from '@/web/components/playlist-row'
import type { PlaylistRow as PlaylistRowData } from '@/web/lib/api'

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), promise: vi.fn() },
}))

const base: PlaylistRowData = {
  id: 7,
  userId: 1,
  name: 'Weekend Mix',
  strategy: 'weekly_digest',
  schedule: '0 0 * * *',
  enabled: true,
  targetIds: [],
  trackCount: 18,
  lastGeneratedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  config: { size: 25, trackSourcePriority: ['local'] },
  status: 'active',
  pushedToPlex: false,
  reviewExpiresAt: null,
  autoPushToPlex: false,
  description: null,
  coverUrl: null,
}

function renderRow(overrides: Partial<PlaylistRowData> = {}, onEdit = vi.fn()) {
  const client = new QueryClient()
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <PlaylistRow
          playlist={{ ...base, ...overrides }}
          onChanged={vi.fn()}
          menu={{ onEdit, onDeleted: vi.fn() }}
        />
      </QueryClientProvider>
    </MemoryRouter>,
  )
  return { onEdit }
}

function openMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'More actions for Weekend Mix' }))
}

describe('PlaylistRow', () => {
  it('says when an import is no longer found on Spotify', () => {
    renderRow({ strategy: 'import', sourceGoneAt: '2026-12-14T12:00:00.000Z' })
    expect(screen.getByText('Not found on Spotify')).toBeInTheDocument()
  })

  it('shows type badge, schedule and track count on one meta line', () => {
    renderRow()
    expect(screen.getByText('Weekly Digest')).toBeInTheDocument()
    expect(screen.getByText('18 tracks · Daily 12:00 AM · Not generated yet')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Weekend Mix' })).toHaveAttribute(
      'href',
      '/playlists/7',
    )
  })

  it('says how long ago it was updated, with the full time on hover', () => {
    const fiveHoursAgo = new Date(Date.now() - 5 * 3_600_000).toISOString()
    renderRow({ lastGeneratedAt: fiveHoursAgo })
    const meta = screen.getByText(/18 tracks · Daily 12:00 AM · 5h ago/)
    expect(meta).toHaveAttribute('title', 'Updated 5 hours ago')
  })

  it('never shows a Daily Mix as pending review; says when it is not in Plex', () => {
    renderRow({
      strategy: 'daily_mix',
      status: 'pending_review',
      pushedToPlex: false,
      lastGeneratedAt: new Date().toISOString(),
    })
    expect(screen.queryByText('Pending Review')).toBeNull()
    expect(screen.queryByText('Daily Mix')).toBeNull()
    expect(screen.getByText('Not in Plex')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Generate' })).toBeInTheDocument()
  })

  it('says auto-push is off, not "Not in Plex", for an import that opted out', () => {
    renderRow({ strategy: 'import', lastGeneratedAt: new Date().toISOString() })
    expect(screen.getByText('Auto-push off')).toBeInTheDocument()
    expect(screen.queryByText('Not in Plex')).toBeNull()
    expect(screen.getByText(/18 in library/)).toBeInTheDocument()
  })

  it('still flags an auto-pushed import that is not in Plex', () => {
    renderRow({
      strategy: 'import',
      autoPushToPlex: true,
      lastGeneratedAt: new Date().toISOString(),
    })
    expect(screen.getByText('Not in Plex')).toBeInTheDocument()
    expect(screen.queryByText('Auto-push off')).toBeNull()
  })

  it('labels a disabled playlist as paused', () => {
    renderRow({ enabled: false })
    expect(screen.getByText('Paused')).toBeInTheDocument()
  })

  it('uses Generate as the primary action for an active playlist', () => {
    renderRow()
    expect(screen.getByRole('button', { name: /Generate/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Push to Plex/ })).toBeNull()
  })

  it('uses Push to Plex as the primary action for a pending custom playlist', () => {
    renderRow({ strategy: 'ai_prompt', status: 'pending_review' })
    expect(screen.getByText('Custom')).toBeInTheDocument()
    expect(screen.getByText('Pending Review')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Push to Plex/ })).toBeInTheDocument()
    openMenu()
    expect(screen.getByRole('menuitem', { name: /Reject/ })).toBeInTheDocument()
  })

  it('puts secondary actions in a labeled menu', () => {
    const { onEdit } = renderRow()
    openMenu()
    expect(screen.getByRole('menuitem', { name: /Save Copy to Plex/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /Download M3U/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /Delete/ })).toBeInTheDocument()
    // Replace Live Versions needs a playlist that's actually in Plex.
    expect(screen.queryByRole('menuitem', { name: /Replace Live Versions/ })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: /Edit/ }))
    expect(onEdit).toHaveBeenCalled()
  })

  it('offers Replace Live Versions once pushed to Plex', () => {
    renderRow({ pushedToPlex: true })
    openMenu()
    expect(screen.getByRole('menuitem', { name: /Replace Live Versions/ })).toBeInTheDocument()
  })

  it('confirms before deleting', () => {
    renderRow()
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete/ }))
    expect(screen.getByRole('dialog', { name: 'Delete Playlist' })).toBeInTheDocument()
  })
})
