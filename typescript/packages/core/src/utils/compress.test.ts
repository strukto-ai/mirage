// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Mirrors python/tests/utils/test_compress.py.

import { describe, expect, it, vi } from 'vitest'
import { materialize } from '../io/types.ts'
import { YIELD_INTERVAL } from '../io/yield_budget.ts'
import { yieldBytes } from '../io/stream.ts'
import { crc32 } from 'node:zlib'
import { gunzipStream, gzipCompressStream } from './compress.ts'
import { GzipDataError } from './errors.ts'
import { gzip } from '../../tests/fixtures/gzip.ts'

const GZIP_CHUNK_SIZE = 65536
const ENC = new TextEncoder()
const DEC = new TextDecoder()

it('yields while draining expanded output and closes an interrupted source', async () => {
  const size = GZIP_CHUNK_SIZE * 20
  const archive = await gzip(new Uint8Array(size).fill(120))
  let now = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
    now += YIELD_INTERVAL + 1
    return now
  })
  let closed = false
  const controller = new AbortController()
  let written = 0
  async function* source(): AsyncIterable<Uint8Array> {
    try {
      yield* yieldBytes(archive)
    } finally {
      closed = true
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    for await (const data of gunzipStream(source())) {
      written += data.byteLength
      timer ??= setTimeout(() => {
        controller.abort()
      }, 0)
      if (controller.signal.aborted) break
    }
    expect(written).toBeGreaterThan(0)
    expect(written).toBeLessThan(size)
    expect(closed).toBe(true)
  } finally {
    clearTimeout(timer)
    clock.mockRestore()
  }
})
// gzip -n of "hello\n": a fixed ten-byte header, the deflate body, trailer.
const HELLO = new Uint8Array([
  0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 0xcb, 0x48, 0xcd, 0xc9, 0xc9, 0xe7, 2, 0, 0x20, 0x30, 0x3a,
  0x36, 6, 0, 0, 0,
])
const HCRC_HEAD = new Uint8Array([...HELLO.subarray(0, 3), 2, ...HELLO.subarray(4, 10)])

function cat(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(parts.flatMap((p) => [...p]))
}

function render(err: unknown): string {
  if (!(err instanceof GzipDataError)) throw err
  return err.render('f')
}

async function gunzipPartial(
  bytes: Uint8Array,
  passthrough = false,
): Promise<[Uint8Array, GzipDataError | null]> {
  const parts: Uint8Array[] = []
  try {
    for await (const part of gunzipStream(yieldBytes(bytes), false, passthrough)) parts.push(part)
  } catch (err) {
    if (!(err instanceof GzipDataError)) throw err
    return [cat(...parts), err]
  }
  return [cat(...parts), null]
}

describe('gunzipStream', () => {
  it('decompresses every member', async () => {
    const hello = await gzip(ENC.encode('hello\n'))
    const both = new Uint8Array([...hello, ...hello])
    const [out, failure] = await gunzipPartial(both)
    expect([DEC.decode(out), failure]).toEqual(['hello\nhello\n', null])
  })

  // gzip 1.13: no header, or a header gzip does not support, is reported and
  // skipped, while a short, truncated or corrupt input ends the run.
  it.each([
    ['empty', new Uint8Array(0), '\ngzip: f: unexpected end of file\n', true],
    ['one byte', ENC.encode('x'), '\ngzip: f: unexpected end of file\n', true],
    ['plain', ENC.encode('hello\n'), '\ngzip: f: not in gzip format\n', false],
    ['a bare header', HELLO.subarray(0, 10), '\ngzip: f: unexpected end of file\n', true],
    [
      'a cut trailer',
      HELLO.subarray(0, HELLO.length - 3),
      '\ngzip: f: unexpected end of file\n',
      true,
    ],
    [
      'corrupt',
      new Uint8Array([0x1f, 0x8b, 8, 0, ...ENC.encode('garbage-here')]),
      '\ngzip: f: invalid compressed data--format violated\n',
      true,
    ],
    [
      'method 7',
      new Uint8Array([0x1f, 0x8b, 7]),
      'gzip: f: unknown method 7 -- not supported\n',
      false,
    ],
    [
      'encrypted',
      new Uint8Array([0x1f, 0x8b, 8, 0x20]),
      'gzip: f is encrypted -- not supported\n',
      false,
    ],
    [
      'reserved flags',
      new Uint8Array([0x1f, 0x8b, 8, 0x48]),
      'gzip: f has flags 0x48 -- not supported\n',
      false,
    ],
    [
      'a bad header checksum',
      cat(HCRC_HEAD, new Uint8Array(2), HELLO.subarray(10)),
      `gzip: f: header checksum 0x0000 != computed checksum 0x${(crc32(HCRC_HEAD) & 0xffff).toString(16).padStart(4, '0')}\n`,
      false,
    ],
  ] as const)('refuses %s with gzip reason and severity', async (_name, data, reason, fatal) => {
    const [, failure] = await gunzipPartial(data)
    expect(render(failure)).toBe(reason)
    expect(failure).toMatchObject({ fatal })
  })

  it('skips the optional header fields', async () => {
    const head = cat(HELLO.subarray(0, 3), new Uint8Array([0x1e]), HELLO.subarray(4, 10))
    const fields = cat(head, new Uint8Array([3, 0]), ENC.encode('abc'))
    const named = cat(fields, ENC.encode('name\0comment\0'))
    const crc = crc32(named) & 0xffff
    const data = cat(named, new Uint8Array([crc & 0xff, crc >> 8]), HELLO.subarray(10))
    const [out, failure] = await gunzipPartial(data)
    expect([DEC.decode(out), failure]).toEqual(['hello\n', null])
  })

  it.each([
    [
      'both',
      new Uint8Array(8),
      [
        '\ngzip: {}: invalid compressed data--crc error',
        '\ngzip: {}: invalid compressed data--length error',
      ],
    ],
    [
      'the CRC',
      cat(new Uint8Array(4), HELLO.subarray(-4)),
      ['\ngzip: {}: invalid compressed data--crc error'],
    ],
    [
      'the length',
      cat(HELLO.subarray(-8, -4), new Uint8Array(4)),
      ['\ngzip: {}: invalid compressed data--length error'],
    ],
  ] as const)('names %s after the inflated bytes', async (_name, trailer, reasons) => {
    // gzip 1.13 writes what it inflated, then names each mismatch.
    const data = cat(HELLO.subarray(0, -8), trailer, HELLO)
    const decoded = gunzipStream(yieldBytes(data))[Symbol.asyncIterator]()
    expect((await decoded.next()).value).toEqual(ENC.encode('hello\n'))
    await expect(decoded.next()).rejects.toMatchObject({ reasons, fatal: true })
  })

  it('only skips the input on a trailer mismatch under test', async () => {
    const data = cat(HELLO.subarray(0, -8), new Uint8Array(8))
    await expect(materialize(gunzipStream(yieldBytes(data), true))).rejects.toMatchObject({
      fatal: false,
    })
  })

  it.each([
    ['trailing garbage', cat(HELLO, ENC.encode('junk')), 'hello\n', true],
    ['a zeroed trailer', cat(HELLO.subarray(0, -8), new Uint8Array(8)), 'hello\n', true],
    ['a cut trailer', cat(HELLO, HELLO.subarray(0, -3)), 'hello\nhello\n', true],
  ] as const)('keeps what gzip wrote before %s', async (_name, data, decoded, keeps) => {
    const [out, failure] = await gunzipPartial(data)
    expect([DEC.decode(out), failure?.keepsOutput]).toEqual([decoded, keeps])
    const [whole, none] = await gunzipPartial(HELLO)
    expect([DEC.decode(whole), none]).toEqual(['hello\n', null])
  })

  it.each([
    ['a first member', cat(HELLO.subarray(0, 2), new Uint8Array([7]), HELLO.subarray(3)), false],
    ['a second member', cat(HELLO, HELLO.subarray(0, 2), new Uint8Array([7])), true],
    ['trailing garbage', cat(HELLO, ENC.encode('junk')), true],
  ] as const)('keeps the members before a refusal of %s: %s', async (_name, data, keeps) => {
    const [, failure] = await gunzipPartial(data)
    expect(failure).toMatchObject({ fatal: false, keepsOutput: keeps })
  })
})

describe('gunzipStream', () => {
  it.each([1, 7, 65536])(
    'handles member boundaries and padding at chunk width %i',
    async (width) => {
      const hello = await gzip(ENC.encode('hello\n'))
      const data = new Uint8Array([...hello, ...hello, 0, 0])
      async function* source(): AsyncIterable<Uint8Array> {
        for (let offset = 0; offset < data.length; offset += width)
          yield* yieldBytes(data.subarray(offset, offset + width))
      }
      expect(DEC.decode(await materialize(gunzipStream(source())))).toBe('hello\nhello\n')
    },
  )

  it('yields bounded expansion before reading more input', async () => {
    const archive = await gzip(ENC.encode('x'.repeat(GZIP_CHUNK_SIZE * 20)))
    const reads: number[] = []
    const closed: boolean[] = []
    async function* source(): AsyncIterable<Uint8Array> {
      try {
        reads.push(1)
        yield* yieldBytes(archive)
        reads.push(2)
        yield* yieldBytes(archive)
      } finally {
        closed.push(true)
      }
    }
    const decoded = gunzipStream(source())[Symbol.asyncIterator]()
    expect((await decoded.next()).value).toEqual(ENC.encode('x'.repeat(GZIP_CHUNK_SIZE)))
    expect(reads).toEqual([1])
    await decoded.return()
    expect(reads).toEqual([1])
    expect(closed).toEqual([true])
  })

  it.each([
    ['header', ENC.encode('not gzip')],
    ['trailer', cat(HELLO.subarray(0, -8), new Uint8Array(8))],
  ] as const)('awaits source cleanup before reporting a bad %s', async (_name, data) => {
    let closing!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      closing = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let closed = false
    let settled = false
    async function* source(): AsyncGenerator<Uint8Array> {
      try {
        yield data
        throw new Error('read past corrupt member')
      } finally {
        closing()
        await released
        closed = true
      }
    }
    const compressed = source()
    const decoding = materialize(gunzipStream(compressed)).finally(() => {
      settled = true
    })
    const failure = expect(decoding).rejects.toBeInstanceOf(GzipDataError)
    try {
      await Promise.race([started, decoding])
      expect(settled).toBe(false)
      expect(closed).toBe(false)
      release()
      await failure
      expect(closed).toBe(true)
    } finally {
      release()
      await failure
      await compressed.return(undefined)
    }
  })

  it('reports trailing garbage after yielding valid output', async () => {
    const archive = await gzip(ENC.encode('hello\n'))
    const decoded = gunzipStream(yieldBytes(new Uint8Array([...archive, ...ENC.encode('junk')])))[
      Symbol.asyncIterator
    ]()
    expect((await decoded.next()).value).toEqual(ENC.encode('hello\n'))
    await expect(decoded.next()).rejects.toMatchObject({ exitCode: 2, fatal: false })
  })
})

it('still tells the facts when a warning keeps the output', async () => {
  const heard: number[] = []
  const header = [0x1f, 0x8b, 8, 0, 0x72, 0x83, 0x7b, 0x3a, 0, 3]
  const body = [0xcb, 0x48, 0xcd, 0xc9, 0xc9, 0xe7, 0x02, 0x00]
  const trailer = [0x20, 0x30, 0x3a, 0x36, 6, 0, 0, 0]
  const junk = [...new TextEncoder().encode('junk')]
  const data = new Uint8Array([...header, ...body, ...trailer, ...junk])
  await expect(
    materialize(
      gunzipStream(yieldBytes(data), false, false, (facts) => {
        heard.push(facts.mtime)
      }),
    ),
  ).rejects.toMatchObject({ keepsOutput: true })
  expect(heard).toEqual([0x3a7b8372])
})

it('preserves buffered output in a large member', async () => {
  const text = 'x'.repeat(GZIP_CHUNK_SIZE * 20 + 13)
  const [out, failure] = await gunzipPartial(await gzip(ENC.encode(text)))
  expect([DEC.decode(out), failure]).toEqual([text, null])
})

it.each([1, 7, 65536])(
  'distinguishes complete bodies at EOF with chunk width %i',
  async (width) => {
    for (const [data, keepsOutput] of [
      [HELLO.subarray(0, -8), true],
      [HELLO.subarray(0, -3), true],
      [cat(HELLO, HELLO.subarray(0, 2)), true],
      [HELLO.subarray(0, 2), false],
      [cat(HELLO, HELLO.subarray(0, 10)), false],
      [HELLO.subarray(0, -9), false],
    ] as const) {
      async function* source(): AsyncIterable<Uint8Array> {
        for (let offset = 0; offset < data.length; offset += width)
          yield* yieldBytes(data.subarray(offset, offset + width))
      }
      await expect(materialize(gunzipStream(source()))).rejects.toMatchObject({
        fatal: true,
        keepsOutput,
      })
    }
  },
)

it.each([1, 7, 65536])('reads optional fields and header CRC at width %i', async (width) => {
  for (const fields of [
    new Uint8Array(4),
    cat(new Uint8Array([3, 0]), ENC.encode('abcname\0comment\0')),
  ]) {
    const head = cat(HELLO.subarray(0, 3), new Uint8Array([0x1e]), HELLO.subarray(4, 10), fields)
    const crc = crc32(head) & 0xffff
    const member = cat(head, new Uint8Array([crc & 0xff, crc >> 8]), HELLO.subarray(10))
    const data = cat(member, member)
    async function* source(): AsyncIterable<Uint8Array> {
      for (let offset = 0; offset < data.length; offset += width)
        yield* yieldBytes(data.subarray(offset, offset + width))
    }
    expect(DEC.decode(await materialize(gunzipStream(source())))).toBe('hello\nhello\n')
  }
})

it.each([0x04, 0x08, 0x10, 0x02])('rejects EOF in consumed optional field %i', async (flag) => {
  for (const prefix of [new Uint8Array(), HELLO]) {
    const head = cat(HELLO.subarray(0, 3), new Uint8Array([flag]), HELLO.subarray(4, 10))
    const extra = flag === 0x04 ? new Uint8Array([255, 255, 97, 98, 99]) : new Uint8Array()
    const [, failure] = await gunzipPartial(cat(prefix, head, extra))
    expect(failure).toMatchObject({
      fatal: true,
      keepsOutput: prefix.length > 0,
    })
  }
})

it.each([0x08, 0x10])('consumes long header field %i without growing copies', async (flag) => {
  for (const terminated of [false, true]) {
    const head = cat(HELLO.subarray(0, 3), new Uint8Array([flag | 0x02]), HELLO.subarray(4, 10))
    const chunk = new Uint8Array(GZIP_CHUNK_SIZE).fill(120)
    const copies = vi.spyOn(Uint8Array.prototype, 'slice')
    async function* source(): AsyncIterable<Uint8Array> {
      yield* yieldBytes(head)
      let crc = crc32(head)
      for (let i = 0; i < 128; i++) {
        yield* yieldBytes(chunk)
        crc = crc32(chunk, crc)
      }
      if (terminated) {
        crc = crc32(new Uint8Array(1), crc) & 0xffff
        yield* yieldBytes(cat(new Uint8Array([0, crc & 0xff, crc >> 8]), HELLO.subarray(10)))
      }
    }
    try {
      const decoded = materialize(gunzipStream(source()))
      if (terminated) expect(DEC.decode(await decoded)).toBe('hello\n')
      else
        await expect(decoded).rejects.toMatchObject({
          fatal: true,
          reasons: ['\ngzip: {}: unexpected end of file'],
        })
      expect(
        copies.mock.contexts.every(
          (bytes) => bytes instanceof Uint8Array && bytes.byteLength <= GZIP_CHUNK_SIZE,
        ),
      ).toBe(true)
    } finally {
      copies.mockRestore()
    }
  }
})

it('stores the filename before the compressed bytes', async () => {
  const named = await gzip(new TextEncoder().encode('hello\nworld\n'), 'a.txt')
  expect((named[3] ?? 0) & 8).toBe(8)
  expect(new TextDecoder().decode(named.subarray(10, 16))).toBe('a.txt\0')
  const [data, failure] = await gunzipPartial(named.subarray(0, 20))
  expect(new TextDecoder().decode(data)).toBe('hel')
  expect(failure).not.toBeNull()
  const [whole, none] = await gunzipPartial(named)
  expect([new TextDecoder().decode(whole), none]).toEqual(['hello\nworld\n', null])
})

it.each([null, 1, 9])(
  'bounds gzip output and round trips incompressible input at level %s',
  async (level) => {
    const data = new Uint8Array(512 * 1024)
    let state = 42
    for (let i = 0; i < data.length; i++) {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      data[i] = state & 255
    }
    async function* source() {
      yield await Promise.resolve(data)
    }
    const parts: Uint8Array[] = []
    for await (const part of gzipCompressStream(source(), level)) {
      expect(part.byteLength).toBeLessThanOrEqual(16384)
      parts.push(part)
    }
    const joined = new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer())
    expect(await gunzipPartial(joined)).toEqual([data, null])
  },
  // 512 KB is compressed, inflated and compared byte by byte, which coverage
  // slows past the 5 s default on CI.
  30_000,
)

it('produces gzip output before EOF and closes its source on early return', async () => {
  let closed = false
  async function* source() {
    try {
      yield await Promise.resolve(new TextEncoder().encode('hello'))
      throw new Error('read past first output')
    } finally {
      closed = true
    }
  }
  const stream = gzipCompressStream(source())
  expect((await stream.next()).value?.subarray(0, 2)).toEqual(new Uint8Array([0x1f, 0x8b]))
  await stream.return()
  expect(closed).toBe(true)
})
