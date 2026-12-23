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

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type * as ClientModule from '../client.ts'

import { S3Accessor } from '../../../accessor/s3.ts'
import type { S3Config } from '../../../vfs/s3/config.ts'
import { PipeClosed } from '../../../io/errors.ts'
import { materialize } from '../../../io/types.ts'
import { onLog } from '../../../test-utils.ts'
import { PathSpec } from '../../../types.ts'
import { FIRST_WINDOW } from '../../../utils/ranges.ts'
import { read } from './read.ts'
import { readRange, readStream } from './stream.ts'

// The SDK client a test stands in, or null for the real one.
const fake = vi.hoisted(() => ({
  send: null as
    | null
    | ((
        cmd: { input: Record<string, unknown> },
        options?: { abortSignal?: AbortSignal },
      ) => Promise<unknown>),
  destroyed: 0,
}))

vi.mock('../client.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof ClientModule>()
  class Command {
    constructor(readonly input: Record<string, unknown>) {}
  }
  return {
    ...actual,
    loadS3Module: (config?: S3Config) =>
      fake.send === null
        ? actual.loadS3Module(config)
        : Promise.resolve({ GetObjectCommand: Command }),
    createS3Client: (config: S3Config) =>
      fake.send === null ? actual.createS3Client(config) : Promise.resolve({ send: fake.send }),
    openReadConnections: () =>
      Promise.resolve({
        handle: () => Promise.reject(new Error('no store')),
        destroy: () => (fake.destroyed += 1),
      }),
  }
})

const DEC = new TextDecoder()
const BODY = '0123456789'
const PATH = PathSpec.fromStrPath('/obj')

let restore: (() => void) | null = null

interface Served {
  requests: RequestInit[]
  cancelled: boolean
  chunks: number
}

/** What `stream()` buffers to before it yields, so a body has to exceed it
 *  for any early stop to be observable at all. */
const CHUNK = 8192

/** A presigned-fetch S3 serving `bytes`, counting what the consumer pulled. */
function serve(bytes: Uint8Array, chunkSize = CHUNK): Served {
  const served: Served = { requests: [], cancelled: false, chunks: 0 }
  const original = globalThis.fetch
  const fake = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    let at = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.byteLength) {
          controller.close()
          return
        }
        served.chunks += 1
        controller.enqueue(bytes.subarray(at, at + chunkSize))
        at += chunkSize
      },
      cancel() {
        served.cancelled = true
      },
    })
    served.requests.push(init ?? {})
    return Promise.resolve(new Response(body, { status: 200, headers: { etag: '"tag"' } }))
  })
  globalThis.fetch = fake as unknown as typeof globalThis.fetch
  restore = () => {
    globalThis.fetch = original
  }
  return served
}

function text(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function browserAccessor(): S3Accessor {
  const config: S3Config = {
    bucket: 'b',
    presignedUrlProvider: (path: string) => Promise.resolve(`https://example.test${path}`),
  }
  return new S3Accessor(config)
}

afterEach(() => {
  restore?.()
  restore = null
  fake.send = null
  fake.destroyed = 0
  vi.restoreAllMocks()
})

const MIB = 1024 * 1024
const SPEC = new PathSpec({ vfsPath: 'k.txt', virtual: '/s3/k.txt', directory: '/s3/' })

/**
 * One object, answered as S3 answers a GET: a Range gets its window and the
 * object's size, an If-Match that misses 412, a range past the end of an
 * empty object 416. `wholeFrom` is the request from which it ignores Range and
 * sends the whole object, `caps` the most bytes one ranged answer holds,
 * `knowsTotal` whether an answer names the object's size or `*`, and
 * `emptyPastEnd` whether a range past the end gets an empty answer rather than
 * 416, as HTTP lets a server do all four, and `emptyFrom` the request from
 * which an answer still names its range but brings none of it, as a cut
 * transfer does. Mirrors Python's RangedStore.
 */
class RangedStore {
  readonly asked: Record<string, unknown>[] = []
  closed = 0
  namesTotal = true
  wholeFrom: number | null = null
  caps: number | null = null
  knowsTotal = true
  emptyPastEnd = false
  emptyFrom: number | null = null
  wholeHeaders: Record<string, unknown>
  firstRangeHeaders: Record<string, unknown> = {}
  totalFrom: number | null = null
  constructor(
    readonly data: Uint8Array,
    public etag = '"e1"',
  ) {
    this.wholeHeaders = { ContentLength: data.byteLength }
  }

  send(cmd: { input: Record<string, unknown> }): Promise<unknown> {
    const input = cmd.input
    this.asked.push(input)
    if (input.IfMatch !== undefined && input.IfMatch !== this.etag) {
      return Promise.reject(
        Object.assign(new Error('PreconditionFailed'), {
          name: 'PreconditionFailed',
          $metadata: { httpStatusCode: 412 },
        }),
      )
    }
    const spelled = input.Range as string | undefined
    if (spelled === undefined || (this.wholeFrom !== null && this.asked.length > this.wholeFrom)) {
      return Promise.resolve({
        Body: this.body(this.data),
        ETag: this.etag,
        $metadata: { httpStatusCode: 200 },
        ...this.wholeHeaders,
      })
    }
    const [first, wanted] = spelled.replace('bytes=', '').split('-').map(Number) as [number, number]
    if (first >= this.data.byteLength) {
      if (this.emptyPastEnd && this.data.byteLength > 0) {
        return Promise.resolve({ Body: this.body(new Uint8Array(0)), ETag: this.etag })
      }
      return Promise.reject(
        Object.assign(new Error('InvalidRange'), {
          name: 'InvalidRange',
          $metadata: { httpStatusCode: 416 },
        }),
      )
    }
    const last = Math.min(
      wanted,
      this.data.byteLength - 1,
      this.caps === null ? Infinity : first + this.caps - 1,
    )
    const cut = this.emptyFrom !== null && this.asked.length > this.emptyFrom
    return Promise.resolve({
      Body: this.body(cut ? new Uint8Array(0) : this.data.subarray(first, last + 1)),
      ETag: this.etag,
      $metadata: { httpStatusCode: 206 },
      ...(this.namesTotal
        ? {
            ContentRange: `bytes ${String(first)}-${String(last)}/${this.totalNamed() ? String(this.data.byteLength) : '*'}`,
          }
        : {}),
      ...(this.asked.length === 1 ? this.firstRangeHeaders : {}),
    })
  }

  private totalNamed(): boolean {
    return this.knowsTotal || (this.totalFrom !== null && this.asked.length > this.totalFrom)
  }

  private body(bytes: Uint8Array): AsyncIterable<Uint8Array> {
    const close = (): void => {
      this.closed += 1
    }
    return {
      [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        let at = 0
        return {
          next(): Promise<IteratorResult<Uint8Array>> {
            if (at >= bytes.byteLength) return Promise.resolve({ done: true, value: undefined })
            const piece = bytes.subarray(at, at + 65536)
            at += 65536
            return Promise.resolve({ done: false, value: piece })
          },
          return(): Promise<IteratorResult<Uint8Array>> {
            close()
            return Promise.resolve({ done: true, value: undefined })
          },
        }
      },
    }
  }
}

function sdkAccessor(store: RangedStore): S3Accessor {
  fake.send = (cmd) => store.send(cmd)
  return new S3Accessor({
    bucket: 'b',
    region: 'us-east-1',
    accessKeyId: 'k',
    secretAccessKey: 's',
  })
}

function windows(store: RangedStore): string[] {
  return store.asked.flatMap((asked) => (typeof asked.Range === 'string' ? [asked.Range] : []))
}

async function drain(source: AsyncIterable<Uint8Array>): Promise<number> {
  let total = 0
  for await (const chunk of source) total += chunk.byteLength
  return total
}

// Mirrors Python's tests/core/s3/fs/test_stream.py.
describe('core/s3 readStream asks for an object a window at a time', () => {
  it.each([0, FIRST_WINDOW, MIB])(
    'streams %i bytes in one GET for a reader that needs EOF',
    async (size) => {
      const store = new RangedStore(new Uint8Array(size).fill(7))
      expect(await drain(readStream(sdkAccessor(store), SPEC, undefined, true))).toBe(size)
      expect(store.asked).toHaveLength(1)
      expect(windows(store)).toEqual([])
    },
  )

  it('lets a reader that needs EOF stop early', async () => {
    const store = new RangedStore(new Uint8Array(MIB).fill(7))
    const source = readStream(sdkAccessor(store), SPEC, undefined, true)[Symbol.asyncIterator]()
    expect((await source.next()).value).toHaveLength(CHUNK)
    await source.return?.(undefined)
    expect(store.closed).toBe(1)
    expect(store.asked).toHaveLength(1)
  })

  it('fails on a truncated whole GET', async () => {
    const store = new RangedStore(text('partial'))
    store.wholeHeaders = { ContentLength: store.data.byteLength + 1 }
    await expect(
      drain(readStream(sdkAccessor(store), SPEC, undefined, true)),
    ).rejects.toMatchObject({
      code: 'EIO',
    })
    expect(store.asked).toHaveLength(1)
  })

  it.each([
    { $metadata: { httpStatusCode: 206 } },
    { ContentRange: 'bytes 0-2/9', ContentLength: 3 },
    { ContentRange: 'bytes 0-2/*' },
    { $metadata: { httpStatusCode: 206 }, ContentRange: 'bytes 0-2/9', ContentLength: 3 },
  ])('rejects a partial answer %j before yielding a prefix', async (headers) => {
    const store = new RangedStore(text('abc'))
    store.wholeHeaders = headers
    const source = readStream(sdkAccessor(store), SPEC, undefined, true)[Symbol.asyncIterator]()
    await expect(source.next()).rejects.toMatchObject({ code: 'EIO' })
    expect(store.closed).toBe(1)
    expect(store.asked).toHaveLength(1)
  })

  it('drains a whole GET without a length to EOF', async () => {
    const store = new RangedStore(new Uint8Array(FIRST_WINDOW).fill(7))
    store.wholeHeaders = {}
    expect(await drain(readStream(sdkAccessor(store), SPEC, undefined, true))).toBe(FIRST_WINDOW)
    expect(store.asked).toHaveLength(1)
  })

  it('asks windows that grow on a whole read', async () => {
    const store = new RangedStore(new Uint8Array(9 * MIB).fill(7))
    const check = vi.fn()
    expect(await drain(readStream(sdkAccessor(store), SPEC, undefined, false, check))).toBe(9 * MIB)
    expect(windows(store)).toEqual([
      'bytes=0-65535',
      'bytes=65536-131071',
      'bytes=131072-393215',
      'bytes=393216-1441791',
      'bytes=1441792-5636095',
      `bytes=5636096-${String(9 * MIB - 1)}`,
    ])
    expect(check.mock.calls).toEqual([65536, 131072, 393216].map((end) => [9 * MIB - end]))
  })

  it.each([200 * 1024, 2 * FIRST_WINDOW])(
    'reads on to the end of %i bytes an answer names no total for',
    async (size) => {
      const data = new Uint8Array(size).map((_, i) => i % 256)
      const store = new RangedStore(data)
      store.namesTotal = false
      expect(await materialize(readStream(sdkAccessor(store), SPEC))).toEqual(data)
      expect(windows(store)).toEqual(['bytes=0-65535', 'bytes=65536-131071', 'bytes=131072-393215'])
    },
  )

  it('takes an answer that ignores the range as the whole read', async () => {
    const data = new Uint8Array(3 * FIRST_WINDOW).fill(122)
    const store = new RangedStore(data)
    store.wholeFrom = 0
    expect(await materialize(readStream(sdkAccessor(store), SPEC))).toEqual(data)
    expect(store.asked).toHaveLength(1)
  })

  it('reads on from its offset when a later window is answered whole', async () => {
    const data = new Uint8Array(3 * FIRST_WINDOW).map((_, i) => i % 256)
    const store = new RangedStore(data)
    store.wholeFrom = 1
    expect(await materialize(readStream(sdkAccessor(store), SPEC))).toEqual(data)
    expect(store.asked).toHaveLength(2)
  })

  it('asks for the rest of a known size when a window comes back short', async () => {
    const data = new Uint8Array(60_000).map((_, i) => i % 250)
    const store = new RangedStore(data)
    store.caps = 30_000
    expect(await materialize(readStream(sdkAccessor(store), SPEC))).toEqual(data)
    expect(windows(store)).toEqual(['bytes=0-65535', 'bytes=30000-59999'])
  })

  // Twin of test_a_short_window_of_no_known_size_reads_on_to_the_end: a server
  // may send less than a range asks and name no total (`bytes 0-29999/*`), so a
  // short answer proves no end, and the read goes on from where its bytes stop
  // until a range lies past the end.
  it('reads on to the end past a short window of no known size', async () => {
    const data = new Uint8Array(60_000).map((_, i) => i % 250)
    const store = new RangedStore(data)
    store.caps = 30_000
    store.knowsTotal = false
    expect(await materialize(readStream(sdkAccessor(store), SPEC))).toEqual(data)
    expect(windows(store)).toEqual(['bytes=0-65535', 'bytes=30000-95535', 'bytes=60000-322143'])
  })

  // Twin of test_a_window_of_no_known_size_that_brings_nothing_ends: a server
  // that answers a range past the end with nothing rather than 416 ends a read
  // of no known size there.
  it('ends the read where a window of no known size brings nothing', async () => {
    const data = new Uint8Array(30_000).map((_, i) => i % 250)
    const store = new RangedStore(data)
    store.knowsTotal = false
    store.emptyPastEnd = true
    expect(await materialize(readStream(sdkAccessor(store), SPEC))).toEqual(data)
    expect(windows(store)).toEqual(['bytes=0-65535', 'bytes=30000-95535'])
  })

  // Twin of test_a_size_a_later_answer_names_reads_on_to_it: a later answer may
  // name the size an earlier one left as `*`, and the read takes it from there.
  it('reads on to a size a later answer names', async () => {
    const data = new Uint8Array(90_000).map((_, i) => i % 250)
    const store = new RangedStore(data)
    store.caps = 30_000
    store.knowsTotal = false
    store.totalFrom = 1
    expect(await materialize(readStream(sdkAccessor(store), SPEC))).toEqual(data)
    expect(windows(store)).toEqual(['bytes=0-65535', 'bytes=30000-95535', 'bytes=60000-89999'])
  })

  // Twin of test_an_answer_that_brings_none_of_its_range_fails: an answer that
  // names a range but brings none of it was cut off, so the read fails rather
  // than ending there, as an append would write the object back as the part
  // read so far.
  it('fails the read where an answer brings none of its range', async () => {
    const store = new RangedStore(new Uint8Array(60_000).map((_, i) => i % 250))
    store.caps = 30_000
    store.knowsTotal = false
    store.emptyFrom = 1
    await expect(materialize(readStream(sdkAccessor(store), SPEC))).rejects.toMatchObject({
      code: 'EIO',
    })
  })

  it('asks one window for a reader that stops early', async () => {
    const store = new RangedStore(new Uint8Array(4 * MIB).fill(1))
    const source = readStream(sdkAccessor(store), SPEC)[Symbol.asyncIterator]()
    expect((await source.next()).done).toBe(false)
    await source.return?.(undefined)
    expect(windows(store)).toEqual([`bytes=0-${String(FIRST_WINDOW - 1)}`])
    expect(store.closed).toBe(1)
  })

  it('uses a verified remaining length to stop before the next GET', async () => {
    const store = new RangedStore(new Uint8Array(2 * FIRST_WINDOW).fill(3))
    store.emptyFrom = 1
    const closed = new PipeClosed()
    let bytes = 0
    const source = readStream(sdkAccessor(store), SPEC, undefined, false, (remaining) => {
      expect(remaining).toBe(FIRST_WINDOW)
      expect(bytes).toBe(FIRST_WINDOW)
      expect(store.asked).toHaveLength(1)
      throw closed
    })
    await expect(
      (async () => {
        for await (const chunk of source) bytes += chunk.byteLength
      })(),
    ).rejects.toBe(closed)
    expect(store.asked).toHaveLength(1)
  })

  it.each([
    { ContentRange: `bytes 0-${String(FIRST_WINDOW - 1)}/*` },
    { ContentRange: `bytes 1-${String(FIRST_WINDOW)}/${String(2 * FIRST_WINDOW)}` },
    { ContentRange: `bytes 0-${String(FIRST_WINDOW - 1)}/${String(2 ** 53)}` },
    { ContentLength: FIRST_WINDOW - 1 },
    { $metadata: undefined },
    { ETag: '' },
  ])('keeps the next GET after an unverified window %j', async (headers) => {
    const store = new RangedStore(new Uint8Array(2 * FIRST_WINDOW).fill(3))
    store.firstRangeHeaders = headers
    store.emptyFrom = 1
    const check = vi.fn()
    await expect(
      drain(readStream(sdkAccessor(store), SPEC, undefined, false, check)),
    ).rejects.toMatchObject({ code: 'EIO' })
    expect(check).not.toHaveBeenCalled()
    expect(store.asked).toHaveLength(2)
  })

  it("names the first window's ETag in the later ones", async () => {
    const store = new RangedStore(new Uint8Array(FIRST_WINDOW + 10).fill(2))
    expect(await drain(readStream(sdkAccessor(store), SPEC))).toBe(FIRST_WINDOW + 10)
    expect(store.asked[0]?.IfMatch).toBeUndefined()
    expect(store.asked[1]?.IfMatch).toBe('"e1"')
  })

  it('fails the read of an object replaced mid-read', async () => {
    const store = new RangedStore(new Uint8Array(FIRST_WINDOW * 2).fill(3))
    const check = vi.fn()
    const source = readStream(sdkAccessor(store), SPEC, undefined, false, check)[
      Symbol.asyncIterator
    ]()
    expect((await source.next()).done).toBe(false)
    store.etag = '"e2"'
    await expect(
      (async () => {
        for (let next = await source.next(); next.done !== true; next = await source.next()) {
          // the rest of the object
        }
      })(),
    ).rejects.toMatchObject({ code: 'EIO', name: 'StaleReadError' })
    expect(check).toHaveBeenCalledExactlyOnceWith(FIRST_WINDOW)
    expect(store.asked).toHaveLength(2)
  })

  it('reads an empty object empty', async () => {
    const store = new RangedStore(new Uint8Array())
    expect(await drain(readStream(sdkAccessor(store), SPEC))).toBe(0)
    expect(store.asked.at(-1)?.Range).toBeUndefined()
  })

  async function readThenClose(store: RangedStore, atLeast: number): Promise<void> {
    const source = readStream(sdkAccessor(store), SPEC)[Symbol.asyncIterator]()
    let read = 0
    while (read < atLeast) {
      const next = await source.next()
      if (next.done === true) break
      read += next.value.byteLength
    }
    for (let i = 0; i < 3; i += 1) await Promise.resolve()
    await source.return?.(undefined)
  }

  it("leaves the next window unasked for a reader in a window's first half", async () => {
    const store = new RangedStore(new Uint8Array(8 * MIB).fill(4))
    await readThenClose(store, 400_000)
    expect(windows(store).at(-1)).toBe('bytes=393216-1441791')
  })

  it('lets a window asked ahead go on close', async () => {
    const store = new RangedStore(new Uint8Array(8 * MIB).fill(4))
    await readThenClose(store, 1_000_000)
    expect(windows(store).at(-1)).toBe('bytes=1441792-5636095')
    // The window read when the reader left and the one asked ahead.
    expect(store.closed).toBe(2)
  })

  // A window asked ahead whose answer has not come is aborted when the
  // reader leaves, so closing waits for no bytes it no longer needs.
  it('aborts a window asked ahead that has not answered', async () => {
    const store = new RangedStore(new Uint8Array(8 * MIB).fill(4))
    const source = readStream(sdkAccessor(store), SPEC)[Symbol.asyncIterator]()
    let stalled: AbortSignal | undefined
    fake.send = (cmd, options) => {
      if (cmd.input.Range !== 'bytes=1441792-5636095') return store.send(cmd)
      stalled = options?.abortSignal
      return new Promise((_resolve, reject) => {
        stalled?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
    }
    let read = 0
    while (read < 1_000_000) {
      const next = await source.next()
      if (next.done === true) break
      read += next.value.byteLength
    }
    await source.return?.(undefined)
    expect(stalled?.aborted).toBe(true)
  })

  it("keeps the store's error when its read body refuses to be cancelled", async () => {
    const body = new ReadableStream()
    body.getReader()
    fake.send = () =>
      Promise.reject(Object.assign(new Error('gone'), { name: 'NoSuchKey', $response: { body } }))
    const debug = vi.fn()
    onTestFinished(onLog('mirage.core.s3.read_client', 'debug', debug))
    const accessor = new S3Accessor({ bucket: 'b' })
    await expect(read(accessor, SPEC)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readStream(accessor, SPEC)[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(debug).toHaveBeenCalledTimes(2)
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('locked'))
  })

  it('lets its connections go when a window asked ahead cannot be cancelled', async () => {
    const store = new RangedStore(new Uint8Array(8 * MIB).fill(4))
    const accessor = sdkAccessor(store)
    fake.send = (cmd) =>
      cmd.input.Range === 'bytes=1441792-5636095'
        ? Promise.resolve({ Body: { cancel: () => Promise.reject(new Error('errored body')) } })
        : store.send(cmd)
    const source = readStream(accessor, SPEC)[Symbol.asyncIterator]()
    let read = 0
    while (read < 1_000_000) {
      const next = await source.next()
      if (next.done === true) break
      read += next.value.byteLength
    }
    await expect(source.return?.(undefined)).rejects.toThrow('errored body')
    expect(fake.destroyed).toBe(0)
    await accessor.close()
    expect(fake.destroyed).toBe(1)
  })
})

// Twin of tests/core/s3/fs/test_read.py's
// test_a_window_held_to_a_version_fails_once_the_object_is_replaced: a window
// read with the version its reader sized the file by goes out with If-Match,
// so the object replaced since fails the read (EIO), as one replaced in the
// middle of a stream does, and no window of another version reaches the
// reader.
describe('core/s3 readRange holds a window to a version', () => {
  it('fails the window once the object is replaced', async () => {
    const store = new RangedStore(text('first version\n'))
    const accessor = sdkAccessor(store)
    expect(DEC.decode(await readRange(accessor, PATH, 6, 7, 'e1'))).toBe('version')
    expect(store.asked[0]?.IfMatch).toBe('"e1"')
    store.etag = '"e2"'
    await expect(readRange(accessor, PATH, 6, 7, 'e1')).rejects.toMatchObject({
      code: 'EIO',
      name: 'StaleReadError',
    })
  })
})

describe('core/s3 readRange on the presigned browser path', () => {
  it('returns the window, never the whole object', async () => {
    // The bug this pins: the presigned shim carries no Range, so a reader that
    // asked the SDK for one got the entire object back and handed it up as if
    // it were the requested bytes.
    const served = serve(text(BODY))
    const got = await readRange(browserAccessor(), PATH, 2, 3)
    expect(DEC.decode(got)).toBe('234')
    // And it stays a plain GET: a Range header here would trip the CORS
    // preflight presigned deployments generally do not allow.
    expect(served.requests.every((r) => r.headers === undefined)).toBe(true)
  })

  it('stops the transfer once the window is filled', async () => {
    // Streaming only beats fetching the whole object if the download actually
    // stops: releasing the reader's lock without cancelling would let the rest
    // of the bytes arrive anyway. `stream()` buffers to CHUNK before it yields,
    // so the object has to span several of them for the stop to be visible.
    const served = serve(new Uint8Array(CHUNK * 4))
    await readRange(browserAccessor(), PATH, 0, 10)
    expect(served.cancelled).toBe(true)
    expect(served.chunks).toBeLessThan(4)
  })

  it('runs to the end when no size is given', async () => {
    serve(text(BODY))
    const got = await readRange(browserAccessor(), PATH, 7, null)
    expect(DEC.decode(got)).toBe('789')
  })

  // The presigned GET carries no If-Match, so the ETag its answer names is
  // held to the version instead: a window of another version fails (EIO)
  // before any of its bytes go out, and the GET stays header-free.
  it('fails a window held to another version than the answer names', async () => {
    const served = serve(text(BODY))
    expect(DEC.decode(await readRange(browserAccessor(), PATH, 2, 3, 'tag'))).toBe('234')
    await expect(readRange(browserAccessor(), PATH, 2, 3, 'other')).rejects.toMatchObject({
      code: 'EIO',
      name: 'StaleReadError',
    })
    expect(served.requests.every((r) => r.headers === undefined)).toBe(true)
  })

  // A refused answer's transfer stops with it, as an early-stopping reader's
  // does: the rest of the object never arrives.
  it('cancels the transfer of a window it refuses', async () => {
    const served = serve(new Uint8Array(CHUNK * 4))
    await expect(readRange(browserAccessor(), PATH, 0, 10, 'other')).rejects.toMatchObject({
      code: 'EIO',
    })
    expect(served.cancelled).toBe(true)
    expect(served.chunks).toBeLessThan(4)
  })

  // The answer's headers already name another version, so the read is refused
  // there, its body cancelled unread: a body that never sends a byte does not
  // hold the refusal back.
  it('refuses a window on its headers without waiting for its body', async () => {
    let cancelled = false
    const original = globalThis.fetch
    const stalled = (): Promise<Response> =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull: () => new Promise<void>(() => undefined),
            cancel: () => {
              cancelled = true
            },
          }),
          { status: 200, headers: { etag: '"tag"' } },
        ),
      )
    globalThis.fetch = vi.fn(stalled) as unknown as typeof globalThis.fetch
    restore = () => {
      globalThis.fetch = original
    }
    await expect(readRange(browserAccessor(), PATH, 0, 10, 'other')).rejects.toMatchObject({
      code: 'EIO',
    })
    expect(cancelled).toBe(true)
  })

  it('is empty for a window that starts past the end', async () => {
    serve(text(BODY))
    expect(await readRange(browserAccessor(), PATH, 99, 4)).toEqual(new Uint8Array(0))
  })

  it('stops at the end when the window runs past it', async () => {
    serve(text(BODY))
    const got = await readRange(browserAccessor(), PATH, 8, 99)
    expect(DEC.decode(got)).toBe('89')
  })

  it('assembles a window that spans several chunks', async () => {
    const whole = new Uint8Array(CHUNK * 3)
    for (let i = 0; i < whole.byteLength; i += 1) whole[i] = i % 251
    serve(whole)
    const got = await readRange(browserAccessor(), PATH, CHUNK - 5, CHUNK + 10)
    expect(got).toEqual(whole.subarray(CHUNK - 5, CHUNK * 2 + 5))
  })
})
