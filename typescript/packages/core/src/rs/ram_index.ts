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

import { decode, encode, encodeInto, float, text, WireCursor } from './namespace.ts'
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

const decoder = new TextDecoder()

function termsRoom([prefix, , nested]: Terms, served: Served): number {
  let size = 9 + WireCursor.room(prefix)
  for (const held of nested) size += WireCursor.room(held)
  for (const [folder] of served) size += 9 + WireCursor.room(folder)
  return size
}

/**
 * The in-memory index mirage-rs keeps (`RAMIndex` in mirage-rs), its rows
 * this host's own objects, kept here by the slot the Rust store names each
 * by; freed when it is collected. Mirrors Python's RAMIndex in `mirage._rs`.
 */
export class RAMIndex<R> {
  private readonly handle: number
  private readonly io = new WireCursor()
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

  private putTerms([prefix, owned, nested, unverified, gated]: Terms, served: Served): void {
    this.io.putText(prefix)
    this.io.putByte((owned ? 1 : 0) | (unverified ? 2 : 0) | (gated ? 4 : 0))
    this.io.putWord(nested.length)
    for (const held of nested) this.io.putText(held)
    this.io.putWord(served.length)
    for (const [folder, stamp, serves] of served) {
      this.io.putText(folder)
      this.io.putFloat(stamp)
      this.io.putByte(serves ? 1 : 0)
    }
  }

  /** Read from the reply a dedicated read of this store laid out, `size` bytes long. */
  private reply(size: number): void {
    if (size === -2) throw new Error(`no index ${String(this.handle)}`)
    if (size < 0) throw new Error(`the index refused its arguments (${String(size)})`)
    const wasm = instance()
    this.io.reset(wasm, wasm.mirage_rs_ram_index_reply())
  }

  // Keys as the engine's lay_keys writes them: all ASCII ones decoded at once
  // and cut at their ends, the rest each on its own.
  private takeKeys(): string[] {
    const ascii = this.io.takeByte() === 1
    const count = this.io.takeWord()
    const { bytes, words } = this.io
    const ends = this.io.pos
    const base = ends + 4 * count
    const total = count === 0 ? 0 : words.getUint32(ends + 4 * (count - 1), true)
    const all = ascii ? decoder.decode(bytes.subarray(base, base + total)) : ''
    const keys: string[] = []
    let start = 0
    for (let at = 0; at < count; at++) {
      const end = words.getUint32(ends + 4 * at, true)
      keys.push(ascii ? all.slice(start, end) : decode(bytes.subarray(base + start, base + end)))
      start = end
    }
    this.io.pos = base + total
    return keys
  }

  private takeAsk(): readonly [typeof Stored.ASK, readonly [string, string | null, number]] {
    const folder = this.io.takeNullableText() ?? ''
    const version = this.io.takeNullableText()
    const stamp = this.io.takeFloat()
    return [Stored.ASK, [folder, version, stamp]]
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
    const io = this.io
    io.begin(wasm, 3 * key.length)
    const used = encodeInto(key, io.bytes, io.pos)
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
    let size = 9 + WireCursor.room(prefix)
    for (const key of keys) size += WireCursor.room(key)
    for (const held of nested) size += WireCursor.room(held)
    const wasm = instance()
    const io = this.io
    io.begin(wasm, size)
    io.putWord(keys.length)
    for (const key of keys) io.putText(key)
    io.putText(prefix)
    io.putByte(owned ? 1 : 0)
    io.putWord(nested.length)
    for (const held of nested) io.putText(held)
    this.reply(wasm.mirage_rs_ram_index_rows(this.handle, io.used))
    const out = new Map<string, R>()
    for (const key of keys) {
      const row = this.rows[io.takeWord()]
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
    const wasm = instance()
    const io = this.io
    io.begin(wasm, 8 + WireCursor.room(key) + WireCursor.room(child))
    io.putText(key)
    io.putText(child)
    io.putFloat(now)
    this.reply(wasm.mirage_rs_ram_index_list(this.handle, io.used))
    const status = io.takeByte()
    if (status !== 2) return [status, null, null, false, false]
    const flags = io.takeByte()
    const version = io.takeNullableText()
    return [2, this.takeKeys(), version, (flags & 1) !== 0, (flags & 2) !== 0]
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
    let size = 25 + WireCursor.room(key) + WireCursor.room(version) + WireCursor.room(refill)
    for (const path of excluded) size += WireCursor.room(path)
    for (const [name] of rows) size += WireCursor.room(name) + 5
    const wasm = instance()
    const io = this.io
    io.begin(wasm, size)
    io.putText(key)
    io.putByte((expiredAt === null ? 0 : 1) | (partial ? 2 : 0) | (evict ? 4 : 0))
    io.putFloat(expiredAt ?? 0)
    io.putFloat(now)
    io.putText(version)
    io.putText(refill)
    io.putWord(excluded.length)
    for (const path of excluded) io.putText(path)
    io.putWord(rows.length)
    const slots: number[] = []
    try {
      for (const [name, row, directory] of rows) {
        io.putText(name)
        const slot = this.keep(row)
        slots.push(slot)
        io.putWord(slot)
        io.putByte(directory ? 1 : 0)
      }
      this.reply(wasm.mirage_rs_ram_index_set_dir(this.handle, io.used))
    } catch (error) {
      this.release(slots)
      throw error
    }
    const count = io.takeWord()
    for (let i = 0; i < count; i++) {
      const slot = io.takeWord()
      this.rows[slot] = undefined
      this.free.push(slot)
    }
    if (io.takeByte() === 0) return null
    return this.takeKeys().map((path) => [path, io.takeByte() === 1] as const)
  }

  refillToken(): number {
    return this.ask('refill_token', []) as number
  }

  invalidateMissing(paths: readonly string[], now: number): boolean {
    let size = 12
    for (const path of paths) size += WireCursor.room(path)
    const wasm = instance()
    const io = this.io
    io.begin(wasm, size)
    io.putFloat(now)
    io.putWord(paths.length)
    for (const path of paths) io.putText(path)
    this.reply(wasm.mirage_rs_ram_index_observe(this.handle, io.used))
    return io.takeByte() === 1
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
    const wasm = instance()
    const io = this.io
    io.begin(wasm, 8 + WireCursor.room(key) + termsRoom(terms, served))
    io.putText(key)
    this.putTerms(terms, served)
    io.putFloat(now)
    this.reply(wasm.mirage_rs_ram_index_stat(this.handle, io.used))
    const tag = io.takeByte()
    if (tag === Stored.ROW) {
      const row = this.rows[io.takeWord()]
      return row === undefined ? [Stored.PASS, null] : [Stored.ROW, row]
    }
    if (tag === Stored.ABSENT) return [Stored.ABSENT, null]
    return tag === Stored.ASK ? this.takeAsk() : [Stored.PASS, null]
  }

  /** A directory's listing under a view's terms. */
  storedListing(
    key: string,
    glob: boolean,
    terms: Terms,
    served: Served,
    now: number,
  ): StoredRow<string[]> {
    const wasm = instance()
    const io = this.io
    io.begin(wasm, 17 + WireCursor.room(key) + termsRoom(terms, served))
    io.putText(key)
    io.putByte(glob ? 1 : 0)
    this.putTerms(terms, served)
    io.putFloat(now)
    const held = this.decoded
    io.words.setBigUint64(io.pos, held?.stamp ?? 0n, true)
    io.pos += 8
    const size = wasm.mirage_rs_ram_index_listing(this.handle, io.used)
    this.reply(size)
    const tag = io.takeByte()
    if (tag !== Stored.ROW) return tag === Stored.ASK ? this.takeAsk() : [Stored.PASS, null]
    const stamp = io.words.getBigUint64(io.pos, true)
    io.pos += 8
    if (held?.stamp === stamp) return [Stored.ROW, held.keys.slice()]
    const keys = this.takeKeys()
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
    const wasm = instance()
    const io = this.io
    io.begin(wasm, 13 + WireCursor.room(key) + termsRoom(terms, served))
    io.putText(key)
    this.putTerms(terms, served)
    io.putFloat(now)
    io.putWord(limit === undefined ? WireCursor.NONE : Math.min(limit, WireCursor.NONE))
    io.putByte(level ? 1 : 0)
    this.reply(wasm.mirage_rs_ram_index_tree(this.handle, io.used))
    const tag = io.takeByte()
    if (tag === Stored.OVER) return [Stored.OVER, null]
    if (tag !== Stored.ROW) return tag === Stored.ASK ? this.takeAsk() : [Stored.PASS, null]
    const out = new Map<string, R>()
    for (const relative of this.takeKeys()) {
      const row = this.rows[io.takeWord()]
      if (row !== undefined) out.set(relative, row)
    }
    return [Stored.ROW, out]
  }
}
