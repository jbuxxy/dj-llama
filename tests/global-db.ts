import { randomBytes } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'

// Every test run gets its own empty, migrated database, and DATABASE_URL is
// pointed at it before any test file loads. Several integration tests write
// straight to "the" database (backup-integration TRUNCATEs every table), so
// without this, running the suite with DATABASE_URL (or DB_*) set to a real
// database -- even a staging copy -- wipes it. Confirmed the hard way
// 2026-12-01 (a test copy) and 2026-07-27 (production).

function sourceUrl(): string | null {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  const { DB_HOST, DB_USER, DB_PASS, DB_NAME, DB_PORT } = process.env
  if (!DB_HOST || !DB_USER || !DB_NAME) return null
  const auth = DB_PASS ? `${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASS)}` : DB_USER
  return `postgres://${auth}@${DB_HOST}:${DB_PORT ?? 5432}/${DB_NAME}`
}

export default async function setup() {
  const base = sourceUrl()
  if (!base) return () => {}
  const name = `test_run_${randomBytes(6).toString('hex')}`
  // Talk to the server through its maintenance database: the database the
  // URL names is never connected to at all (and needn't exist).
  const maintenance = new URL(base)
  maintenance.pathname = '/postgres'
  const admin = new pg.Pool({ connectionString: maintenance.toString() })
  await admin.query(`CREATE DATABASE "${name}"`)
  await admin.end()
  const url = new URL(base)
  url.pathname = `/${name}`
  const pool = new pg.Pool({ connectionString: url.toString() })
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' })
  await pool.end()

  // Workers inherit these: every connection, direct or via @/db, lands here.
  process.env.DATABASE_URL = url.toString()
  process.env.DB_NAME = name
  console.log(`[tests] using throwaway database ${name}`)

  return async () => {
    const cleanup = new pg.Pool({ connectionString: maintenance.toString() })
    await cleanup.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {})
    await cleanup.end()
  }
}
