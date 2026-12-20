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

import { decode, encode, encodeInto, float, memory, text } from './namespace.ts'
import { engine, instance, type Item } from './shell.ts'

/**
 * A mount view's terms on reading its store: the prefix (null for a store
 * read raw), whether the mount still owns it, the nested mounts' prefixes,
 * whether the store is unverified, and whether the listing gate is asked.
 * Mirrors Python's Terms.
 */
export type Terms = readonly [string | null, boolean, readonly string[], boolean, boolean]
/**
 * The listing gate's answers so far: each folder, the stamp of the listing
 * it was asked about, and whether that listing may serve. Mirrors Python's
 * Served.
 */
export type Served = (readonly [string, number, boolean])[]
/**
 * A read's answer: a Stored, then the row, children or rows (ROW), the
 * folder and version to ask the gate about (ASK), or nothing. Mirrors
 * Python's StoredRow.
 */
export type StoredRow<T> =
  | readonly [typeof Stored.PASS | typeof Stored.ABSENT | typeof Stored.OVER, null]
  | readonly [typeof Stored.ROW, T]
  | readonly [typeof Stored.ASK, readonly [string, string | null, number]]

/** The terms of a store read raw: every key owned, every listing served. */
export const RAW: Terms = [null, true, [], false, false]

/** What a store's listings answer a read with. Mirrors Python's Stored. */
export const Stored = { PASS: 0, ROW: 1, ABSENT: 2, ASK: 3, OVER: 4 } as const

/**
 * A listing as `listDir` answers it: 0 for none held, 1 for one past its
 * expiry, else 2 with its children, version, partial and window. Mirrors
 * Python's ListedRow.
 */
export type ListedRow = readonly [number, string[] | null, string | null, boolean, boolean]

function call(op: string, args: readonly Item[]): Item {
  return engine('ram_index', op, args)
}

const stores = new FinalizationRegistry<number>((handle) => {
  call('drop', [handle])
})

// A dedicated read's arguments are written, and its reply read, in the
// instance's memory: numbers little endian, a text as its `u32` length and
// its bytes, a missing text as the length `u32::MAX`.
const NONE = 0xffffffff
const decoder = new TextDecoder()
let cursor = 0
let bytes: Uint8Array = new Uint8Array()
let words = new DataView(new ArrayBuffer(0))

function room(held: string | null): number {
  return 4 + 3 * (held?.length ?? 0)
}

function termsRoom([prefix, , nested]: Terms, served: Served): number {
  let size = 9 + room(prefix)
  for (const held of nested) size += room(held)
  for (const [folder] of served) size += 9 + room(folder)
  return size
}

/** Take `size` bytes of the args buffer to write a read's arguments into: where they start. */
function begin(size: number): number {
  const wasm = instance()
  cursor = wasm.mirage_rs_args(size)
  bytes = memory(wasm)
  words = new DataView(wasm.memory.buffer)
  return cursor
}

function putByte(value: number): void {
  bytes[cursor++] = value
}

function putWord(value: number): void {
  words.setUint32(cursor, value, true)
  cursor += 4
}

function putText(held: string | null): void {
  if (held === null) {
    putWord(NONE)
    return
  }
  const len = encodeInto(held, bytes, cursor + 4)
  words.setUint32(cursor, len, true)
  cursor += 4 + len
}

function putTerms([prefix, owned, nested, unverified, gated]: Terms, served: Served): void {
  putText(prefix)
  putByte((owned ? 1 : 0) | (unverified ? 2 : 0) | (gated ? 4 : 0))
  putWord(nested.length)
  for (const held of nested) putText(held)
  putWord(served.length)
  for (const [folder, stamp, serves] of served) {
    putText(folder)
    putTime(stamp)
    putByte(serves ? 1 : 0)
  }
}

function putTime(now: number): void {
  words.setFloat64(cursor, now, true)
  cursor += 8
}

/** Read from the reply a dedicated read of store `handle` laid out, `size` bytes long. */
function reply(size: number, handle: number): void {
  if (size === -2) throw new Error(`no index ${String(handle)}`)
  if (size < 0) throw new Error(`the index refused its arguments (${String(size)})`)
  const wasm = instance()
  cursor = wasm.mirage_rs_ram_index_reply()
  bytes = memory(wasm)
  words = new DataView(wasm.memory.buffer)
}

function takeByte(): number {
  return bytes[cursor++] ?? 0
}

function takeWord(): number {
  const value = words.getUint32(cursor, true)
  cursor += 4
  return value
}

function takeText(): string | null {
  const len = takeWord()
  if (len === NONE) return null
  const out = decode(bytes.slice(cursor, cursor + len))
  cursor += len
  return out
}

// Keys as the engine's lay_keys writes them: all ASCII ones decoded at once
// and cut at their ends, the rest each on its own.
function takeKeys(): string[] {
  const ascii = takeByte() === 1
  const count = takeWord()
  const ends = cursor
  const base = ends + 4 * count
  const total = count === 0 ? 0 : words.getUint32(ends + 4 * (count - 1), true)
  const all = ascii ? decoder.decode(bytes.subarray(base, base + total)) : ''
  const keys: string[] = []
  let start = 0
  for (let at = 0; at < count; at++) {
    const end = words.getUint32(ends + 4 * at, true)
    keys.push(ascii ? all.slice(start, end) : decode(bytes.slice(base + start, base + end)))
    start = end
  }
  cursor = base + total
  return keys
}

function takeAsk(): readonly [typeof Stored.ASK, readonly [string, string | null, number]] {
  const folder = takeText() ?? ''
  const version = takeText()
  const stamp = words.getFloat64(cursor, true)
  cursor += 8
  return [Stored.ASK, [folder, version, stamp]]
}

/**
 * The in-memory index mirage-rs keeps (`RAMIndex` in mirage-rs), its rows
 * this host's own objects, kept here by the slot the Rust store names each
 * by; freed when it is collected. Mirrors Python's RAMIndex in `mirage._rs`.
 */
export class RAMIndex<R> {
  private readonly handle: number
  private readonly rows: (R | undefined)[] = []
  private readonly free: number[] = []
  // One bounded decode per store. Rust checks expiry, ownership and the
  // listing stamp before it can be used, and callers get their own array.
  private decoded: { stamp: bigint; keys: string[] } | undefined

  // `rows`: the most rows held before a write sheds the folders used longest
  // ago; null for no bound.
  constructor(
    readonly ttl: number,
    rows: number | null = null,
  ) {
    this.handle = call('new', [float(ttl), rows]) as number
    stores.register(this, this.handle)
  }

  private keep(row: R): number {
    const slot = this.free.pop() ?? this.rows.length
    this.rows[slot] = row
    return slot
  }

  private release(slots: Item): void {
    for (const slot of slots as readonly number[]) {
      this.rows[slot] = undefined
      this.free.push(slot)
    }
  }

  private ask(op: string, args: readonly Item[]): Item {
    return call(op, [this.handle, ...args])
  }

  private change(op: string, args: readonly Item[]): void {
    this.release(this.ask(op, args))
  }

  /**
   * Ask `op` of a write that hands the store the rows at `slots`: a write
   * that throws before the store takes them gives the slots back.
   */
  private write(op: string, args: readonly Item[], slots: readonly number[]): Item {
    try {
      return this.ask(op, args)
    } catch (error) {
      this.release(slots)
      throw error
    }
  }

  private rowItems(rows: readonly (readonly [string, R, boolean])[], slots: number[]): Item[] {
    return rows.map(([name, row, dir]) => {
      const slot = this.keep(row)
      slots.push(slot)
      return [encode(name), slot, dir]
    })
  }

  seed(
    entries: readonly (readonly [string, R, boolean])[],
    children: readonly (readonly [string, readonly string[]])[],
    expiresAt: number,
    version: string | null,
  ): void {
    const folders = children.map(([folder, keys]) => [encode(folder), keys.map(encode)])
    const slots: number[] = []
    const rows = this.rowItems(entries, slots)
    this.release(
      this.write(
        'seed',
        [rows, folders, float(expiresAt), version === null ? null : encode(version)],
        slots,
      ),
    )
  }

  /** The row held at `key`, read where the key's bytes are written. */
  get(key: string): R | undefined {
    const wasm = instance()
    const at = wasm.mirage_rs_args(3 * key.length)
    const used = encodeInto(key, memory(wasm), at)
    const slot = wasm.mirage_rs_ram_index_get(this.handle, used)
    if (slot === -2) throw new Error(`no index ${String(this.handle)}`)
    return slot < 0 ? undefined : this.rows[slot]
  }

  entries(): Map<string, R> {
    const out = new Map<string, R>()
    for (const pair of this.ask('entries', []) as readonly (readonly Item[])[]) {
      const row = this.rows[pair[1] as number]
      if (row !== undefined) out.set(text(pair[0] ?? null), row)
    }
    return out
  }

  /** The rows held at `keys` a mount's view owns, by key in the order of `keys`. */
  getMany(
    keys: readonly string[],
    prefix: string | null,
    owned: boolean,
    nested: readonly string[],
  ): Map<string, R> {
    let size = 9 + room(prefix)
    for (const key of keys) size += room(key)
    for (const held of nested) size += room(held)
    const at = begin(size)
    putWord(keys.length)
    for (const key of keys) putText(key)
    putText(prefix)
    putByte(owned ? 1 : 0)
    putWord(nested.length)
    for (const held of nested) putText(held)
    reply(instance().mirage_rs_ram_index_rows(this.handle, cursor - at), this.handle)
    const out = new Map<string, R>()
    for (const key of keys) {
      const row = this.rows[takeWord()]
      if (row !== undefined) out.set(key, row)
    }
    return out
  }

  put(key: string, row: R, dir: boolean): void {
    const held = encode(key)
    const slot = this.keep(row)
    this.release(this.write('put', [held, slot, dir], [slot]))
  }

  addEntry(key: string, row: R, dir: boolean, expiredAt: number | null, now: number): void {
    const held = encode(key)
    const slot = this.keep(row)
    this.release(this.write('add_entry', [held, slot, dir, float(expiredAt), float(now)], [slot]))
  }

  /** Replace a row that is there: false when none is. */
  replace(key: string, row: R, dir: boolean): boolean {
    const held = encode(key)
    const slot = this.keep(row)
    const [replaced, released] = this.write('replace', [held, slot, dir], [slot]) as readonly Item[]
    this.release(released ?? [])
    return replaced === true
  }

  listDir(key: string, child: string | null, now: number): ListedRow {
    const at = begin(8 + room(key) + room(child))
    putText(key)
    putText(child)
    putTime(now)
    reply(instance().mirage_rs_ram_index_list(this.handle, cursor - at), this.handle)
    const status = takeByte()
    if (status !== 2) return [status, null, null, false, false]
    const flags = takeByte()
    const version = takeText()
    return [2, takeKeys(), version, (flags & 1) !== 0, (flags & 2) !== 0]
  }

  /** The one listing write: the children a complete listing no longer names, null for a retired `refill` token. */
  setDir(
    key: string,
    rows: readonly (readonly [string, R, boolean])[],
    expiredAt: number | null,
    partial: boolean,
    evict: boolean,
    excluded: readonly string[],
    version: string | null,
    refill: string | null,
    now: number,
  ): (readonly [string, boolean])[] | null {
    let size = 25 + room(key) + room(version) + room(refill)
    for (const path of excluded) size += room(path)
    for (const [name] of rows) size += room(name) + 5
    const at = begin(size)
    putText(key)
    putByte((expiredAt === null ? 0 : 1) | (partial ? 2 : 0) | (evict ? 4 : 0))
    putTime(expiredAt ?? 0)
    putTime(now)
    putText(version)
    putText(refill)
    putWord(excluded.length)
    for (const path of excluded) putText(path)
    putWord(rows.length)
    const slots: number[] = []
    try {
      for (const [name, row, directory] of rows) {
        putText(name)
        const slot = this.keep(row)
        slots.push(slot)
        putWord(slot)
        putByte(directory ? 1 : 0)
      }
      reply(instance().mirage_rs_ram_index_set_dir(this.handle, cursor - at), this.handle)
    } catch (error) {
      this.release(slots)
      throw error
    }
    const count = takeWord()
    for (let i = 0; i < count; i++) {
      const slot = takeWord()
      this.rows[slot] = undefined
      this.free.push(slot)
    }
    if (takeByte() === 0) return null
    return takeKeys().map((path) => [path, takeByte() === 1] as const)
  }

  refillToken(): number {
    return this.ask('refill_token', []) as number
  }

  invalidateMissing(paths: readonly string[], now: number): boolean {
    let size = 12
    for (const path of paths) size += room(path)
    const at = begin(size)
    putTime(now)
    putWord(paths.length)
    for (const path of paths) putText(path)
    reply(instance().mirage_rs_ram_index_observe(this.handle, cursor - at), this.handle)
    return takeByte() === 1
  }

  invalidateEntry(key: string): void {
    this.change('invalidate_entry', [encode(key)])
  }

  invalidateDir(key: string): void {
    this.change('invalidate_dir', [encode(key)])
  }

  invalidatePrefix(key: string, excluded: readonly string[], remember: boolean): void {
    this.change('invalidate_prefix', [encode(key), excluded.map(encode), remember])
  }

  holdsSubtree(key: string): boolean {
    return this.ask('holds_subtree', [encode(key)]) === true
  }

  invalidate(now: number): void {
    this.ask('invalidate', [float(now)])
  }

  clear(): void {
    this.ask('clear', [])
    this.rows.length = 0
    this.free.length = 0
    this.decoded = undefined
  }

  /** A stat the stored listings answer under a view's terms. */
  storedStat(key: string, terms: Terms, served: Served, now: number): StoredRow<R> {
    const at = begin(8 + room(key) + termsRoom(terms, served))
    putText(key)
    putTerms(terms, served)
    putTime(now)
    reply(instance().mirage_rs_ram_index_stat(this.handle, cursor - at), this.handle)
    const tag = takeByte()
    if (tag === Stored.ROW) {
      const row = this.rows[takeWord()]
      return row === undefined ? [Stored.PASS, null] : [Stored.ROW, row]
    }
    if (tag === Stored.ABSENT) return [Stored.ABSENT, null]
    return tag === Stored.ASK ? takeAsk() : [Stored.PASS, null]
  }

  /** A directory's listing under a view's terms. */
  storedListing(
    key: string,
    glob: boolean,
    terms: Terms,
    served: Served,
    now: number,
  ): StoredRow<string[]> {
    const at = begin(17 + room(key) + termsRoom(terms, served))
    putText(key)
    putByte(glob ? 1 : 0)
    putTerms(terms, served)
    putTime(now)
    const held = this.decoded
    words.setBigUint64(cursor, held?.stamp ?? 0n, true)
    cursor += 8
    const size = instance().mirage_rs_ram_index_listing(this.handle, cursor - at)
    reply(size, this.handle)
    const tag = takeByte()
    if (tag !== Stored.ROW) return tag === Stored.ASK ? takeAsk() : [Stored.PASS, null]
    const stamp = words.getBigUint64(cursor, true)
    cursor += 8
    if (held?.stamp === stamp) return [Stored.ROW, held.keys.slice()]
    const keys = takeKeys()
    if (stamp !== 0n && size <= 32768 && keys.length <= 1024)
      this.decoded = { stamp, keys: keys.slice() }
    return [Stored.ROW, keys]
  }

  /** Every entry below a directory under a view's terms, by its path below it. */
  storedTree(
    key: string,
    terms: Terms,
    served: Served,
    now: number,
    limit?: number,
    level = false,
  ): StoredRow<Map<string, R>> {
    const at = begin(13 + room(key) + termsRoom(terms, served))
    putText(key)
    putTerms(terms, served)
    putTime(now)
    putWord(limit === undefined ? NONE : Math.min(limit, NONE))
    putByte(level ? 1 : 0)
    reply(instance().mirage_rs_ram_index_tree(this.handle, cursor - at), this.handle)
    const tag = takeByte()
    if (tag === Stored.OVER) return [Stored.OVER, null]
    if (tag !== Stored.ROW) return tag === Stored.ASK ? takeAsk() : [Stored.PASS, null]
    const out = new Map<string, R>()
    for (const relative of takeKeys()) {
      const row = this.rows[takeWord()]
      if (row !== undefined) out.set(relative, row)
    }
    return [Stored.ROW, out]
  }
}
