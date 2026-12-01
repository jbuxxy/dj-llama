// @vitest-environment node
import { createCipheriv } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { decryptChunk, trackKey } from '@/core/acquire/sources/deezer'

describe('Deezer stripe decryption', () => {
  it('derives a 16-byte per-track key deterministically', () => {
    const k = trackKey('3509403671')
    expect(k).toHaveLength(16)
    expect(trackKey('3509403671').equals(k)).toBe(true)
    expect(trackKey('1').equals(k)).toBe(false)
  })

  it('decrypts a Blowfish-CBC chunk back to the original bytes', () => {
    const key = trackKey('123456')
    const plain = Buffer.alloc(2048, 7)
    const c = createCipheriv('bf-cbc', key, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]))
    c.setAutoPadding(false)
    const encrypted = Buffer.concat([c.update(plain), c.final()])
    expect(encrypted.equals(plain)).toBe(false)
    expect(decryptChunk(encrypted, key).equals(plain)).toBe(true)
  })
})
