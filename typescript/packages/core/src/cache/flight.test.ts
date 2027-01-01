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

import { describe, expect, it } from 'vitest'
import { CHUNK_SIZE, SPOOL_MEMORY_LIMIT } from '../io/constants.ts'
import { MemoryExhausted } from '../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../io/memory.ts'
import { setSpoolFactory } from '../io/spool.ts'
import { ReadAhead, StreamFlight } from './flight.ts'

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

class Gate {
  open = (): void => undefined
  readonly ready = new Promise<void>((resolve) => {
    this.open = resolve
  })
}

class Source {
  closed = false
  started = false
  private readonly gates: Gate[]

  constructor(private readonly chunks: string[]) {
    this.gates = chunks.map(() => new Gate())
  }

  open(index: number): void {
    this.gates[index]?.open()
  }

  async *pull(): AsyncGenerator<Uint8Array> {
    this.started = true
    try {
      for (const [index, chunk] of this.chunks.entries()) {
        await this.gates[index]?.ready
        yield enc(chunk)
      }
    } finally {
      this.closed = true
    }
  }
}

function flight(
  source: Source,
  budget = 1024,
): { flight: StreamFlight; kept: string[]; left: number[] } {
  const kept: string[] = []
  const left: number[] = []
  const built = new StreamFlight(
    source.pull(),
    [],
    0,
    0,
    budget,
    (data) => {
      kept.push(dec(data))
      return Promise.resolve()
    },
    () => left.push(1),
    new AbortController(),
  )
  return { flight: built, kept, left }
}

async function drain(stream: AsyncIterableIterator<Uint8Array>): Promise<string> {
  let text = ''
  for await (const chunk of stream) text += dec(chunk)
  return text
}

async function closeDuringPull(): Promise<void> {
  const source = new Source(['a'])
  const { flight: shared, kept } = flight(source)
  const reader = shared.reader()
  const pending = reader.next()
  await reader.return?.()
  source.open(0)
  expect((await pending).done).toBe(true)
  expect(shared).toMatchObject({ prefix: new Uint8Array() })
  expect(kept).toEqual([])
}

describe('StreamFlight', () => {
  it('discards a late chunk after the last reader closes', closeDuringPull)
  it('replays what is buffered to a late reader and keeps the file', async () => {
    const block = 'a'.repeat(CHUNK_SIZE)
    const source = new Source(['', block, 'b'])
    const { flight: shared, kept, left } = flight(source, CHUNK_SIZE + 1)
    const first = shared.reader()
    source.open(0)
    expect(await first.next()).toEqual({ done: false, value: enc('') })
    source.open(1)
    expect(dec((await first.next()).value as Uint8Array)).toBe(block)
    const late = drain(shared.reader())
    source.open(2)
    expect(dec((await first.next()).value as Uint8Array)).toBe('b')
    expect(await drain(first)).toBe('')
    expect(await late).toBe(block + 'b')
    expect(kept).toEqual([block + 'b'])
    expect(left.length).toBeGreaterThan(0)
    expect(shared.joinable).toBe(false)
  })

  it.each(['paused', 'advancing'])('retires scratch segments with a %s reader', async (mode) => {
    const size = SPOOL_MEMORY_LIMIT + 1
    const chunks = Array.from('abcdef', (c) => c.repeat(size))
    const source = new Source(chunks)
    const { flight: shared, kept, left } = flight(source, SPOOL_MEMORY_LIMIT)
    const fast = shared.reader()
    const slow = shared.reader()
    chunks.forEach((_, index) => {
      source.open(index)
    })
    let opened = 0
    let closed = 0
    let stored = 0
    setSpoolFactory(() => {
      opened++
      const data = new Uint8Array(mode === 'paused' ? chunks.length * size : size)
      let length = 0
      return Promise.resolve({
        write(offset, bytes) {
          data.set(bytes, offset)
          stored += bytes.length
          length = offset + bytes.length
          return Promise.resolve()
        },
        read: (offset, size) =>
          Promise.resolve(data.slice(offset, Math.min(length, offset + size))),
        close() {
          closed++
          stored -= length
          return Promise.resolve()
        },
      })
    })
    try {
      let received = ''
      await runWithMemory(new MemoryBudget(1.5 * SPOOL_MEMORY_LIMIT, () => 0), async () => {
        for (const [i, chunk] of chunks.entries()) {
          expect(dec((await fast.next()).value as Uint8Array)).toBe(chunk)
          expect(opened - closed).toBeLessThanOrEqual(2)
          if (mode === 'paused') {
            expect(closed).toBe(0)
          } else {
            expect(stored).toBeLessThanOrEqual(2 * size)
            if (i >= 3) expect(closed).toBe(i - 2)
            while (received.length < (i - 1) * size) {
              received += dec((await slow.next()).value as Uint8Array)
            }
          }
        }
      })
      expect(source.closed).toBe(false)
      expect(opened).toBeGreaterThan(0)
      expect(await drain(fast)).toBe('')
      expect(received + (await drain(slow))).toBe(chunks.join(''))
      expect(closed).toBe(opened)
    } finally {
      setSpoolFactory(null)
    }
    expect(kept).toEqual([])
    expect(left.length).toBeGreaterThan(0)
    expect(shared.joinable).toBe(false)
  })

  it('counts both replay segments against memory without scratch storage', async () => {
    const source = new Source(['a'.repeat(SPOOL_MEMORY_LIMIT), 'b'.repeat(SPOOL_MEMORY_LIMIT), 'c'])
    const { flight: shared } = flight(source, 0)
    const fast = shared.reader()
    const slow = shared.reader()
    source.open(0)
    source.open(1)
    source.open(2)
    try {
      await runWithMemory(new MemoryBudget(1.5 * SPOOL_MEMORY_LIMIT, () => 0), async () => {
        await fast.next()
        await fast.next()
        await expect(fast.next()).rejects.toBeInstanceOf(MemoryExhausted)
      })
    } finally {
      await fast.return?.()
      await slow.return?.()
    }
  })

  it.each(['write', 'read'])(
    'aborts the last reader before its replay %s completes',
    async (op) => {
      const source = new Source(['a'.repeat(SPOOL_MEMORY_LIMIT + 1), 'b'])
      const { flight: shared } = flight(source, 0)
      const stop = new AbortController()
      const fast = shared.reader(stop.signal)
      const slow = shared.reader(stop.signal)
      const started = new Gate()
      const resume = new Gate()
      const closed = new Gate()
      setSpoolFactory(() =>
        Promise.resolve({
          write() {
            if (op === 'read') return Promise.resolve()
            started.open()
            return resume.ready
          },
          async read() {
            started.open()
            await resume.ready
            return Uint8Array.of(97)
          },
          close() {
            closed.open()
            return Promise.resolve()
          },
        }),
      )
      try {
        source.open(0)
        source.open(1)
        await fast.next()
        if (op === 'read') await fast.next()
        const read = (op === 'read' ? slow : fast).next()
        await started.ready
        await (op === 'read' ? fast : slow).return?.()
        stop.abort()
        await expect(read).rejects.toMatchObject({ name: 'AbortError' })
      } finally {
        resume.open()
        setSpoolFactory(null)
      }
      await closed.ready
      expect(source.closed).toBe(true)
    },
  )

  it('ends an aborted reader before it pulls', async () => {
    const source = new Source(['a'])
    const { flight: shared } = flight(source)
    const stop = new AbortController()
    stop.abort()
    await expect(shared.reader(stop.signal).next()).rejects.toMatchObject({ name: 'AbortError' })
    expect(source.started).toBe(false)
    expect(shared.joinable).toBe(false)
  })

  it('closes the source and keeps nothing when the last reader leaves', async () => {
    const source = new Source(['a', 'b'])
    const { flight: shared, kept, left } = flight(source)
    const stream = shared.reader()
    source.open(0)
    expect(dec((await stream.next()).value as Uint8Array)).toBe('a')
    await stream.return?.()
    expect(source.closed).toBe(true)
    expect(kept).toEqual([])
    expect(left.length).toBeGreaterThan(0)
    expect(shared.joinable).toBe(false)
  })
})

// Twin of test_what_is_read_ahead_is_held_until_it_is_read.
it('holds what is read ahead until it is read, changed or crowded out', () => {
  const ahead = new ReadAhead()
  ahead.hold('/a', enc('a'), 'token', 1)
  expect([ahead.holds('/a', 1), ahead.holds('/a', 2), ahead.holds('/b', 1)]).toEqual([
    true,
    false,
    false,
  ])
  expect(ahead.take('/a', 1)).toEqual([enc('a'), 'token'])
  expect(ahead.take('/a', 1)).toBeNull()
  ahead.hold('/a', enc('a'), null, 1)
  expect(ahead.take('/a', 2)).toBeNull()
  const half = new Uint8Array(1 << 19)
  for (const key of ['/a', '/b', '/b', '/c']) ahead.hold(key, half, null, 2)
  expect(['/a', '/b', '/c'].map((key) => ahead.holds(key, 2))).toEqual([false, true, true])
  ahead.hold('/d', new Uint8Array((1 << 20) + 1), null, 2)
  expect(['/b', '/c', '/d'].map((key) => ahead.holds(key, 2))).toEqual([false, false, false])
})
