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

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { openStream } from '../rs/stream.ts'
import { SyncArchiveError } from './errors.ts'
import {
  type ArchiveControl,
  type ArchiveEvent,
  type ArchiveRecord,
  decodeArchive,
  encodeArchive,
} from './sync_archive.ts'
import { CHUNK_SIZE } from './cooperative.ts'
import { YIELD_CALLS } from './yield_budget.ts'

interface Part {
  readonly hex?: string
  readonly repeat?: string
  readonly count?: number
  readonly width?: number
  readonly frame?: string
}

interface Case {
  readonly name: string
  readonly reason?: string
  readonly sha256: string
  readonly parts: readonly (string | Part)[]
}

const CORPUS = JSON.parse(
  readFileSync(new URL('../../../../../rust/msync/tests/corpus.json', import.meta.url), 'utf8'),
) as Case[]

const enc = new TextEncoder()

function hex(text: string): Uint8Array {
  return Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
}

function frame(text: string): Uint8Array {
  const body = enc.encode(text)
  const out = new Uint8Array(4 + body.byteLength)
  new DataView(out.buffer).setUint32(0, body.byteLength)
  out.set(body, 4)
  return out
}

function bytesOf(c: Case): Uint8Array {
  const pieces: Uint8Array[] = []
  for (const part of c.parts) {
    if (typeof part === 'string') pieces.push(enc.encode(part))
    else if (part.hex !== undefined) pieces.push(hex(part.hex))
    else if (part.repeat !== undefined) {
      const unit = hex(part.repeat)
      for (let i = 0; i < (part.count ?? 0); i += 1) pieces.push(unit)
    } else if (part.count !== undefined) {
      for (let i = 0; i < part.count; i += 1) {
        const index = String(i).padStart(part.width ?? 0, '0')
        pieces.push(frame((part.frame ?? '').replaceAll('{index}', index)))
      }
    } else pieces.push(frame(part.frame ?? ''))
  }
  const out = new Uint8Array(pieces.reduce((n, p) => n + p.byteLength, 0))
  let at = 0
  for (const piece of pieces) {
    out.set(piece, at)
    at += piece.byteLength
  }
  return out
}

// eslint-disable-next-line @typescript-eslint/require-await -- The decoder reads an async source.
async function* chunked(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.byteLength; at += size) yield bytes.slice(at, at + size)
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of source) out.push(item)
  return out
}

function join(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

/** The control record and the entries, with their bodies, of decoded events. */
function recordsOf(events: readonly ArchiveEvent[]): [ArchiveControl, ArchiveRecord[]] {
  const control = events[0] as ArchiveControl
  const records: { entry: ArchiveRecord['entry']; body: Uint8Array[] }[] = []
  for (const event of events.slice(1)) {
    if (event.type === 'body') records[records.length - 1]?.body.push(event.data)
    else if (event.type !== 'end' && event.type !== 'control')
      records.push({ entry: event, body: [] })
  }
  return [control, records.map((r) => ({ entry: r.entry, body: join(r.body) }))]
}

describe('sync archive corpus', () => {
  it('holds the 65 cases at their digests', () => {
    expect(CORPUS).toHaveLength(65)
    for (const c of CORPUS) {
      expect(createHash('sha256').update(bytesOf(c)).digest('hex'), c.name).toBe(c.sha256)
    }
  })

  it.each(CORPUS)('decodes $name across chunk boundaries', async (c) => {
    const bytes = bytesOf(c)
    const sizes = bytes.byteLength <= 4096 ? [1, 7] : [4096]
    for (const size of [...sizes, Math.max(bytes.byteLength, 1)]) {
      const decoded = collect(decodeArchive(chunked(bytes, size)))
      if (c.reason !== undefined) {
        await expect(decoded, `${c.name} by ${String(size)}`).rejects.toEqual(
          new SyncArchiveError(c.reason),
        )
        continue
      }
      const [control, records] = recordsOf(await decoded)
      const again = join(await collect(encodeArchive(control, records)))
      expect(again, `${c.name} by ${String(size)}`).toEqual(bytes)
    }
  })
})

describe('encodeArchive', () => {
  const control: ArchiveControl = {
    type: 'control',
    purpose: 'apply',
    root: 'main',
    incarnation: '0123456789abcdef0123456789abcdef',
    epoch: null,
    attempt: null,
    base: 3,
    target: 4,
  }

  it('accepts the largest canonical header', async () => {
    const emptyHeader = '{"path":"a","target":"","type":"symlink"}'
    const target = 'x'.repeat(65_536 - emptyHeader.length)
    const entry = { type: 'symlink', path: 'a', target } as const
    const archive = join(await collect(encodeArchive(control, [{ entry }])))
    expect((await collect(decodeArchive(archive)))[1]).toEqual(entry)
  })

  it.each([70, 200])('refuses a %i KiB header past the frame limit', async (kib) => {
    const entry = { type: 'symlink', path: 'a', target: 'x'.repeat(kib * 1024) } as const
    await expect(collect(encodeArchive(control, [{ entry }]))).rejects.toEqual(
      new SyncArchiveError('header_length'),
    )
  })

  it('writes the body bytes it checked when the producer reuses its buffer', async () => {
    const data = Buffer.alloc(40 * 1024, 7)
    const sha256 = createHash('sha256').update(data).digest('hex')
    // eslint-disable-next-line @typescript-eslint/require-await -- The producer yields one ready buffer.
    async function* reused(): AsyncGenerator<Uint8Array> {
      yield data
      data.fill(0)
    }
    const entry = {
      type: 'file',
      path: 'f',
      mode: 0o644,
      mtimeNs: 1n,
      size: data.byteLength,
      sha256,
    } as const
    const archive = join(await collect(encodeArchive(control, [{ entry, body: reused() }])))
    const events = await collect(decodeArchive(archive))
    const body = join(events.flatMap((event) => (event.type === 'body' ? [event.data] : [])))
    expect(Buffer.compare(body, Buffer.alloc(40 * 1024, 7))).toBe(0)
  })

  it('writes what decodeArchive reads back', async () => {
    const body = enc.encode('hello\n')
    const sha256 = createHash('sha256').update(body).digest('hex')
    const records: ArchiveRecord[] = [
      { entry: { type: 'directory', path: 'a', mode: 0o755, mtimeNs: 10n ** 18n } },
      {
        entry: { type: 'file', path: 'a/f', mode: 0o644, mtimeNs: 2n, size: 6, sha256 },
        body: chunked(body, 2),
      },
      { entry: { type: 'symlink', path: 'b', target: '../x' } },
      { entry: { type: 'remove', path: 'c' } },
    ]
    const archive = join(await collect(encodeArchive(control, records)))
    const events = await collect(decodeArchive(archive))
    expect(events.map((e) => e.type)).toEqual([
      'control',
      'directory',
      'file',
      'body',
      'symlink',
      'remove',
      'end',
    ])
    expect(events[0]).toEqual(control)
    expect(events[1]).toEqual(records[0]?.entry)
    expect(events[3]).toEqual({ type: 'body', data: body })
  })

  it('yields during ready empty body chunks', async () => {
    let ran = false
    const data = enc.encode('x')
    // eslint-disable-next-line @typescript-eslint/require-await -- The body yields ready chunks.
    async function* body(): AsyncGenerator<Uint8Array> {
      setImmediate(() => {
        ran = true
      })
      const empty = new Uint8Array(0)
      for (let i = 0; i < YIELD_CALLS; i += 1) yield empty
      expect(ran).toBe(true)
      yield data
    }

    const sha256 = createHash('sha256').update(data).digest('hex')
    const archive = join(
      await collect(
        encodeArchive(control, [
          {
            entry: { type: 'file', path: 'f', mode: 0o644, mtimeNs: 1n, size: 1, sha256 },
            body: body(),
          },
        ]),
      ),
    )
    expect((await collect(decodeArchive(archive)))[2]).toEqual({ type: 'body', data })
  })

  it('yields within one large ready body', async () => {
    const data = new Uint8Array((YIELD_CALLS + 1) * CHUNK_SIZE).fill(7)
    const sha256 = createHash('sha256').update(data).digest('hex')
    const records: ArchiveRecord[] = [
      {
        entry: { type: 'file', path: 'f', mode: 0o644, mtimeNs: 1n, size: data.byteLength, sha256 },
        body: data,
      },
    ]
    const turn = { ran: false }
    const archive = encodeArchive(control, records)
    let count = 0
    let turned = -1
    while (!(await archive.next()).done) {
      count += 1
      if (count === 1) {
        setImmediate(() => {
          turn.ran = true
        })
      } else if (turn.ran && turned < 0) {
        turned = count
      }
    }
    expect(turned).toBeGreaterThan(0)
    expect(turned).toBeLessThan(count)
  })

  it('refuses a body that does not match its digest', async () => {
    const records: ArchiveRecord[] = [
      {
        entry: {
          type: 'file',
          path: 'f',
          mode: 0o644,
          mtimeNs: 1n,
          size: 1,
          sha256: '0'.repeat(64),
        },
        body: enc.encode('x'),
      },
    ]
    await expect(collect(encodeArchive(control, records))).rejects.toEqual(
      new SyncArchiveError('digest'),
    )
  })

  it('refuses body bytes on a non-file', async () => {
    const body = frame('{"type":"remove","path":"z"}')
    const records: ArchiveRecord[] = [{ entry: { type: 'remove', path: 'a' }, body }]
    await expect(collect(encodeArchive(control, records))).rejects.toEqual(
      new SyncArchiveError('size'),
    )
  })

  it('refuses body bytes past the file size', async () => {
    const data = enc.encode('x')
    const sha256 = createHash('sha256').update(data).digest('hex')
    const body = join([data, frame('{"type":"remove","path":"z"}')])
    const records: ArchiveRecord[] = [
      {
        entry: { type: 'file', path: 'f', mode: 0o644, mtimeNs: 1n, size: data.byteLength, sha256 },
        body: chunked(body, 1),
      },
    ]
    await expect(collect(encodeArchive(control, records))).rejects.toEqual(
      new SyncArchiveError('size'),
    )
  })

  it('refuses a short body before pulling the next record', async () => {
    function* records(): Generator<ArchiveRecord> {
      yield {
        entry: {
          type: 'file',
          path: 'f',
          mode: 0o644,
          mtimeNs: 1n,
          size: 10,
          sha256: '0'.repeat(64),
        },
        body: enc.encode('x'),
      }
      throw new Error('the encoder pulled a record after an incomplete body')
    }
    await expect(collect(encodeArchive(control, records()))).rejects.toEqual(
      new SyncArchiveError('size'),
    )
  })

  it('closes active producers when closed', async () => {
    const closed: string[] = []
    const data = enc.encode('xy')
    const sha256 = createHash('sha256').update(data).digest('hex')

    async function* body(): AsyncGenerator<Uint8Array> {
      try {
        yield* chunked(data, 1)
      } finally {
        closed.push('body')
      }
    }

    const chunks = body()

    function* records(): Generator<ArchiveRecord> {
      try {
        yield {
          entry: { type: 'file', path: 'f', mode: 0o644, mtimeNs: 1n, size: 2, sha256 },
          body: chunks,
        }
      } finally {
        closed.push('records')
      }
    }

    const source = records()
    const archive = encodeArchive(control, source)
    try {
      await archive.next()
      await archive.next()
      expect((await archive.next()).value).toEqual(enc.encode('x'))
      await archive.return(undefined)
      expect(closed).toEqual(['body', 'records'])
    } finally {
      await archive.return(undefined)
      await chunks.return(undefined)
      source.return(undefined)
    }
  })

  it.each([NaN, Infinity, -Infinity])('refuses a non-finite control field (%s)', async (epoch) => {
    await expect(collect(encodeArchive({ ...control, epoch }, []))).rejects.toEqual(
      new SyncArchiveError('field'),
    )
  })

  it.each([-1, 0o10000, 65536])('refuses directory mode %i as the field rule', async (mode) => {
    const records: ArchiveRecord[] = [
      { entry: { type: 'directory', path: 'd', mode, mtimeNs: 1n } },
    ]
    await expect(collect(encodeArchive(control, records))).rejects.toEqual(
      new SyncArchiveError('field'),
    )
  })

  it.each(['abc', 'G'.repeat(64)])('refuses file digest %s as the field rule', async (sha256) => {
    const records: ArchiveRecord[] = [
      { entry: { type: 'file', path: 'f', mode: 0o644, mtimeNs: 1n, size: 0, sha256 } },
    ]
    await expect(collect(encodeArchive(control, records))).rejects.toEqual(
      new SyncArchiveError('field'),
    )
  })
})

describe('decodeArchive', () => {
  const control: ArchiveControl = {
    type: 'control',
    purpose: 'hydrate',
    root: 'main',
    incarnation: '0123456789abcdef0123456789abcdef',
    epoch: null,
    attempt: null,
    base: null,
    target: 1,
  }

  function noise(length: number): Uint8Array {
    const out = new Uint8Array(length)
    let x = 0x9e3779b9
    for (let i = 0; i < length; i += 1) {
      x ^= x << 13
      x ^= x >>> 17
      x ^= x << 5
      out[i] = x & 0xff
    }
    return out
  }

  async function archiveOf(body: Uint8Array): Promise<Uint8Array> {
    const sha256 = createHash('sha256').update(body).digest('hex')
    const entry = {
      type: 'file',
      path: 'f',
      mode: 0o644,
      mtimeNs: 1n,
      size: body.byteLength,
      sha256,
    } as const
    return join(await collect(encodeArchive(control, [{ entry, body }])))
  }

  function bodyOf(events: readonly ArchiveEvent[]): Uint8Array {
    return join(events.flatMap((event) => (event.type === 'body' ? [event.data] : [])))
  }

  it('reports the transfer digest only once the whole archive decodes', async () => {
    const archive = await archiveOf(enc.encode('hello\n'))
    const digests: string[] = []
    await collect(decodeArchive(archive, (digest) => digests.push(digest)))
    expect(digests).toEqual([createHash('sha256').update(archive).digest('hex')])

    for (const damaged of [archive.subarray(0, -1), join([archive, new Uint8Array(1)])]) {
      const seen: string[] = []
      await expect(
        collect(decodeArchive(damaged, (digest) => seen.push(digest))),
      ).rejects.toBeInstanceOf(SyncArchiveError)
      expect(seen).toEqual([])
    }
  })

  it('copies each body out of chunks around the input window', async () => {
    const probe = await openStream('msync_decode', {})
    const window = probe.capacity
    probe.close()
    const body = noise(3 * window)
    const archive = await archiveOf(body)
    expect(Buffer.compare(bodyOf(await collect(decodeArchive(archive))), body)).toBe(0)
    for (const size of [window - 1, window, window + 1]) {
      const events = await collect(decodeArchive(chunked(archive, size)))
      expect(Buffer.compare(bodyOf(events), body), String(size)).toBe(0)
    }
  })

  it('keeps the bodies it yielded when the producer reuses its buffer', async () => {
    const body = noise(40 * 1024)
    const buffer = Buffer.from(await archiveOf(body))
    // eslint-disable-next-line @typescript-eslint/require-await -- The producer yields one ready buffer.
    async function* reused(): AsyncGenerator<Uint8Array> {
      yield buffer
      buffer.fill(0)
    }
    expect(Buffer.compare(bodyOf(await collect(decodeArchive(reused()))), body)).toBe(0)
  })
})
