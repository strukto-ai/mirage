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

import { describe, expect, it, vi } from 'vitest'
import { CHUNK_SIZE } from '../io/cooperative.ts'
import { encodeBase64 } from '../utils/base64.ts'
import { concat } from '../utils/bytes.ts'
import { StreamRefusal } from './errors.ts'
import { GlobMatcher } from './glob.ts'
import { PosixRegex } from './regex.ts'
import {
  compiledModule,
  mergeOutput,
  openOnDemand,
  OpenStream,
  openStream,
  reduceStream,
  serveRequests,
  StreamModule as Streams,
} from './stream.ts'
import type * as StreamModule from './stream.ts'

const DECODE = { mode: 'decode', ignore_garbage: false }

it('batches small reads and preserves full chunks for a reduction', async () => {
  const first = new Uint8Array(CHUNK_SIZE).fill(120)
  const middle = new TextEncoder().encode('abc')
  const last = new Uint8Array(CHUNK_SIZE + 2).fill(121)
  async function* fragments(): AsyncGenerator<Uint8Array> {
    for (let offset = 0; offset < first.length; offset += 16)
      yield first.subarray(offset, offset + 16)
    yield Promise.resolve(new Uint8Array())
    yield middle
    yield last
  }
  const config = { algorithm: 'sha256', encoding: 'hex' }
  const expected = await reduceStream('digest', config, concat([first, middle, last]))
  const feed = vi.spyOn(OpenStream.prototype, 'feed')
  try {
    expect(await reduceStream('digest', config, fragments())).toEqual(expected)
    expect(feed.mock.calls.map(([chunk]) => chunk.byteLength)).toEqual([
      CHUNK_SIZE,
      3,
      CHUNK_SIZE,
      2,
    ])
  } finally {
    feed.mockRestore()
  }
})

// The instance a stream runs on.
function instance(stream: unknown): unknown {
  return (stream as { exports: unknown }).exports
}

function memory(stream: unknown): WebAssembly.Memory {
  return (instance(stream) as { memory: WebAssembly.Memory }).memory
}

describe('stream lifetime', () => {
  it('detaches a retained closed wrapper and keeps a concurrent stream usable', async () => {
    const module = new Streams(compiledModule())
    const closed = await module.open('base64', DECODE)
    const live = await module.open('base64', DECODE)
    const grown = instance(closed)
    memory(closed).grow(513)
    closed.close()
    closed.close()
    expect(closed.live).toBe(false)
    expect(() => closed.finish()).toThrow('stream is closed')
    const same = await module.open('base64', DECODE)
    expect(instance(same)).toBe(grown)
    same.close()
    expect(new TextDecoder().decode(live.feed(new TextEncoder().encode('aGk=')))).toBe('hi')
    expect(live.finish().length).toBe(0)
    live.close()
    const fresh = await module.open('base64', DECODE)
    expect(instance(fresh)).not.toBe(grown)
    fresh.close()
  })

  it('respects each module recycling threshold after asynchronous readiness', async () => {
    for (const recycle of [1, 128 * 1024 * 1024]) {
      const module = new Streams(compiledModule(), recycle)
      const stream = module.openSync('base64', DECODE, false)
      const original = instance(stream)
      memory(stream).grow(513)
      stream.close()
      await module.ready()
      const next = module.openSync('base64', DECODE, false)
      expect(instance(next) === original).toBe(recycle > 64 * 1024 * 1024)
      next.close()
    }
  })

  it('allocates one instance on demand on a synchronous host', async () => {
    const module = new Streams(compiledModule())
    const make = vi.spyOn(WebAssembly, 'instantiate')
    try {
      await Promise.all([module.ready(), module.ready()])
      const stream = await module.open('base64', DECODE)
      expect(make).toHaveBeenCalledTimes(1)
      memory(stream).grow(513)
      stream.close()
      expect(make).toHaveBeenCalledTimes(1)
      const fresh = await module.open('base64', DECODE)
      expect(make).toHaveBeenCalledTimes(2)
      fresh.close()
    } finally {
      make.mockRestore()
    }
  })

  it('detaches a trapped wrapper and replaces the poisoned instance', async () => {
    const module = new Streams(compiledModule())
    const stream = await module.open('base64', DECODE)
    const sibling = await module.open('base64', DECODE)
    const poisoned = instance(stream) as {
      mirage_rs_args(len: number): number
    }
    expect(() => poisoned.mirage_rs_args(0xffffffff)).toThrow(WebAssembly.RuntimeError)
    expect(() => {
      sibling.close()
    }).toThrow(WebAssembly.RuntimeError)
    expect(sibling.live).toBe(false)
    const fresh = await module.open('base64', DECODE)
    expect(() => stream.feed(new Uint8Array())).toThrow(WebAssembly.RuntimeError)
    expect(stream.live).toBe(false)
    stream.close()
    expect(instance(fresh)).not.toBe(poisoned)
    expect(new TextDecoder().decode(fresh.feed(new TextEncoder().encode('aGk=')))).toBe('hi')
    fresh.close()
  })
})

describe('openStream', () => {
  it('refuses a bad config with no output', async () => {
    const refused: unknown = await openStream('base64', { mode: 'nope' }).catch(
      (err: unknown) => err,
    )
    expect(refused).toBeInstanceOf(StreamRefusal)
    expect((refused as StreamRefusal).message).toMatch(/^bad stream config/)
    expect((refused as StreamRefusal).output.byteLength).toBe(0)
  })

  it('keeps the earlier pieces when a chunk past the input window refuses', async () => {
    const data = Uint8Array.from({ length: 256 * 1024 }, (_, i) => i % 256)
    const input = new TextEncoder().encode(`${encodeBase64(data)}*`)
    const stream = await openStream('base64', DECODE)
    let refused: unknown
    try {
      stream.feed(input)
    } catch (err) {
      refused = err
    } finally {
      stream.close()
      stream.close()
    }
    expect(refused).toBeInstanceOf(StreamRefusal)
    // toEqual walks a typed array one element at a time, past the 5 s timeout
    // for these bytes on a loaded runner.
    expect(Buffer.compare((refused as StreamRefusal).output, data)).toBe(0)
  })

  it('feeds a chunk of exactly the input window in one call and refuses a larger one untouched', async () => {
    const stream = await openStream('base64', DECODE)
    try {
      const data = Uint8Array.from({ length: (stream.capacity / 4) * 3 }, (_, i) => (i * 7) % 251)
      const text = new TextEncoder().encode(encodeBase64(data))
      expect(text.byteLength).toBe(stream.capacity)
      expect(() => stream.feedWindow(new Uint8Array(stream.capacity + 1))).toThrow(RangeError)
      const out = Buffer.concat([stream.feedWindow(text), stream.finish()])
      expect(Buffer.compare(out, data)).toBe(0)
    } finally {
      stream.close()
    }
  })

  it('moves matchers off an instance a large search grew', async () => {
    const small = new PosixRegex('b')
    const glob = new GlobMatcher('a*b')
    const large = new PosixRegex('x$')
    const size = 34 * 1024 * 1024
    expect(await large.search('a'.repeat(size) + 'x')).toEqual([[size, size + 1]])
    const before = await openStream('base64', DECODE)
    const grown = instance(before)
    // Only the matchers are left on the grown instance, so it retires.
    before.close()
    const after = await openStream('base64', DECODE)
    expect(instance(after)).not.toBe(grown)
    after.close()
    expect(await small.search('abc')).toEqual([[1, 2]])
    expect(glob.matches('axb')).toBe(true)
    expect(await large.search('ax')).toEqual([[1, 2]])
  })

  it('keeps an instance a paused search is on', async () => {
    const size = 34 * 1024 * 1024
    // `a*` keeps the automaton from skipping to the `x`, so the search pauses.
    const regex = new PosixRegex('a*x$')
    const abort = new AbortController()
    const search = regex.search('a'.repeat(size) + 'x', 0, abort.signal)
    const before = await openStream('base64', DECODE)
    const grown = instance(before)
    before.close()
    const after = await openStream('base64', DECODE)
    expect(instance(after)).toBe(grown)
    after.close()
    abort.abort()
    await expect(search).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('reads one input after another', async () => {
    const stream = await openStream('grep', { patterns: ['*a'], syntax: 'extended', count: true })
    const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)
    try {
      expect(text(stream.takeStderr())).toBe('grep: warning: * at start of expression\n')
      for (const [data, count, status] of [
        ['a\nb\n', '1\n', 0],
        ['b\n', '0\n', 1],
      ] as const) {
        stream.begin({ label: 'in' })
        expect(stream.feed(new TextEncoder().encode(data)).byteLength).toBe(0)
        expect(stream.done()).toBe(false)
        expect(text(stream.finish())).toBe(count)
        expect(stream.status()).toBe(status)
      }
    } finally {
      stream.close()
    }
  })

  it('refuses a test from a stream that answers none', async () => {
    const stream = await openStream('base64', DECODE)
    try {
      expect(() => stream.test(new Uint8Array())).toThrow('answers no test')
    } finally {
      stream.close()
    }
  })

  it('refuses another input for a stream of one', async () => {
    const stream = await openStream('base64', DECODE)
    try {
      expect(() => {
        stream.begin({})
      }).toThrow(StreamRefusal)
    } finally {
      stream.close()
    }
  })
})

describe('openOnDemand', () => {
  it('opens no stream for a wait that aborted, and one for a wait that did not', async () => {
    const module = new Streams(compiledModule())
    let arrive = (): void => undefined
    const instance = new Promise<void>((resolve) => {
      arrive = resolve
    })
    vi.spyOn(module, 'ready').mockReturnValue(instance)
    const open = vi.spyOn(module, 'openSync')
    const controller = new AbortController()
    const stopped = openOnDemand(module, 'base64', DECODE, controller.signal)
    const kept = openOnDemand(module, 'base64', DECODE)
    controller.abort('stop')
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError', cause: 'stop' })
    expect(open).not.toHaveBeenCalled()
    arrive()
    const stream = await kept
    expect(open).toHaveBeenCalledTimes(1)
    stream.close()
  })

  it('opens no stream when the abort lands as the instance does', async () => {
    const module = new Streams(compiledModule())
    const controller = new AbortController()
    const instance = Promise.resolve()
    vi.spyOn(module, 'ready').mockReturnValue(instance)
    const open = vi.spyOn(module, 'openSync')
    const stopped = openOnDemand(module, 'base64', DECODE, controller.signal)
    void instance.then(() => {
      controller.abort('stop')
    })
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError', cause: 'stop' })
    expect(open).not.toHaveBeenCalled()
  })
})

describe('adoptModule', () => {
  const bundle = async (): Promise<typeof StreamModule> => {
    vi.resetModules()
    vi.doMock('#mirage-rs-wasm', () => ({
      default: () => {
        throw new Error('a worker runs on the module its page hands it')
      },
      AHEAD: false,
    }))
    try {
      return await import('./stream.ts')
    } finally {
      vi.doUnmock('#mirage-rs-wasm')
      vi.resetModules()
    }
  }
  const decoded = (stream: { feed(c: Uint8Array): Uint8Array; finish(): Uint8Array }): string =>
    new TextDecoder().decode(
      new Uint8Array([...stream.feed(new TextEncoder().encode('aGk=')), ...stream.finish()]),
    )

  it('runs a bundle without the bytes on the module the page compiled', async () => {
    const page = compiledModule()
    const worker = await bundle()
    worker.adoptModule(page)
    expect(worker.compiledModule()).toBe(page)
    const sync = worker.openStreamSync('base64', DECODE)
    const async = await worker.openStream('base64', DECODE)
    try {
      expect(decoded(sync)).toBe('hi')
      expect(decoded(async)).toBe('hi')
    } finally {
      sync.close()
      async.close()
    }
  })

  it('a bundle without the bytes has no module of its own', async () => {
    const worker = await bundle()
    await expect(worker.openStream('base64', DECODE)).rejects.toThrow(
      'a worker runs on the module its page hands it',
    )
  })
})

describe('serveRequests', () => {
  it('does not grow Wasm memory by a payload just to attach its header', async () => {
    const module = new Streams(compiledModule())
    const stream = await module.open('sed', { pieces: [{ text: 'w out' }], quiet: true })
    const wasm = memory(stream)
    const part = new Uint8Array(16 * 1024).fill(120)
    let reads = 0
    let written = 0
    try {
      for (;;) {
        while (stream.busy()) stream.drain()
        const before = wasm.buffer.byteLength
        const request = stream.request()
        if (request === null) break
        const [header, data] = request
        if (header.op === 'write' && data.byteLength > 0) {
          expect(wasm.buffer.byteLength - before).toBeLessThan(data.byteLength)
          written += data.byteLength
        }
        if (header.op !== 'read') stream.respond({}, [])
        else if (reads++ < 256) stream.respond({}, part)
        else stream.respond({ end: true }, [])
      }
      stream.finish()
      expect(stream.status()).toBe(0)
      expect(written).toBe(4 * 1024 * 1024)
    } finally {
      stream.close()
    }
  })

  it('preserves binary writes across the reply window and skips empty stderr', async () => {
    const stream = await openStream('sed', { pieces: [{ text: 'w out"ÿ' }] })
    // The two bytes of the empty JSON header also occupy the window.
    const rows = [stream.capacity - 2, stream.capacity - 1, 8].map((size) => {
      const row = new Uint8Array(size).fill(255)
      row[0] = 0
      row[size - 1] = 10
      return row
    })
    const writes: Uint8Array[] = []
    const append = vi.fn(() => Promise.resolve())
    let index = 0
    const host: StreamModule.RequestHost = {
      errors: { closed: false, append },
      serve(request, data) {
        if (request.op === 'read') {
          const row = rows[index++]
          if (row === undefined) return Promise.resolve({ reply: { end: true } })
          return Promise.resolve({
            reply: {},
            data: [row.subarray(0, 1), new Uint8Array(), row.subarray(1)],
          })
        }
        expect(request.path).toBe('out"ÿ')
        if (request.op === 'write') writes.push(data)
        else expect(request.op).toBe('flush')
        return Promise.resolve({ reply: {} })
      },
    }
    try {
      const output: Uint8Array[] = []
      for await (const part of serveRequests(stream, host)) output.push(part)
      const expected = encodeBase64(concat(rows))
      expect(encodeBase64(concat(output))).toBe(expected)
      expect(encodeBase64(concat(writes))).toBe(expected)
      expect(append).not.toHaveBeenCalled()
      expect(stream.status()).toBe(0)
    } finally {
      stream.close()
    }
  })

  it('moves stderr out of the stream after each drain', async () => {
    const program = 'BEGIN { for (i = 0; i < 100000; i++) print "line" > "/dev/stderr" }'
    const stream = await openStream('awk', { program })
    const sizes: number[] = []
    const host = {
      errors: {
        closed: false,
        append: (data: Uint8Array): Promise<void> => {
          sizes.push(data.byteLength)
          return Promise.resolve()
        },
      },
      serve: (): never => {
        throw new Error('unexpected request')
      },
    }
    for await (const _ of serveRequests(stream, host)) void _
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(500000)
    expect(Math.min(...sizes)).toBeGreaterThan(0)
    expect(Math.max(...sizes)).toBeLessThan(70000)
    stream.close()
  })
})

describe('mergeOutput', () => {
  it('stops its work loop once the signal aborts', async () => {
    const stream = await openStream('tsort', { operands: [] })
    const controller = new AbortController()
    controller.abort()
    const run = async (): Promise<void> => {
      for await (const _ of mergeOutput(stream, () => Promise.resolve(null), controller.signal))
        void _
    }
    await expect(run()).rejects.toThrow()
    stream.close()
  })
})
