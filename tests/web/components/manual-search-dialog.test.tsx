// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  manualSearchApi: vi.fn(),
  pickManualResultApi: vi.fn(async () => undefined),
  downloadFromLinkApi: vi.fn(async () => undefined),
}))
vi.mock('@/web/lib/api', async (orig) => ({
  ...(await orig<typeof import('@/web/lib/api')>()),
  ...api,
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const { ManualSearchDialog } = await import('@/web/components/requests/manual-search-dialog')

const item = {
  id: 5,
  kind: 'track',
  artistName: 'Don Rickles',
  title: 'Hot Potato',
  durationMs: 95_000,
} as never

beforeEach(() => vi.clearAllMocks())

describe('ManualSearchDialog', () => {
  it('searches with the edited words and queues the chosen result', async () => {
    api.manualSearchApi.mockResolvedValue({
      results: [
        {
          id: 'r1',
          source: 'deezer',
          tier: 'standard',
          label: 'Deezer',
          detail: {
            artistName: 'Don Rickles',
            title: 'Hot Potato (From "Toy Story")',
            durationMs: 96_000,
          },
        },
      ],
      errors: { soulseek: 'slskd down' },
    })
    const onQueued = vi.fn()
    const onClose = vi.fn()
    render(<ManualSearchDialog item={item} onClose={onClose} onQueued={onQueued} />)
    expect(screen.getByText(/about 1:35 long/)).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Song'), { target: { value: 'Hot Potato Toy Story' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    await screen.findByText(/Hot Potato \(From "Toy Story"\)/)
    expect(api.manualSearchApi).toHaveBeenCalledWith(5, 'Don Rickles', 'Hot Potato Toy Story')
    expect(screen.getByText(/Soulseek couldn't search: slskd down/)).toBeInTheDocument()
    expect(screen.getByText('Deezer · Standard · 1:36')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() => expect(api.pickManualResultApi).toHaveBeenCalledWith(5, 'r1'))
    expect(onQueued).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('uses a pasted link', async () => {
    render(<ManualSearchDialog item={item} onClose={vi.fn()} onQueued={vi.fn()} />)
    fireEvent.change(screen.getByPlaceholderText('https://'), {
      target: { value: 'https://youtu.be/dQw4w9WgXcQ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Use link' }))
    await waitFor(() =>
      expect(api.downloadFromLinkApi).toHaveBeenCalledWith(5, 'https://youtu.be/dQw4w9WgXcQ'),
    )
  })
})
