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

import { decodeText, encodeText } from '../../shell/bytes.ts'

const encoder = new TextEncoder()

/**
 * One item of the engine's layout (`rust/mirage-rs/src/workspace/executor/codec.rs`): text is shell
 * text, a `number` an integer that fits a float, a `bigint` one read exactly,
 * a `Uint8Array` raw bytes.
 */
export type Item =
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | readonly Item[]
  | ReadonlyMap<Item, Item>

// A lone surrogate stands for a byte, which only `encodeText` writes.
export const SURROGATE = /[\uD800-\uDFFF]/

/** A reusable request buffer for one engine instance. Its tagged shell
 * items use a different encoding from the filesystem's direct calls. */
export class ItemWriter {
  // A short ASCII string can be copied without allocating its own buffer.
  private static readonly SHORT_TEXT = 64
  private buffer = new Uint8Array(4096)
  private view = new DataView(this.buffer.buffer)
  private used = 0

  encode(item: Item): Uint8Array {
    this.used = 0
    this.encodeItem(item)
    return this.buffer.subarray(0, this.used)
  }

  get capacity(): number {
    return this.buffer.byteLength
  }

  private room(len: number): void {
    if (this.used + len <= this.buffer.length) return
    const grown = new Uint8Array(Math.max(this.buffer.length * 2, this.used + len))
    grown.set(this.buffer.subarray(0, this.used))
    this.buffer = grown
    this.view = new DataView(this.buffer.buffer)
  }

  private putWord(tag: number, value: number): void {
    this.room(5)
    this.buffer[this.used] = tag
    this.view.setUint32(this.used + 1, value, true)
    this.used += 5
  }

  private putWide(tag: number, value: bigint): void {
    this.room(9)
    this.buffer[this.used] = tag
    this.view.setBigInt64(this.used + 1, value, true)
    this.used += 9
  }

  /** A safe integer as the engine's int, its two halves written as they are. */
  private putInt(value: number): void {
    this.room(9)
    const high = Math.floor(value / 0x100000000)
    this.buffer[this.used] = 3
    this.view.setUint32(this.used + 1, value - high * 0x100000000, true)
    this.view.setInt32(this.used + 5, high, true)
    this.used += 9
  }

  /** A short ASCII string's units as its bytes; false, writing nothing, for any other. */
  private putAscii(text: string): boolean {
    const len = text.length
    if (len > ItemWriter.SHORT_TEXT) return false
    this.room(5 + len)
    const start = this.used + 5
    for (let index = 0; index < len; index++) {
      const unit = text.charCodeAt(index)
      if (unit > 0x7f) return false
      this.buffer[start + index] = unit
    }
    this.buffer[this.used] = 4
    this.view.setUint32(this.used + 1, len, true)
    this.used = start + len
    return true
  }

  private putBytes(tag: number, bytes: Uint8Array): void {
    this.putWord(tag, bytes.byteLength)
    this.room(bytes.byteLength)
    this.buffer.set(bytes, this.used)
    this.used += bytes.byteLength
  }

  private encodeItem(item: Item): void {
    if (item === null) {
      this.room(1)
      this.buffer[this.used++] = 0
    } else if (typeof item === 'boolean') {
      this.room(1)
      this.buffer[this.used++] = item ? 2 : 1
    } else if (typeof item === 'number') {
      const whole = Math.trunc(item)
      if (Number.isSafeInteger(whole)) this.putInt(whole)
      else this.putWide(3, BigInt(whole))
    } else if (typeof item === 'bigint') {
      this.putWide(7, item)
    } else if (typeof item === 'string') {
      if (!this.putAscii(item)) {
        this.putBytes(4, SURROGATE.test(item) ? encodeText(item) : encoder.encode(item))
      }
    } else if (item instanceof Uint8Array) {
      this.putBytes(8, item)
    } else if (item instanceof Map) {
      this.putWord(6, item.size)
      for (const [key, value] of item as ReadonlyMap<Item, Item>) {
        this.encodeItem(key)
        this.encodeItem(value)
      }
    } else {
      const items = item as readonly Item[]
      this.putWord(5, items.length)
      for (const element of items) this.encodeItem(element)
    }
  }
}

export function decodeItem(bytes: Uint8Array, view: DataView, at: { pos: number }): Item {
  const tag = bytes[at.pos++]
  switch (tag) {
    case 0:
      return null
    case 1:
      return false
    case 2:
      return true
    case 3: {
      const value = view.getInt32(at.pos + 4, true) * 0x100000000 + view.getUint32(at.pos, true)
      at.pos += 8
      return value
    }
    case 4:
    case 8: {
      const len = view.getUint32(at.pos, true)
      at.pos += 4
      const body = bytes.subarray(at.pos, (at.pos += len))
      return tag === 4 ? decodeText(body) : body.slice()
    }
    case 5: {
      const count = view.getUint32(at.pos, true)
      at.pos += 4
      const items: Item[] = []
      for (let index = 0; index < count; index++) items.push(decodeItem(bytes, view, at))
      return items
    }
    case 6: {
      const count = view.getUint32(at.pos, true)
      at.pos += 4
      const map = new Map<Item, Item>()
      for (let index = 0; index < count; index++) {
        const key = decodeItem(bytes, view, at)
        map.set(key, decodeItem(bytes, view, at))
      }
      return map
    }
    case 7: {
      const value = view.getBigInt64(at.pos, true)
      at.pos += 8
      return value
    }
    default:
      throw new Error(`the engine replied with tag ${String(tag)}`)
  }
}
