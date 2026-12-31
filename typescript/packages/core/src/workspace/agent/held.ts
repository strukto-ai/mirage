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

import { chunks } from '../../io/cooperative.ts'
import { checkMemory } from '../../io/memory.ts'
import { ByteSpool } from '../../io/spool.ts'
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
  const iterator = chunks(source)
  const held = new ByteSpool(READ_BYTES)
  let long = false
  try {
    for (;;) {
      const next = await iterator.next()
      if (next.done === true) return await held.read(0, held.size)
      const data = next.value
      if (held.size + data.byteLength > READ_BYTES) {
        long = true
        return (async function* () {
          try {
            yield* held.stream()
            await held.close()
            yield data
            yield* iterator
          } finally {
            await iterator.return?.()
          }
        })()
      }
      checkMemory(held.size + data.byteLength)
      await held.append(data)
    }
  } finally {
    if (!long) await iterator.return?.()
  }
}
