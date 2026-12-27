// @vitest-environment node
import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DuplicatesError } from '@/core/library/duplicates-service'
import { libraryDuplicatesRoutes } from '@/server/routes/library-duplicates'
import type { HonoEnv } from '@/server/types'

const job = { running: true, total: 1, results: [] }
const service = {
  list: vi.fn(async () => ({ items: [], total: 0 })),
  preview: vi.fn(async () => ({ items: [] })),
  resolve: vi.fn(async () => {}),
  job: () => job,
  cover: vi.fn(async (id: number) => (id === 1 ? Buffer.from('jpeg') : null)),
  ignored: vi.fn(async () => []),
  ignore: vi.fn(async () => {}),
  unignore: vi.fn(async () => true),
  trash: vi.fn(async () => []),
  restore: vi.fn(async () => {}),
  emptyTrash: vi.fn(async () => 3),
}
const app = new Hono<HonoEnv>()
app.use('*', async (c, next) => {
  const as = c.req.header('x-as')
  if (as) c.set('userId', Number(as))
  return next()
})
app.route(
  '/',
  libraryDuplicatesRoutes({
    duplicates: service,
    getUserById: async (id: number) => ({ id, isAdmin: id === 1 }),
  } as never),
)
const call = (as: number | null, method: string, path: string, body?: unknown) =>
  app.request(`/api/v1/library/duplicates${path}`, {
    method,
    headers: {
      ...(as ? { 'x-as': String(as) } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
const setId = 'a'.repeat(20)
const good = { decisions: [{ setId, masterId: 1, removeIds: [2] }] }

beforeEach(() => vi.clearAllMocks())

describe('library duplicates routes', () => {
  it('are for admins only', async () => {
    const all: Array<[string, string, unknown?]> = [
      ['GET', ''],
      ['POST', '/preview', good],
      ['POST', '/resolve', good],
      ['GET', '/job'],
      ['GET', '/cover/1'],
      ['GET', '/ignored'],
      ['POST', '/ignored', { setId }],
      ['DELETE', '/ignored/1'],
      ['GET', '/trash'],
      ['POST', '/trash/1/restore'],
      ['DELETE', '/trash'],
    ]
    for (const [method, path, body] of all) {
      expect((await call(2, method, path, body)).status, `${method} ${path}`).toBe(403)
      expect((await call(null, method, path, body)).status, `${method} ${path}`).toBe(401)
      expect((await call(1, method, path, body)).status, `${method} ${path}`).toBeLessThan(300)
    }
    expect(service.emptyTrash).toHaveBeenCalledTimes(1)
    expect(service.resolve).toHaveBeenCalledTimes(1)
  })

  it('serves covers for the browser to keep, but not for shared caches', async () => {
    const res = await call(1, 'GET', '/cover/1')
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('cache-control')).toContain('private')
    expect(await res.text()).toBe('jpeg')
    expect((await call(1, 'GET', '/cover/2')).status).toBe(404)
    expect((await call(1, 'GET', '/cover/x')).status).toBe(400)
  })

  it('refuses bad input and explains a refusal', async () => {
    for (const decisions of [
      [],
      [{ setId, masterId: 1, removeIds: [] }],
      [{ setId: '../x', masterId: 1, removeIds: [2] }],
      [good.decisions[0], good.decisions[0]],
    ]) {
      expect((await call(1, 'POST', '/resolve', { decisions })).status).toBe(400)
    }
    expect(service.resolve).not.toHaveBeenCalled()
    service.resolve.mockRejectedValueOnce(new DuplicatesError('This set changed'))
    const res = await call(1, 'POST', '/resolve', good)
    expect(res.status).toBe(409)
    expect(await res.text()).toContain('This set changed')
  })
})
