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

import { CHUNK_SIZE } from '../../io/constants.ts'
import { chunks } from '../../io/cooperative.ts'
import { checkMemory } from '../../io/memory.ts'
import { ByteSpool } from '../../io/spool.ts'
import { OutputStream, rechunk } from '../../io/stream.ts'
import { concat } from '../../utils/bytes.ts'
import { READ_BYTES } from './constants.ts'
import { ReadTooLongError } from './errors.ts'
import { lineWindow } from './io_text.ts'

/** The lines `lineWindow` keeps, held whole: refused past `READ_BYTES`. */
export async function heldLines(
  source: AsyncIterable<Uint8Array>,
  skip: number,
  limit: number,
): Promise<Uint8Array> {
  const held = new ByteSpool(READ_BYTES)
  let newline = false
  for await (const data of lineWindow(source, skip, limit)) {
    const room = READ_BYTES - held.size
    newline ||= data.subarray(0, room).includes(10)
    if (data.byteLength > room) {
      const most = `${String(READ_BYTES / 1024 / 1024)} MiB`
      throw new ReadTooLongError(
        newline
          ? `the lines asked for are over ${most}; read fewer with limit`
          : `line ${String(skip + 1)} is over ${most}; read part of it in a command, as with cut -c`,
      )
    }
    checkMemory(held.size + data.byteLength)
    await held.append(data)
  }
  return held.read(0, held.size)
}

/**
 * A file held whole, or, once it proves longer than `READ_BYTES`, its stream
 * again from the start.
 */
export async function wholeOrStream(
  source: AsyncIterable<Uint8Array>,
): Promise<Uint8Array | AsyncIterable<Uint8Array>> {
  // Each chunk its own: a source may write its next over the last.
  async function* copies(): AsyncGenerator<Uint8Array> {
    for await (const data of chunks(source)) yield data.slice()
  }
  const stream = rechunk(copies(), CHUNK_SIZE)
  const start: Uint8Array[] = []
  let size = 0
  let long = false
  // Each piece is let go of as it is handed on, so what a reader keeps of them
  // is not held twice.
  async function* resumed(): AsyncGenerator<Uint8Array> {
    start.reverse()
    for (let data = start.pop(); data !== undefined; data = start.pop()) yield data
    yield* stream
  }
  try {
    for (;;) {
      const next = await stream.next()
      if (next.done === true) return concat(start)
      start.push(next.value)
      size += next.value.byteLength
      if (size > READ_BYTES) {
        long = true
        return new OutputStream(resumed(), async () => {
          await stream.return()
        })
      }
      checkMemory(size)
    }
  } finally {
    if (!long) await stream.return()
  }
}
