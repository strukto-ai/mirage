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
import { SharedInput } from './async_line_iterator.ts'
import {
  SharedStdin,
  OutputStream,
  asyncChain,
  closeQuietly,
  counted,
  discardStreams,
  drain,
  ensureStream,
  feed,
  rechunk,
  sliceStream,
  yieldBytes,
} from './stream.ts'
import { YIELD_CALLS } from './yield_budget.ts'

async function* fromChunks(chunks: Uint8Array[]): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  for (const c of chunks) yield c
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const out: string[] = []
  for await (const c of stream) out.push(new TextDecoder().decode(c))
  return out.join('')
}

it('returns a custom iterator exactly once when a window ends mid-chunk', async () => {
  let pulls = 0
  let closes = 0
  const source: AsyncIterableIterator<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return this
    },
    next() {
      pulls++
      return Promise.resolve({ done: false, value: encode('abc') })
    },
    return() {
      closes++
      return Promise.resolve({ done: true, value: undefined })
    },
  }
  const window = sliceStream(source, 1, 1)
  expect(await collect(window)).toBe('b')
  await window.return()
  expect([pulls, closes]).toEqual([1, 1])
})

it.each(['', 'x'])('yields while skipping ready chunks of %j', async (text) => {
  const part = encode(text)
  async function* source(): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    let turned = false
    setImmediate(() => {
      turned = true
    })
    for (let i = 0; i < YIELD_CALLS; i++) yield part
    expect(turned).toBe(true)
    yield encode('ab')
    throw new Error('read past the requested window')
  }
  const window = sliceStream(source(), part.byteLength * YIELD_CALLS, 1)
  expect(await collect(window)).toBe('a')
})

describe('drain', () => {
  it('consumes all chunks from a stream', async () => {
    let count = 0
    async function* counting(): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield encode('a')
      count++
      yield encode('b')
      count++
    }
    await drain(counting())
    expect(count).toBe(2)
  })

  it('is a no-op on bytes', async () => {
    await drain(encode('x'))
  })

  it('is a no-op on null', async () => {
    await drain(null)
  })
})

describe('closeQuietly', () => {
  it('calls return on an async generator', async () => {
    let closed = false
    async function* gen(): AsyncGenerator<Uint8Array, void, void> {
      try {
        await Promise.resolve()
        yield encode('a')
      } finally {
        closed = true
      }
    }
    const stream = gen()
    const first = await stream.next()
    expect(first.done).toBe(false)
    await closeQuietly(stream)
    expect(closed).toBe(true)
  })

  it('is a no-op on bytes', async () => {
    await closeQuietly(encode('x'))
  })

  it('leaves a shared input to a discard', async () => {
    let closed = false
    async function* gen(): AsyncGenerator<Uint8Array, void, void> {
      try {
        await Promise.resolve()
        yield encode('a\n')
        yield encode('b\n')
        yield encode('c\n')
      } finally {
        closed = true
      }
    }
    const shared = new SharedInput(gen())
    const text = async (): Promise<string | null> => {
      const line = await shared.lines.readline()
      return line === null ? null : new TextDecoder().decode(line)
    }
    expect(await text()).toBe('a')
    await closeQuietly(shared)
    expect(await text()).toBe('b')
    await discardStreams(shared)
    expect(closed).toBe(true)
    expect(await text()).toBeNull()
  })
})

describe('asyncChain', () => {
  it('chains multiple streams/bytes/null into one', async () => {
    const out = await collect(
      asyncChain([encode('a'), fromChunks([encode('b'), encode('c')]), null, encode('d')]),
    )
    expect(out).toBe('abcd')
  })

  it('is as steady as its parts', () => {
    const source = fromChunks([encode('a')])
    const bytes = source[Symbol.asyncIterator]()
    const steady = new OutputStream(bytes, () => closeQuietly(source), false, false, true)
    expect(asyncChain([null, encode('x'), steady])).toMatchObject({ steady: true })
    expect(asyncChain([steady, fromChunks([encode('b')])])).toMatchObject({ steady: false })
    expect(asyncChain([fromChunks([encode('b')]), steady])).toMatchObject({ steady: false })
  })
})

describe('yieldBytes', () => {
  it('yields one chunk and stops', async () => {
    expect(await collect(yieldBytes(encode('once')))).toBe('once')
  })
})

describe('ensureStream', () => {
  it('wraps bytes and passes a stream through', async () => {
    expect(await collect(ensureStream(encode('hello')))).toBe('hello')
    const source = fromChunks([encode('foo'), encode('bar')])
    expect(ensureStream(source)).toBe(source)
  })
})

it('keeps what a reader gave back and serializes concurrent readers', async () => {
  const pulls: string[] = []
  async function* source() {
    for (const chunk of ['', 'abc', '', 'def']) {
      await Promise.resolve()
      pulls.push(chunk)
      yield new TextEncoder().encode(chunk)
    }
  }
  const shared = new SharedStdin(source())
  expect(pulls).toEqual([])
  expect(new TextDecoder().decode((await shared.next()).value as Uint8Array)).toBe('abc')
  shared.lines.unread(new TextEncoder().encode('bc'))
  const other = shared[Symbol.asyncIterator]()
  const bytes = await Promise.all([other.next(), other.next()])
  expect(bytes.map((step) => new TextDecoder().decode(step.value as Uint8Array)).join('')).toBe(
    'bcdef',
  )
  expect((await other.next()).done).toBe(true)
  expect((await shared[Symbol.asyncIterator]().next()).done).toBe(true)
  expect(pulls).toEqual(['', 'abc', '', 'def'])
})

it.each([false, true])(
  'closes every owned chain source after cancellation: %s',
  async (started) => {
    const closed: string[] = []
    const chain = asyncChain([
      new OutputStream(fromChunks([encode('a')])[Symbol.asyncIterator](), () => {
        closed.push('first')
        return Promise.resolve()
      }),
      new OutputStream(fromChunks([encode('b')])[Symbol.asyncIterator](), () => {
        closed.push('second')
        return Promise.resolve()
      }),
    ])
    if (started) expect((await chain[Symbol.asyncIterator]().next()).value).toEqual(encode('a'))
    await closeQuietly(chain)
    expect(closed).toEqual(['first', 'second'])
  },
)

function rejectEmptyChunkSize(): void {
  expect(rechunk.bind(null, new Uint8Array(1), 0)).toThrow(RangeError)
}

async function closeRechunkOnce(stop: 'early' | 'end'): Promise<void> {
  const source = yieldBytes(encode('abcdef'))
  const closed = vi.spyOn(source, 'return')
  const stream = rechunk(source, 4)
  expect((await stream.next()).value).toEqual(encode('abcd'))
  if (stop === 'end') expect(await collect(stream)).toBe('ef')
  else await stream.return()
  expect(closed).toHaveBeenCalledTimes(1)
}

async function openRechunk(pull: boolean): Promise<void> {
  const failure = new Error('cannot open the input')
  const source = {
    [Symbol.asyncIterator]: vi.fn(() => {
      throw failure
    }),
    return: vi.fn().mockResolvedValue(undefined),
  }
  const stream = rechunk(source, 4)
  if (pull) await expect(stream.next()).rejects.toBe(failure)
  else await stream.return()
  expect(source[Symbol.asyncIterator]).toHaveBeenCalledTimes(pull ? 1 : 0)
  expect(source.return).toHaveBeenCalledTimes(1)
}

async function closeRechunkOwner(stop: 'early' | 'tail' | 'end'): Promise<void> {
  const cursor = yieldBytes(encode('abcdef'))
  const closed = vi.spyOn(cursor, 'return')
  const source = {
    [Symbol.asyncIterator]: vi.fn().mockReturnValue(cursor),
    return: vi.fn().mockResolvedValue(undefined),
  }
  const stream = rechunk(source, 4)
  expect((await stream.next()).value).toEqual(encode('abcd'))
  if (stop !== 'early') expect((await stream.next()).value).toEqual(encode('ef'))
  if (stop === 'end') {
    expect((await stream.next()).done).toBe(true)
    expect(source.return).toHaveBeenCalledTimes(1)
  }
  await stream.return()
  expect(closed).toHaveBeenCalledTimes(stop === 'early' ? 1 : 0)
  expect(source.return).toHaveBeenCalledTimes(1)
}

async function closeFailedRechunk(): Promise<void> {
  const cursor = resetsAfterAChunk()
  const closed = vi.spyOn(cursor, 'return')
  const source = { [Symbol.asyncIterator]: vi.fn().mockReturnValue(cursor) }
  await expect(rechunk(source, 4).next()).rejects.toThrow('the source went away')
  expect(closed).toHaveBeenCalledTimes(1)
}

describe('rechunk', () => {
  it('rejects a size that would never advance', rejectEmptyChunkSize)
  it.each(['early', 'end'] as const)('closes a self-iterating source once (%s)', closeRechunkOnce)
  it.each([true, false])('owns the source before opening its iterator (pull=%s)', openRechunk)
  it.each(['early', 'tail', 'end'] as const)(
    'releases the owner and only cancels a live iterator on close (%s)',
    closeRechunkOwner,
  )
  it('closes the actual iterator on a failed read', closeFailedRechunk)
  it('cuts a large block into views of it and joins short ones', async () => {
    const big = Uint8Array.from({ length: 10 }, (_, i) => i)
    const parts: Uint8Array[] = []
    for await (const part of rechunk(
      fromChunks([big.subarray(9), new Uint8Array(0), big, Uint8Array.of(7)]),
      4,
    ))
      parts.push(part)
    expect(parts.map((part) => [...part])).toEqual([
      [9, 0, 1, 2],
      [3, 4, 5, 6],
      [7, 8, 9, 7],
    ])
    expect(parts[1]?.buffer).toBe(big.buffer)
  })
})

async function* resetsAfterAChunk(): AsyncGenerator<Uint8Array> {
  await Promise.resolve()
  yield encode('a')
  throw Object.assign(new Error('the source went away'), { code: 'ECONNRESET' })
}

function closedInput(): Promise<void> {
  return Promise.reject(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
}

const isEpipe = (error: unknown): boolean => (error as { code?: string }).code === 'EPIPE'

describe('feed', () => {
  // An input that fails as it is read fails the run, whatever its error, so
  // the program's own error path runs rather than waiting on an end.
  it('fails on an input that fails as it is read', async () => {
    const written: string[] = []
    const write = (chunk: Uint8Array): Promise<void> => {
      written.push(new TextDecoder().decode(chunk))
      return Promise.resolve()
    }
    const end = (): Promise<void> => {
      written.push('<end>')
      return Promise.resolve()
    }
    const closed = (error: unknown): boolean =>
      isEpipe(error) || (error as { code?: string }).code === 'ECONNRESET'
    await expect(feed(resetsAfterAChunk(), write, end, () => false, closed)).rejects.toThrow(
      'the source went away',
    )
    expect(written).toEqual(['a'])
  })

  // A program that closed its input has taken what it wanted.
  it('ends quietly once the program closed its input', async () => {
    const ended: boolean[] = []
    const end = (): Promise<void> => {
      ended.push(true)
      return Promise.resolve()
    }
    await feed(fromChunks([encode('a'), encode('b')]), closedInput, end, () => false, isEpipe)
    expect(ended).toEqual([])
  })
})

it('counts what was read and closes its source', async () => {
  let closed = false
  async function* source(): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    try {
      yield encode('ab')
      yield encode('cde')
    } finally {
      closed = true
    }
  }
  const count: [number] = [0]
  const stream = counted(source(), count)
  expect((await stream.next()).value).toEqual(encode('ab'))
  expect([count, closed]).toEqual([[2], false])
  await stream.return(undefined)
  expect([count, closed]).toEqual([[2], true])
})
