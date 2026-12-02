// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { BACKUP_TABLE_BY_KEY } from '@/core/ops/backup'
import { backupDataSchema } from '@/server/schemas/admin'

describe('backup restore schema', () => {
  // A table added to backups but not to the restore schema makes every new
  // backup unrestorable (strictObject rejects the unknown key).
  it('accepts every table a backup writes', () => {
    const accepted = new Set(Object.keys(backupDataSchema.shape))
    expect(Object.keys(BACKUP_TABLE_BY_KEY).filter((k) => !accepted.has(k))).toEqual([])
  })
})
