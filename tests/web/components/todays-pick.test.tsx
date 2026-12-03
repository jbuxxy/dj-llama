// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/web/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/web/lib/api')>()
  return {
    ...actual,
    getAlbums: vi.fn().mockResolvedValue([]),
    getCurrentUser: vi.fn().mockResolvedValue({ id: 1, username: 'admin', isAdmin: true }),
    getUserPreferences: vi.fn().mockResolvedValue({ dismissedHints: [] }),
    updateUserPreferences: vi.fn().mockResolvedValue({}),
  }
})

import { TodaysPick } from '@/web/components/todays-pick'

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    </MemoryRouter>,
  )
}

const rec = {
  id: 1,
  score: 0.82,
  status: 'pending',
  aiReasoning: 'Worth a listen.',
  artist: {
    id: 10,
    name: 'Radiohead',
    mbid: 'mbid-001',
    genres: ['rock'],
    imageUrl: null,
    logoUrl: null,
    streamingUrls: null,
  },
}

describe('TodaysPick', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows popular albums in the approve menu when monitoring options are available', async () => {
    renderWithQuery(
      <TodaysPick
        rec={rec}
        loading={false}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSkip={vi.fn()}
        onRunScan={vi.fn()}
        onApproveWithOption={vi.fn()}
        onOpenAlbumPicker={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByLabelText('Download options'))

    // Album picks are for people whose albums skip approval (here: an admin).
    expect(await screen.findByText('Top 3 Albums')).toBeInTheDocument()
  })
})
