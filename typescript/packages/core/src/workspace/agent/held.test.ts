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

it('replays the start of a long file, however small its chunks, then the rest', async () => {
  const line = enc('0123456789abcde\n')
  const count = READ_BYTES / line.byteLength
  async function* source(): AsyncIterable<Uint8Array> {
    for (let i = 0; i < 2 * count; i++) yield await Promise.resolve(line)
  }
  const found = await wholeOrStream(source())
  if (found instanceof Uint8Array) throw new Error('expected a stream')
  let size = 0
  for await (const data of found) {
    for (let at = 0; at < data.byteLength; at++) {
      if (data[at] !== line[(size + at) % line.byteLength]) throw new Error('out of order')
    }
    size += data.byteLength
  }
  expect(size).toBe(2 * READ_BYTES)
})

it('closes a long file dropped unread', async () => {
  let closed = 0
  const source = (async function* () {
    try {
      yield await Promise.resolve(new Uint8Array(2 * READ_BYTES))
    } finally {
      closed++
    }
  })()
  const found = await wholeOrStream(source)
  if (found instanceof Uint8Array) throw new Error('expected a stream')
  expect(closed).toBe(0)
  await found[Symbol.asyncIterator]().return?.()
  expect(closed).toBe(1)
})
