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
import {
  AsyncLineIterator,
  charWidth,
  lineBuffer,
  share,
  SharedInput,
} from './async_line_iterator.ts'
import { chunks } from './cooperative.ts'
import { MemoryExhausted } from './errors.ts'
import { MemoryBudget, runWithMemory } from './memory.ts'
import { DeviceInput, DirectoryInput, materialize } from './types.ts'
import { YIELD_INTERVAL } from './yield_budget.ts'

async function* fromChunks(chunks: Uint8Array[]): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  for (const c of chunks) yield c
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

describe('AsyncLineIterator', () => {
  it('splits chunks on newline', async () => {
    const it = new AsyncLineIterator(fromChunks([encode('foo\nbar\nbaz\n')]))
    const lines: string[] = []
    for await (const line of it) lines.push(decode(line))
    expect(lines).toEqual(['foo', 'bar', 'baz'])
  })

  it('reads a ready line only once all of it has arrived', async () => {
    const it = new AsyncLineIterator(fromChunks([encode('a\n\nb\\\nc\nd'), encode('e\n')]))
    const ready = (): string | null => {
      const line = it.readyLine()
      return line === null ? null : decode(line)
    }
    expect(ready()).toBeNull()
    expect(decode((await it.readline()) ?? new Uint8Array())).toBe('a')
    expect(ready()).toBe('')
    // A backslash may carry the line on, which the reader decides.
    expect(ready()).toBeNull()
    expect(decode((await it.readline()) ?? new Uint8Array())).toBe('b\\')
    expect(ready()).toBe('c')
    expect(ready()).toBeNull()
    expect(it.position).toBe(8)
    expect(decode((await it.readline()) ?? new Uint8Array())).toBe('de')
    expect(ready()).toBeNull()
  })

  it('leaves a ready line holding a NUL', async () => {
    const it = new AsyncLineIterator(fromChunks([encode('a\nb\\\0\nc\n')]))
    await it.readline()
    expect(it.readyLine()).toBeNull()
    expect(decode((await it.readline()) ?? new Uint8Array())).toBe('b\\\0')
    expect(decode(it.readyLine() ?? new Uint8Array())).toBe('c')
  })

  it('leaves a ready line past the memory left', async () => {
    const it = new AsyncLineIterator(fromChunks([encode('a\nabcdefgh\nb\n')]))
    await it.readline()
    const ready = (): Promise<Uint8Array | null> => Promise.resolve(it.readyLine())
    expect(await runWithMemory(new MemoryBudget(4, () => 0), ready)).toBeNull()
    expect(decode((await ready()) ?? new Uint8Array())).toBe('abcdefgh')
  })

  it('reassembles lines across chunk boundaries', async () => {
    const it = new AsyncLineIterator(fromChunks([encode('fo'), encode('o\nba'), encode('r\n')]))
    const lines: string[] = []
    for await (const line of it) lines.push(decode(line))
    expect(lines).toEqual(['foo', 'bar'])
  })

  it('returns trailing unterminated data as the last line', async () => {
    const it = new AsyncLineIterator(fromChunks([encode('foo\nbar')]))
    const lines: string[] = []
    for await (const line of it) lines.push(decode(line))
    expect(lines).toEqual(['foo', 'bar'])
  })

  it('readline returns null at EOF', async () => {
    const it = new AsyncLineIterator(fromChunks([encode('only\n')]))
    const first = await it.readline()
    if (first === null) throw new Error('expected line')
    expect(decode(first)).toBe('only')
    expect(await it.readline()).toBeNull()
  })

  it('handles empty source', async () => {
    const it = new AsyncLineIterator(fromChunks([]))
    expect(await it.readline()).toBeNull()
  })

  it('preserves empty lines', async () => {
    const it = new AsyncLineIterator(fromChunks([encode('a\n\nb\n')]))
    const lines: string[] = []
    for await (const line of it) lines.push(decode(line))
    expect(lines).toEqual(['a', '', 'b'])
  })

  it('read1 answers what one pull brings, up to its size, and keeps the rest', async () => {
    let pulled = 0
    async function* source(): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      pulled += 1
      yield encode('abcdef')
      pulled += 1
      yield encode('gh')
    }
    const input = new AsyncLineIterator(source())
    expect(decode(await input.read1(4))).toBe('abcd')
    expect(decode(await input.read1(4))).toBe('ef')
    expect(pulled).toBe(1)
    expect(decode(await input.read1(4))).toBe('gh')
    expect(decode(await input.read1(0))).toBe('')
    expect((await input.read1(4)).byteLength).toBe(0)
  })

  it('read1 walks a buffered chunk in small reads', async () => {
    const input = new AsyncLineIterator(fromChunks([encode('abc\ndef\n'), encode('gh')]))
    const first: string[] = []
    for (let i = 0; i < 3; i++) first.push(decode(await input.read1(1)))
    expect(first).toEqual(['a', 'b', 'c'])
    expect(input.position).toBe(3)
    expect(decode((await input.readline()) ?? new Uint8Array())).toBe('')
    expect(decode(await input.read1(8))).toBe('def\n')
    expect(decode(await input.read1(8))).toBe('gh')
    expect((await input.read1(8)).byteLength).toBe(0)
  })
})

describe('the memory budget', () => {
  const first = (parts: string[]) => () =>
    new AsyncLineIterator(fromChunks(parts.map(encode))).readline()

  it('refuses a line past it', async () => {
    const line = await runWithMemory(new MemoryBudget(8, () => 0), first(['abcd', 'ef\n']))
    expect(line === null ? null : decode(line)).toBe('abcdef')
    await expect(
      runWithMemory(new MemoryBudget(8, () => 0), first(['abcd', 'efgh', 'ij\n'])),
    ).rejects.toThrow(MemoryExhausted)
  })
})

describe('readChars counts characters, not bytes', () => {
  it('steps one UTF-8 character at a time', () => {
    expect(charWidth(encode('a'))).toBe(1)
    expect(charWidth(encode('é'))).toBe(2)
    expect(charWidth(encode('€'))).toBe(3)
    expect(charWidth(encode('😀'))).toBe(4)
    // Bytes that decode to one replacement character each: a stray
    // continuation byte, a lead the encoding never uses, and a sequence
    // cut short by a byte that cannot continue it.
    expect(charWidth(new Uint8Array([0x80]))).toBe(1)
    expect(charWidth(new Uint8Array([0xff]))).toBe(1)
    expect(charWidth(new Uint8Array([0xe0, 0x41]))).toBe(1)
    expect(charWidth(new Uint8Array([0xe0, 0xa0, 0x41]))).toBe(2)
    // Never past the end of what is there.
    expect(charWidth(new Uint8Array([0xc3]))).toBe(1)
  })

  it('leaves the second character for the next read', async () => {
    const it = new AsyncLineIterator(fromChunks([encode('éx')]))
    const [first, firstDone] = await it.readChars(1, 0x0a)
    expect([decode(first), firstDone]).toEqual(['é', true])
    const [second, secondDone] = await it.readChars(1, 0x0a)
    expect([decode(second), secondDone]).toEqual(['x', true])
  })

  it('joins a character split across chunks', async () => {
    const it = new AsyncLineIterator(
      fromChunks([new Uint8Array([0xc3]), new Uint8Array([0xa9, 0x78])]),
    )
    const [data, done] = await it.readChars(2, null)
    expect([decode(data), done]).toEqual(['\u00e9x', true])
  })

  it('skips NULs unless they delimit the read and keeps the remaining bytes', async () => {
    const prefix = 'x'.repeat(127)
    const it = new AsyncLineIterator(
      fromChunks([
        encode(prefix + '\0'),
        new Uint8Array([0xc3]),
        new Uint8Array([0xa9]),
        encode('next\0end'),
      ]),
    )
    expect(await it.readChars(128, null)).toEqual([encode(prefix + 'é'), true])
    expect(it.position).toBe(130)
    const [data] = await it.readChars(4, 0)
    expect(decode(data)).toBe('next')
    expect(data.buffer.byteLength).toBe(4)
    expect(await it.readChars(1, 0)).toEqual([encode(''), true])
    expect(await it.readChunk()).toEqual(encode('end'))
  })

  it('checks the byte limit across chunks', async () => {
    const it = new AsyncLineIterator(fromChunks([encode('x'.repeat(128)), encode('é')]))
    await expect(
      runWithMemory(new MemoryBudget(129, () => 0), () => it.readChars(129, null)),
    ).rejects.toThrow(MemoryExhausted)
  })

  it('reads a run of characters across pulls up to the delimiter', async () => {
    const lines = new AsyncLineIterator(
      fromChunks([encode('ab'), encode('c\u00e9'), encode('d\nz')]),
    )
    const [taken, complete] = await lines.readChars(10, 0x0a)
    expect([decode(taken), complete]).toEqual(['abc\u00e9d', true])
    expect(decode((await lines.readline()) ?? new Uint8Array())).toBe('z')
  })
  it('stops at the delimiter and reports a short read at EOF', async () => {
    const stop = new AsyncLineIterator(fromChunks([encode('ab:cd')]))
    expect(await stop.readChars(4, 0x3a).then(([d, ok]) => [decode(d), ok])).toEqual(['ab', true])
    const short = new AsyncLineIterator(fromChunks([encode('ab')]))
    expect(await short.readChars(5, null).then(([d, ok]) => [decode(d), ok])).toEqual(['ab', false])
  })
})

describe('AsyncLineIterator under a stalled source', () => {
  it('lets the read signal win over a pull that never settles', async () => {
    const stalled: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
      }),
    }
    const reader = new AsyncLineIterator(stalled)
    const controller = new AbortController()
    setTimeout(() => {
      controller.abort()
    }, 20)
    await expect(reader.readUntil(0x0a, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    // A fresh reader, since an aborted read closes its own.
    await expect(new AsyncLineIterator(stalled).readline(controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
  })

  it('does not hand out a buffered line once the read signal fired', async () => {
    // One chunk holding more lines than the amortized yield interval, so
    // every read after the first is answered from the buffer with no pull.
    const lines = Array.from({ length: 200 }, (_, i) => `line${String(i)}\n`).join('')
    const reader = new AsyncLineIterator(new Blob([lines]).stream())
    const controller = new AbortController()
    for (let i = 0; i < 63; i++) expect(await reader.readline(controller.signal)).not.toBeNull()
    // Let the yield budget lapse so the 64th read yields, and fire
    // the signal while it is parked on that yield.
    await new Promise((resolve) => setTimeout(resolve, 15))
    const pending = reader.readline(controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    // A signal already fired is refused before the buffer is consulted.
    await expect(reader.readline(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('SharedInput', () => {
  it('hands over what a line read left', async () => {
    const shared = new SharedInput(fromChunks([encode('a\nb\n'), encode('c\n')]))
    expect(decode((await shared.lines.readline()) ?? new Uint8Array())).toBe('a')
    expect(decode(await materialize(shared))).toBe('b\nc\n')
    expect(await shared.lines.readline()).toBeNull()
  })

  it('reads bytes', async () => {
    const shared = new SharedInput(encode('a\nb\n'))
    expect(decode((await shared.lines.readline()) ?? new Uint8Array())).toBe('a')
    expect(decode(await materialize(shared))).toBe('b\n')
  })

  it('dups another descriptor on the same offset', async () => {
    const shared = new SharedInput(encode('a\nb\nc\n'))
    const copy = shared.dup()
    expect(copy).not.toBe(shared)
    expect(decode((await shared.lines.readline()) ?? new Uint8Array())).toBe('a')
    expect(decode((await copy.lines.readline()) ?? new Uint8Array())).toBe('b')
    expect(decode(await materialize(shared))).toBe('c\n')
  })

  // `exec 3< d` then `<&3`: the copy still names the directory, so a command
  // reading it reports EISDIR and knows which directory it is.
  it('keeps the directory of a descriptor through a dup', () => {
    const directory = new DirectoryInput('/data/d')
    const shared = new SharedInput(directory)
    expect(shared.directory).toBe(directory)
    expect(shared.dup().directory).toBe(directory)
    expect(new SharedInput(encode('x')).dup().directory).toBeNull()
  })

  it('leaves the rest when a reader stops early', async () => {
    const shared = new SharedInput(fromChunks([encode('a\n'), encode('b\n')]))
    const reader = chunks(shared)
    expect(decode((await reader.next()).value as Uint8Array)).toBe('a\n')
    await reader.return?.(undefined)
    expect(decode((await shared.lines.readline()) ?? new Uint8Array())).toBe('b')
  })

  it('is wrapped once, and /dev/null is left as it is', () => {
    const shared = share(encode('x'))
    expect(shared).toBeInstanceOf(SharedInput)
    expect(share(shared)).toBe(shared)
    const device = new DeviceInput(0)
    expect(share(device)).toBe(device)
    expect(share(null)).toBeNull()
  })

  it('is read in place by lineBuffer', async () => {
    const shared = new SharedInput(encode('a\nb\n'))
    expect(lineBuffer(shared)).toBe(shared.lines)
    expect(decode((await lineBuffer(encode('a\nb\n')).readline()) ?? new Uint8Array())).toBe('a')
  })
})

it('keeps what readChars took out of a reader that runs while it waits', async () => {
  const lines = new AsyncLineIterator(fromChunks([encode('abcdef')]))
  expect(await lines.peek()).toBe(true)
  const budget = (lines as unknown as { budget: { run: () => Promise<void> | undefined } }).budget
  let turn = 0
  vi.spyOn(budget, 'run').mockImplementation(() => (++turn === 3 ? Promise.resolve() : undefined))
  const read = lines.readChars(4, null)
  const other = lines.readChunk()
  const [[taken], rest] = await Promise.all([read, other])
  expect(taken.byteLength).toBeGreaterThan(0)
  expect(decode(taken) + decode(rest ?? new Uint8Array())).toBe('abcdef')
})

it('lets go of a long line it read', async () => {
  const big = new Uint8Array((1 << 17) + 5).fill(0x78)
  big.set(encode('\nend\n'), 1 << 17)
  const lines = new AsyncLineIterator(fromChunks([big]))
  expect((await lines.readline())?.byteLength).toBe(1 << 17)
  expect((lines as unknown as { buf: Uint8Array }).buf.byteLength).toBe(4)
  expect(decode((await lines.readline()) ?? new Uint8Array())).toBe('end')
  expect((lines as unknown as { buf: Uint8Array }).buf.buffer.byteLength).toBe(0)
})

// Mirrors Python's test_a_close_that_failed_is_tried_again_by_the_last_owner.
it('tries a close that failed again when the last owner lets go', async () => {
  let closes = 0
  const input: AsyncIterator<Uint8Array> = {
    next: () => Promise.resolve({ done: true, value: undefined }),
    return: () => {
      closes += 1
      return closes === 1
        ? Promise.reject(new Error('busy'))
        : Promise.resolve({ done: true, value: undefined })
    },
  }
  const reader = new AsyncLineIterator(input)
  await expect(reader.discard()).rejects.toThrow('busy')
  await reader.release()
  expect(closes).toBe(2)
})

// Mirrors Python's
// test_a_deferred_close_that_failed_is_tried_again_by_the_last_owner.
it('tries a close that failed behind a pull again when the last owner lets go', async () => {
  let open = (): void => undefined
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  let returns = 0
  const input: AsyncIterator<Uint8Array> = {
    next: async () => {
      await gate
      return { done: false, value: new TextEncoder().encode('a\n') }
    },
    return: () => {
      returns += 1
      return returns === 1
        ? Promise.reject(new Error('close'))
        : Promise.resolve({ done: true, value: undefined })
    },
  }
  const reader = new AsyncLineIterator(input)
  const pending = reader.readline()
  await reader.discard()
  open()
  await pending.catch(() => null)
  await vi.waitFor(() => {
    expect(returns).toBe(1)
  })
  await reader.release()
  expect(returns).toBe(2)
})

it.each<[string, (reader: AsyncLineIterator) => Promise<Uint8Array | null>]>([
  ['readChars', async (reader) => (await reader.readChars(1, null))[0]],
  ['read1', (reader) => reader.read1(1)],
])('hands a read that waited what the pull before it left: %s', async (_name, read) => {
  let send = (): void => undefined
  const sent = new Promise<void>((resolve) => {
    send = resolve
  })
  async function* source(): AsyncGenerator<Uint8Array> {
    await sent
    yield new TextEncoder().encode('ab')
    await new Promise(() => undefined)
  }
  const reader = new AsyncLineIterator(source())
  const reads = Promise.all([read(reader), read(reader)])
  send()
  const got = await reads
  // Either read may come first once one of them gave the loop a turn.
  expect(got.map((data) => new TextDecoder().decode(data ?? undefined)).sort()).toEqual(['a', 'b'])
})

it.each<[string, (reader: AsyncLineIterator) => Promise<unknown>, unknown]>([
  ['peek', (reader) => reader.peek(), true],
  ['readChunk', (reader) => reader.readChunk(), encode('b')],
])('reads what landed while it gave the loop a turn: %s', async (_name, read, answer) => {
  let now = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  try {
    let send = (): void => undefined
    const sent = new Promise<void>((resolve) => {
      send = resolve
    })
    async function* source(): AsyncGenerator<Uint8Array> {
      await sent
      yield encode('ab')
      yield encode('c')
    }
    const reader = new AsyncLineIterator(source())
    const first = reader.read1(1)
    now += YIELD_INTERVAL
    const second = read(reader)
    send()
    expect(await Promise.all([first, second])).toEqual([encode('a'), answer])
    expect(reader.loaded).toBe(2)
  } finally {
    clock.mockRestore()
  }
})
