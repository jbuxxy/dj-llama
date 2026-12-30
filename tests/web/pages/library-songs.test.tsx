// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GoneTab } from '@/web/components/library/gone-tab'
import { OwnedSongs } from '@/web/components/library/owned-songs'

configure({ asyncUtilTimeout: 10_000 })
vi.setConfig({ testTimeout: 30_000 })

const song = (id: number, title: string, albumTitle: string) => ({
  id,
  title,
  albumTitle,
  artistName: 'Blur',
  albumArtist: 'Blur',
  trackNumber: id,
  discNumber: 1,
  durationMs: 1000,
  qualityTier: 'high',
  missing: false,
  since: new Date().toISOString(),
})
let posts: Array<{ url: string; body: unknown }> = []

beforeEach(() => {
  posts = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') posts.push({ url, body: JSON.parse(String(init.body)) })
      const body = init?.method
        ? { removed: 2, failed: [], queued: 2 }
        : { items: [song(1, 'Tender', '13'), song(2, 'Coffee', '13'), song(3, 'Song 2', 'Blur')] }
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const show = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  )

it('deletes an album or one song, only after asking', async () => {
  show(<OwnedSongs artist="Blur" />)
  fireEvent.click(await screen.findByLabelText('Delete all of 13'))
  expect(screen.getByText(/This deletes 2 songs/)).toBeTruthy()
  fireEvent.click(screen.getByText('Cancel'))
  expect(posts).toEqual([])

  fireEvent.click(screen.getByText('13'))
  fireEvent.click(screen.getByLabelText('Delete Tender'))
  const dialog = screen.getByRole('dialog')
  fireEvent.click([...dialog.querySelectorAll('button')].at(-1) as HTMLElement)
  await waitFor(() => expect(posts).toHaveLength(1))
  expect(posts[0]).toMatchObject({ body: { ids: [1] } })
  expect(posts[0]?.url).toContain('/library/songs/delete')
})

it('downloads missing songs again by album, or forgets them', async () => {
  show(<GoneTab list="missing" />)
  fireEvent.click(await screen.findByLabelText('Download again: 13'))
  await waitFor(() => expect(posts).toHaveLength(1))
  expect(posts[0]).toMatchObject({ body: { ids: [1, 2] } })
  expect(posts[0]?.url).toContain('/library/missing/download')
  expect(screen.getByLabelText('Forget Blur')).toBeTruthy()
})

it('monitors deleted songs, with nothing to forget', async () => {
  show(<GoneTab list="unmonitored" />)
  fireEvent.click(await screen.findByLabelText('Monitor: Blur'))
  await waitFor(() => expect(posts[0]?.url).toContain('/library/unmonitored/download'))
  expect(screen.queryByText('Forget')).toBeNull()
})
