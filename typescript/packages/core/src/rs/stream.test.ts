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

import type { util } from 'zod'
import { describe, expect, it, vi } from 'vitest'
import { CHUNK_SIZE } from '../io/constants.ts'
import { MemoryExhausted } from '../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../io/memory.ts'
import { encodeBase64 } from '../stdlib/base64.ts'
import { concat } from '../stdlib/bytes.ts'
import { StreamRefusal } from './errors.ts'
import { GlobMatcher } from './glob.ts'
import { PosixRegex } from './regex.ts'
import {
  mergeOutput,
  OpenStream,
  openStream,
  reduceStream,
  serveRequests,
  type RequestHost,
} from './stream.ts'
import { StreamModule, compiledModule } from './wasm/stream_module.ts'

const DECODE = { mode: 'decode', ignore_garbage: false }
const JOIN = { options: [], operands: ['a', 'b'], argv: ['a', 'b'] }
const MB = 1024 * 1024

// The instance a stream runs on.
function instance(stream: unknown): unknown {
  return (stream as { exports: unknown }).exports
}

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

describe('the memory a stream grows', () => {
  const chunk = new Uint8Array(CHUNK_SIZE).fill(120)
  // How much of a record with no end `stream` takes, up to 64 MB, and what stops it.
  function fill(stream: OpenStream): [number, unknown] {
    for (let fed = 0; fed < 64 * MB; fed += chunk.byteLength) {
      try {
        stream.feed(chunk)
      } catch (err) {
        return [fed, err]
      }
    }
    return [64 * MB, null]
  }

  it('is held to what its workspace has left, and a stream beside it goes on', async () => {
    const module = new StreamModule(compiledModule(), 4 * MB, true)
    await runWithMemory(new MemoryBudget(16 * MB, () => 4 * MB), () => {
      const beside = new OpenStream('base64', DECODE, false, module)
      const endless = new OpenStream('uniq', {}, false, module)
      const [fed, stopped] = fill(endless)
      expect(stopped).toBeInstanceOf(MemoryExhausted)
      expect(fed).toBeGreaterThan(2 * MB)
      expect(fed).toBeLessThan(12 * MB)
      // Whatever is asked of it on the way out says the same.
      expect(endless.live).toBe(false)
      expect(() => endless.finish()).toThrow(MemoryExhausted)
      expect(() => endless.takeStderr()).toThrow(MemoryExhausted)
      endless.close()
      expect(new TextDecoder().decode(beside.feed(new TextEncoder().encode('aGk=')))).toBe('hi')
      beside.close()
      return Promise.resolve()
    })
  })

  it('is stopped partway through a chunk larger than its input window', async () => {
    const module = new StreamModule(compiledModule(), 4 * MB, true)
    await runWithMemory(new MemoryBudget(8 * MB, () => 0), () => {
      const beside = new OpenStream('base64', DECODE, false, module)
      const { exports } = beside as unknown as { exports: { memory: WebAssembly.Memory } }
      const endless = new OpenStream('uniq', {}, false, module)
      expect(() => endless.feed(new Uint8Array(32 * MB).fill(120))).toThrow(MemoryExhausted)
      expect(exports.memory.buffer.byteLength).toBeLessThan(32 * MB)
      beside.close()
      return Promise.resolve()
    })
  })

  // What ends a stream opened and run under a budget of `budget` MB, in its own
  // words or its host's, and the most the memory came to, in MB. A stream
  // beside it goes on.
  async function within(
    budget: number,
    kind: string,
    config: Record<string, util.JSONType>,
    line = 'x',
  ): Promise<[string, number]> {
    const module = new StreamModule(compiledModule(), 4 * MB, true)
    const beside = new OpenStream('base64', DECODE, false, module)
    const { memory } = instance(beside) as { memory: WebAssembly.Memory }
    const inputs = [new TextEncoder().encode(`${line}\n`)]
    let said = ''
    await runWithMemory(new MemoryBudget(budget * MB, () => 0), () => {
      try {
        const stream = new OpenStream(kind, config, false, module)
        for (let request = null; ;) {
          while (stream.busy()) stream.drain()
          request = stream.request()
          if (request === null) break
          const input = request[0].op === 'read' ? inputs.shift() : new Uint8Array()
          stream.respond(input === undefined ? { end: true } : {}, input ?? [])
        }
        said = new TextDecoder().decode(stream.takeStderr())
        stream.close()
      } catch (err) {
        said = String(err)
      }
      return Promise.resolve()
    })
    expect(new TextDecoder().decode(beside.feed(new TextEncoder().encode('aGk=')))).toBe('hi')
    const size = memory.buffer.byteLength / MB
    beside.close()
    return [said, size]
  }
  const rows = (count: number, row: (n: string) => string): string[] =>
    Array.from({ length: count }, (_, n) => row(String(n)))

  it.each<[string, string, Record<string, util.JSONType>, string?]>([
    ['a loop that doubles what it holds', 'sed', { pieces: [{ text: ':a;G;h;ba' }] }],
    [
      'a replacement that names a 1 MB line 512 times',
      'sed',
      { pieces: [{ text: `s/.*/${'&'.repeat(512)}/` }] },
      'x'.repeat(MB),
    ],
    [
      'a script of expressions',
      'sed',
      {
        pieces: [{ text: rows(6000, (n) => `s/[a-z]x\\wyz${n}/y/I`).join('\n') }],
        utf8: true,
        extended: true,
      },
    ],
    [
      'a list of patterns',
      'grep',
      {
        patterns: rows(8000, (n) => `[a-z]x\\wyz${n}`),
        syntax: 'extended',
        ignore_case: true,
        utf8: true,
      },
    ],
    ['a pattern of Unicode classes', 'rg', { patterns: ['\\w\\W'.repeat(3000)] }],
    ['a pattern counted a great many times', 'rg', { patterns: ['\\w{100000}'] }],
  ])('ends %s before it takes much more than is left', async (_, kind, config, line) => {
    const [said, size] = await within(16, kind, config, line)
    expect(said).toMatch(/memory exhausted|exceeds size limit/)
    expect(size).toBeLessThan(64)
  })

  it('counts what a pattern needs past what 32 bits hold', async () => {
    const [said, size] = await within(128, 'rg', { patterns: ['\\w'.repeat(215_000)] })
    expect(said).toMatch(/memory exhausted/)
    expect(size).toBeLessThan(64)
  })

  it.each(['awk', 'grep', 'rg', 'sed'])(
    'takes no %s program too long to compile in what is left',
    async (kind) => {
      const text = 'x'.repeat(MB)
      const config = {
        awk: { program: `/${text}/`, operands: [], assignments: [], fs: [], environ: [] },
        grep: { patterns: [text], syntax: 'basic' },
        rg: { patterns: [text] },
        sed: { pieces: [{ text: `/${text}/d` }] },
      }[kind]
      const [said, size] = await within(32, kind, config ?? {})
      expect(said).toBe('Error: memory exhausted')
      expect(size).toBeLessThan(4)
    },
  )

  it('counts as compiled only what is', async () => {
    const config = { program: 'BEGIN { print 1 }', operands: [], assignments: [], fs: [] }
    const environ = [`A=${'x'.repeat(MB)}`]
    const [said, size] = await within(32, 'awk', { ...config, environ })
    expect(said).toBe('')
    expect(size).toBeLessThan(32)
  })

  it('counts what it takes as it opens, and leaves nothing open when that is too much', async () => {
    const module = new StreamModule(compiledModule(), 4 * MB, true)
    const filler = { ...JOIN, options: [['e', 'x'.repeat(8 * MB)]] }
    await runWithMemory(new MemoryBudget(12 * MB, () => 0), () => {
      const beside = new OpenStream('base64', DECODE, false, module)
      const { exports } = beside as unknown as { exports: { mirage_rs_open_count(): number } }
      expect(() => new OpenStream('join', filler, false, module)).toThrow(MemoryExhausted)
      expect(exports.mirage_rs_open_count()).toBe(1)
      expect(new TextDecoder().decode(beside.feed(new TextEncoder().encode('aGk=')))).toBe('hi')
      beside.close()
      return Promise.resolve()
    })
    await runWithMemory(new MemoryBudget(128 * MB, () => 0), () => {
      new OpenStream('join', filler, false, module).close()
      return Promise.resolve()
    })
  })

  it('may reach what an idle instance keeps in a workspace with nothing left', async () => {
    const module = new StreamModule(compiledModule(), 8 * MB, true)
    await runWithMemory(new MemoryBudget(MB, () => MB), () => {
      const small = new OpenStream('uniq', {}, false, module)
      for (let fed = 0; fed < MB; fed += chunk.byteLength) small.feed(chunk)
      let size = small.finish().byteLength
      while (small.busy()) size += small.drain().byteLength
      expect(size).toBe(MB + 1)
      small.close()
      return Promise.resolve()
    })
  })

  it('has no limit where there is no workspace, or no isolate to share', async () => {
    const shared = new StreamModule(compiledModule(), 4 * MB, true)
    const alone = new OpenStream('uniq', {}, false, shared)
    expect(fill(alone)).toEqual([64 * MB, null])
    alone.close()
    const module = new StreamModule(compiledModule(), 4 * MB)
    await runWithMemory(new MemoryBudget(8 * MB, () => 0), () => {
      const stream = new OpenStream('uniq', {}, false, module)
      expect(fill(stream)).toEqual([64 * MB, null])
      stream.close()
      return Promise.resolve()
    })
  })
})

describe('serveRequests', () => {
  it('does not grow Wasm memory by a payload just to attach its header', () => {
    const module = new StreamModule(compiledModule())
    const config = { pieces: [{ text: 'w out' }], quiet: true }
    const stream = new OpenStream('sed', config, false, module)
    const wasm = (stream as unknown as { exports: { memory: WebAssembly.Memory } }).exports.memory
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
    const host: RequestHost = {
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
