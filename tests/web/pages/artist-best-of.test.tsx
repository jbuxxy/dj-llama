// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ArtistDiscographyPage } from '@/web/pages/artist-discography'

const pick = {
  albumId: 'apple:9',
  title: 'The Platinum Collection',
  releaseDate: '2000-11-13',
  owned: false,
  songs: 51,
  hits: 18,
  of: 20,
  missing: ['Cool Cat'],
}
const song = (n: number, owned = false) => ({
  trackId: `apple:${n}`,
  title: `Song ${n}`,
  artistName: 'Queen',
  owned,
})
let bestOf: unknown
let posts: Array<Record<string, unknown>> = []

beforeEach(() => {
  posts = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        })
      if (init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)))
        return json({ status: 'dispatched', kind: 'track' }, 201)
      }
      if (url.includes('/best-of')) return bestOf ? json(bestOf) : json({ detail: 'down' }, 502)
      if (url.includes('/requests/artist/'))
        return json({
          artistId: 'apple:1',
          artistName: 'Queen',
          genres: [],
          albums: [{ albumId: 'apple:2', title: 'Jazz', kind: 'album', owned: false }],
        })
      if (url.includes('/library/songs')) return json({ items: [] })
      if (url.includes('/requests/requested')) return json({ items: [] })
      return json({ id: 1, username: 'jo', isAdmin: true })
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const show = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/requests/artist/apple:1']}>
        <Routes>
          <Route path="/requests/artist/:mbid" element={<ArtistDiscographyPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )

it('puts the best pick first and says why', async () => {
  bestOf = { albums: [pick, { ...pick, albumId: 'apple:8', title: 'Greatest Hits' }], topSongs: [] }
  show()
  expect(await screen.findByText('Has 18 of their 20 most popular songs')).toBeTruthy()
  expect(screen.getByText('Not on it: Cool Cat')).toBeTruthy()
  expect(screen.getByText('Greatest Hits')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Request The Platinum Collection (Best Of)' }))
  await waitFor(() => expect(posts[0]).toMatchObject({ kind: 'album', albumId: 'apple:9' }))
})

it('suggests a holiday album when there is one', async () => {
  const seasonal = { albumId: 'apple:7', title: 'Queen Christmas', owned: false, songs: 12 }
  bestOf = { albums: [pick], topSongs: [], seasonal }
  show()
  expect(await screen.findByText('For the holidays')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Request Queen Christmas (Best Of)' }))
  await waitFor(() => expect(posts[0]).toMatchObject({ kind: 'album', albumId: 'apple:7' }))
})

it('offers the top songs instead, asking before getting them all', async () => {
  bestOf = { albums: [], topSongs: [song(1), song(2, true), song(3)] }
  show()
  fireEvent.click(await screen.findByRole('button', { name: 'Get the missing ones (2)' }))
  expect(posts).toEqual([])
  fireEvent.click(await screen.findByRole('button', { name: 'Get them' }))
  await waitFor(() => expect(posts.map((p) => p.trackTitle)).toEqual(['Song 1', 'Song 3']))
})

it('keeps the rest of the page when the lookup fails', async () => {
  bestOf = null
  show()
  expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(screen.getByText('Jazz')).toBeTruthy()
})
