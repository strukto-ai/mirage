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

import type { Item } from './codec.ts'
import type { ShellExports } from './shell_module.ts'

// The most UTF-16 units one String.fromCharCode call is handed: applied to
// a typed array, which spreading would walk through its iterator.
const CHUNK = 4096

// Text crosses as UTF-8, a lone surrogate written as its own three bytes
// (Python's `surrogatepass`), so a string arrives whole: `out` takes the
// bytes from `at`, room for three per unit; the count written.
export function encodeInto(text: string, out: Uint8Array, at: number): number {
  let used = at
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i)
    if (code < 0x80) {
      out[used++] = code
      continue
    }
    const low = text.charCodeAt(i + 1)
    if (code >= 0xd800 && code <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
      code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00)
      i++
      out[used++] = 0xf0 | (code >> 18)
      out[used++] = 0x80 | ((code >> 12) & 0x3f)
    } else if (code < 0x800) {
      out[used++] = 0xc0 | (code >> 6)
      out[used++] = 0x80 | (code & 0x3f)
      continue
    } else {
      out[used++] = 0xe0 | (code >> 12)
    }
    out[used++] = 0x80 | ((code >> 6) & 0x3f)
    out[used++] = 0x80 | (code & 0x3f)
  }
  return used - at
}

// Text for the engine: as itself where it holds no surrogate, which the
// engine's codec writes as UTF-8 with nothing allocated; as its bytes where
// a surrogate might stand alone, which the codec would not keep.
export function encode(text: string): Item {
  for (let i = 0; i < text.length; i++) {
    if ((text.charCodeAt(i) & 0xf800) !== 0xd800) continue
    const out = new Uint8Array(3 * text.length)
    return out.subarray(0, encodeInto(text, out, 0))
  }
  return text
}

// The inverse of `encodeInto`: a surrogate's three bytes read back as it.
export function decode(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  const units = new Uint16Array(bytes.length)
  let used = 0
  for (let i = 0; i < bytes.length;) {
    const lead = bytes[i] ?? 0
    const width = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
    let code = width === 1 ? lead : lead & (0x7f >> width)
    for (let next = i + 1; next < i + width; next++)
      code = (code << 6) | ((bytes[next] ?? 0) & 0x3f)
    i += width
    if (code < 0x10000) {
      units[used++] = code
      continue
    }
    code -= 0x10000
    units[used++] = 0xd800 | (code >> 10)
    units[used++] = 0xdc00 | (code & 0x3ff)
  }
  let out = ''
  for (let at = 0; at < used; at += CHUNK)
    out += String.fromCharCode.apply(
      null,
      units.subarray(at, Math.min(at + CHUNK, used)) as unknown as number[],
    )
  return out
}

// Text from the engine: a string where it is UTF-8, its bytes where it
// holds a lone surrogate.
export function text(item: Item): string {
  return typeof item === 'string' ? item : decode(item as Uint8Array)
}

/** Shared wire format for the direct namespace and index requests.
 * Each handle reuses its own cursor. A call can grow linear memory, so
 * every new argument or reply position also checks the two views. */
export class WireCursor {
  static readonly NONE = 0xffffffff
  bytes = new Uint8Array()
  words = new DataView(this.bytes.buffer)
  pos = 0
  private start = 0

  /** A length word and at most three UTF-8 bytes per UTF-16 unit. */
  static room(text: string | null): number {
    return 4 + 3 * (text?.length ?? 0)
  }

  begin(wasm: ShellExports, size: number): void {
    this.reset(wasm, wasm.mirage_rs_args(size))
  }

  reset(wasm: ShellExports, at: number): void {
    if (this.bytes.buffer !== wasm.memory.buffer) {
      this.bytes = new Uint8Array(wasm.memory.buffer)
      this.words = new DataView(this.bytes.buffer)
    }
    this.start = at
    this.pos = at
  }

  get used(): number {
    return this.pos - this.start
  }

  putWord(value: number): void {
    this.words.setUint32(this.pos, value, true)
    this.pos += 4
  }

  putByte(value: number): void {
    this.bytes[this.pos++] = value
  }

  putFloat(value: number): void {
    this.words.setFloat64(this.pos, value, true)
    this.pos += 8
  }

  putText(value: string | null): void {
    if (value === null) {
      this.putWord(WireCursor.NONE)
      return
    }
    const length = encodeInto(value, this.bytes, this.pos + 4)
    this.putWord(length)
    this.pos += length
  }

  takeByte(): number {
    return this.bytes[this.pos++] ?? 0
  }

  takeWord(): number {
    const value = this.words.getUint32(this.pos, true)
    this.pos += 4
    return value
  }

  takeFloat(): number {
    const value = this.words.getFloat64(this.pos, true)
    this.pos += 8
    return value
  }

  takeText(length = this.takeWord()): string {
    const start = this.pos
    this.pos += length
    return decode(this.bytes.subarray(start, this.pos))
  }

  takeNullableText(): string | null {
    const length = this.takeWord()
    return length === WireCursor.NONE ? null : this.takeText(length)
  }
}

export function float(value: number | null): Item {
  if (value === null) return null
  const out = new Uint8Array(8)
  new DataView(out.buffer).setFloat64(0, value, true)
  return out
}
