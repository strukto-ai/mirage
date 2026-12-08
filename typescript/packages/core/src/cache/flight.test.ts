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
import { StreamFlight } from './flight.ts'

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

class Source {
  closed = false
  started = false
  private readonly opens: (() => void)[] = []
  private readonly gates: Promise<void>[]

  constructor(private readonly chunks: string[]) {
    this.gates = chunks.map(
      () =>
        new Promise<void>((resolve) => {
          this.opens.push(resolve)
        }),
    )
  }

  open(index: number): void {
    this.opens[index]?.()
  }

  async *pull(): AsyncGenerator<Uint8Array> {
    this.started = true
    try {
      for (const [index, chunk] of this.chunks.entries()) {
        await this.gates[index]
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

describe('StreamFlight', () => {
  it('replays what is buffered to a late reader and keeps the file', async () => {
    const source = new Source(['a', 'b'])
    const { flight: shared, kept, left } = flight(source)
    const first = shared.reader()
    source.open(0)
    expect(dec((await first.next()).value as Uint8Array)).toBe('a')
    const late = drain(shared.reader())
    source.open(1)
    expect(dec((await first.next()).value as Uint8Array)).toBe('b')
    expect(await drain(first)).toBe('')
    expect(await late).toBe('ab')
    expect(kept).toEqual(['ab'])
    expect(left.length).toBeGreaterThan(0)
    expect(shared.joinable).toBe(false)
  })

  it('past the budget takes no reader and keeps nothing', async () => {
    const chunks = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh']
    const source = new Source(chunks)
    const { flight: shared, kept, left } = flight(source, 3)
    const fast = shared.reader()
    const slow = shared.reader()
    chunks.forEach((_, index) => {
      source.open(index)
    })
    expect(await drain(fast)).toBe(chunks.join(''))
    expect(await drain(slow)).toBe(chunks.join(''))
    expect(kept).toEqual([])
    expect(left.length).toBeGreaterThan(0)
    expect(shared.joinable).toBe(false)
  })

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
