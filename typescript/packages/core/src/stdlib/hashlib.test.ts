import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { Digest, md5Hex, sha1Hex } from './hashlib.ts'

it.each([0, 1, 55, 56, 63, 64, 65, 127, 128, 16383, 16384, 16385, 1 << 20, 4 << 20])(
  'takes the MD5 of %i bytes across blocks, padding and the pauses for the event loop',
  async (size) => {
    const data = Uint8Array.from({ length: size + 7 }, (_, i) => (i * 31) % 256).subarray(7)
    expect(await md5Hex(data)).toBe(createHash('md5').update(data).digest('hex'))
  },
)

function seeded(length: number, seed: number): Uint8Array {
  let state = seed >>> 0
  return Uint8Array.from({ length }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state >>> 24
  })
}

// Splits that never land on a 64-byte boundary, so every update carries a
// partial block into the next one.
function splitAt(data: Uint8Array, sizes: readonly number[]): Uint8Array[] {
  const out: Uint8Array[] = []
  let at = 0
  for (const size of sizes) {
    if (at >= data.byteLength) break
    out.push(data.subarray(at, Math.min(at + size, data.byteLength)))
    at += size
  }
  if (at < data.byteLength) out.push(data.subarray(at))
  return out
}

it.each([0, 55, 56, 64, 200_000])(
  'SHA-1 fed in uneven chunks agrees with sha1Hex (%i bytes)',
  async (size) => {
    const data = seeded(size, size + 1)
    const hasher = new Digest('sha1')
    for (const chunk of splitAt(data, [1, 63, 65, 16_387])) hasher.update(chunk)
    expect(hasher.digest()).toBe(await sha1Hex(data))
  },
)

it.each([0, 55, 56, 64, 200_000])(
  'MD5 fed in uneven chunks agrees with node (%i bytes)',
  (size) => {
    const data = seeded(size, size + 1)
    const hasher = new Digest('md5')
    for (const chunk of splitAt(data, [1, 63, 65, 16_387])) hasher.update(chunk)
    expect(hasher.digest()).toBe(createHash('md5').update(data).digest('hex'))
  },
)

it.each([
  ['no crypto', undefined],
  ['no subtle', {}],
])('sha1Hex falls back and yields with %s', async (_name, cryptoValue) => {
  vi.stubGlobal('crypto', cryptoValue)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    expect(await sha1Hex(new Uint8Array(0))).toBe(createHash('sha1').digest('hex'))
    const data = seeded(1024 * 1024 + 24, 42).subarray(7)
    const expected = createHash('sha1').update(data).digest('hex')
    let yielded = false
    timer = setTimeout(() => {
      yielded = true
    }, 0)
    expect(await sha1Hex(data)).toBe(expected)
    expect(yielded).toBe(true)
  } finally {
    clearTimeout(timer)
    vi.unstubAllGlobals()
  }
})

it.each(['md5', 'sha1', 'sha256'] as const)(
  'keeps concurrent %s digests independent across input windows',
  (algorithm) => {
    const data = seeded(1024 * 1024 + 65, 42).subarray(7)
    const first = new Digest(algorithm)
    const second = new Digest(algorithm)
    try {
      first.update(data.subarray(0, 63))
      second.update(data.subarray(63))
      first.update(data.subarray(63))
      expect(first.digest()).toBe(createHash(algorithm).update(data).digest('hex'))
      expect(second.digest()).toBe(createHash(algorithm).update(data.subarray(63)).digest('hex'))
    } finally {
      first.close()
      second.close()
    }
  },
)

it('releases a digest after completion or abandonment', () => {
  const completed = new Digest('md5')
  expect(completed.digest()).toBe(createHash('md5').digest('hex'))
  expect(() => {
    completed.update(new Uint8Array([1]))
  }).toThrow()
  completed.close()
  const abandoned = new Digest('sha1')
  abandoned.update(new Uint8Array([1, 2]))
  abandoned.close()
  abandoned.close()
  expect(() => abandoned.digest()).toThrow()
})
