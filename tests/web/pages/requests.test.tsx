// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RequestsPage } from '@/web/pages/requests'

let requested: unknown[] = []
const download = {
  id: 5,
  kind: 'album',
  title: 'Parklife',
  artistName: 'Blur',
  status: 'downloading',
  progress: 42,
  source: 'deezer',
  attempts: 1,
  triedCount: 0,
  childCount: 0,
  coverUrl: null,
}

beforeEach(() => {
  requested = []
  sessionStorage.clear()
  sessionStorage.setItem('djllama:requests-query', 'sunrise')
  window.scrollTo = vi.fn()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url.includes('/requests/requested')) return json({ items: requested })
      if (url.includes('/requests/activity'))
        return json({
          items: [download, { ...download, id: 6, title: 'Leisure', status: 'queued' }],
          counts: { progress: 2, attention: 0, waiting: 0, done: 0 },
          sourceHealth: {},
        })
      if (url.includes('/requests/search'))
        return json({
          albums: [
            {
              kind: 'album',
              albumId: 'apple:1',
              artistName: 'Various Artists',
              albumTitle: 'Sunrise on the Reaping',
              releaseKind: 'compilation',
              alreadyOwned: false,
            },
          ],
          artists: [],
        })
      if (init?.method === 'POST') {
        requested = [
          {
            kind: 'album',
            albumId: 'apple:1',
            artistName: 'Various Artists',
            trackTitle: null,
            state: 'dispatched',
          },
        ]
        return json({ id: 1, kind: 'album', status: 'dispatched' })
      }
      if (url.includes('/requests/pending')) return json([])
      if (url.includes('/requests')) return json({ items: [], total: 0 })
      return json({ id: 1, username: 'me', isAdmin: false })
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function show(path = '/requests') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <RequestsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

it('keeps showing Requested after a request, including on a fresh visit', async () => {
  const page = show()
  fireEvent.click(await screen.findByRole('button', { name: 'Request' }, { timeout: 3000 }))
  await screen.findByText('Requested')
  expect(screen.queryByRole('button', { name: 'Request' })).toBeNull()

  page.unmount()
  show()
  await screen.findByText('Requested', undefined, { timeout: 3000 })
  expect(screen.queryByRole('button', { name: 'Request' })).toBeNull()
})

it('shows progress and what is next in the Queue section', async () => {
  show()
  const nav = screen.getByRole('navigation', { name: 'Requests sections' })
  fireEvent.click(await within(nav).findByRole('button', { name: 'Queue, 2' }))
  await waitFor(() => expect(screen.getByText(/Downloading from Deezer · 42%/)).toBeTruthy())
  expect(screen.getByText('Up Next (1)')).toBeTruthy()
  expect(within(nav).queryByRole('button', { name: /Approvals/ })).toBeNull()
})
