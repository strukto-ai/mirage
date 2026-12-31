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

import { expect, it } from 'vitest'
import { READ_BYTES } from './constants.ts'
import { heldLines, wholeOrStream } from './held.ts'
import { decode } from './io_text.ts'

const enc = (s: string): Uint8Array => new TextEncoder().encode(s)

it.each([READ_BYTES, READ_BYTES + 1, 3 * READ_BYTES])(
  'holds %i bytes whole or streams them again, and closes the source',
  async (size) => {
    let closed = 0
    const source = (async function* () {
      try {
        yield await Promise.resolve(new Uint8Array())
        yield enc('a\n')
        yield new Uint8Array(size - 4).fill(98)
        yield enc('\nc')
      } finally {
        closed++
      }
    })()
    const found = await wholeOrStream(source)
    if (size <= READ_BYTES) {
      if (!(found instanceof Uint8Array)) throw new Error('expected the whole file')
      expect(found.byteLength).toBe(size)
    } else {
      if (found instanceof Uint8Array) throw new Error('expected a stream')
      expect(closed).toBe(0)
      expect(decode(await heldLines(found, 0, 1))).toBe('a\n')
    }
    expect(closed).toBe(1)
  },
)

it('asks for fewer lines when the first one just fits', async () => {
  const source = (async function* () {
    yield await Promise.resolve(new Uint8Array(READ_BYTES - 1))
    yield enc('\nmore')
  })()
  await expect(heldLines(source, 0, 2)).rejects.toThrow('read fewer with limit')
})

it('keeps its own copy of what a source reuses', async () => {
  async function* reused(): AsyncIterable<Uint8Array> {
    const buffer = enc('a\n')
    yield await Promise.resolve(buffer)
    buffer.set(enc('b\n'))
    yield buffer
  }
  expect(decode(await heldLines(reused(), 0, 2))).toBe('a\nb\n')
  expect(await wholeOrStream(reused())).toEqual(enc('a\nb\n'))
})

it('replays a long file as soon as it proves long', async () => {
  async function* source(): AsyncIterable<Uint8Array> {
    const first = new Uint8Array(READ_BYTES)
    first.set(enc('one\n'))
    yield await Promise.resolve(first)
    yield enc('x')
    throw new Error('connection reset')
  }
  const found = await wholeOrStream(source())
  if (found instanceof Uint8Array) throw new Error('expected a stream')
  expect(decode(await heldLines(found, 0, 1))).toBe('one\n')
})

it('replays a long file in order, however small its chunks', async () => {
  const count = READ_BYTES / 64 + 1000
  async function* source(): AsyncIterable<Uint8Array> {
    const chunk = Buffer.alloc(64)
    for (let i = 0; i < count; i++) {
      chunk.writeUInt32LE(i)
      yield await Promise.resolve(chunk)
    }
  }
  const found = await wholeOrStream(source())
  if (found instanceof Uint8Array) throw new Error('expected a stream')
  const parts: Buffer[] = []
  for await (const part of found) parts.push(Buffer.from(part))
  const data = Buffer.concat(parts)
  expect(data.byteLength).toBe(count * 64)
  for (let i = 0; i < count; i++) {
    if (data.readUInt32LE(i * 64) !== i) throw new Error(`chunk ${String(i)} is out of order`)
  }
})
