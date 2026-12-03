// @vitest-environment node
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
    // Reference ciphertext made once with a stock bf-cbc cipher (IV 0..7).
    // Fixed bytes rather than encrypting here: OpenSSL 3 (CI) has no Blowfish,
    // which is why the app ships its own decryptor.
    const key = trackKey('123456')
    const plain = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 7 + 3) & 0xff))
    const encrypted = Buffer.from(
      '1ff178f87eece93941899fcc1b1d60604132f9d44bda76cb0ea17194881e295e' +
        '567fa1832b5ad6e83a819561cfeee6a125f797b0fb86781ca9d8f5735eb80d88',
      'hex',
    )
    expect(decryptChunk(encrypted, key).equals(plain)).toBe(true)
  })
})
