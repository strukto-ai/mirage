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

import { engine, instance, type Exports, type Item } from './shell.ts'

/**
 * A node as mirage-rs's node table hands it over. Mirrors Python's NodeRow,
 * a tuple there.
 */
export interface NodeRow {
  readonly target: string | null
  readonly mtime: number | null
  readonly mode: number | null
  readonly uid: number | string | null
  readonly gid: number | string | null
  readonly atime: string | null
  readonly observedMtime: number | null
  readonly xattrs: readonly (readonly [string, Uint8Array])[]
}

/** What a change left of a node: unchanged, deleted (no row), or stored. Mirrors Python's Changed. */
export type Changed = readonly [boolean, NodeRow | null]

// The most UTF-16 units one String.fromCharCode call is handed: applied to
// a typed array, which spreading would walk through its iterator.
const CHUNK = 4096

// The flags word that opens a path's row in a batch read, one bit for each
// field set; RARE marks an owner, a group, an access time or an extended
// attribute, after which the owner, the group and the access time follow
// the target, and NODE a node at the path.
const TARGET = 1
const MTIME = 2
const MODE = 4
const OBSERVED_MTIME = 8
const RARE = 16
const NODE = 32
// The bytes of one row: flags, target length, mtime, observed mtime, mode.
const ROW = 32

// Text crosses as UTF-8, a lone surrogate written as its own three bytes
// (Python's `surrogatepass`), so a string arrives whole: `out` takes the
// bytes from `at`, room for three per unit; the count written.
function encodeInto(text: string, out: Uint8Array, at: number): number {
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
function encode(text: string): Item {
  for (let i = 0; i < text.length; i++) {
    if ((text.charCodeAt(i) & 0xf800) !== 0xd800) continue
    const out = new Uint8Array(3 * text.length)
    return out.subarray(0, encodeInto(text, out, 0))
  }
  return text
}

// The inverse of `encodeInto`: a surrogate's three bytes read back as it.
function decode(bytes: Uint8Array): string {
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
function text(item: Item): string {
  return typeof item === 'string' ? item : decode(item as Uint8Array)
}

// The instance's memory as bytes and as numbers, taken again once a call has
// grown it, which detaches the old buffer.
let heap = new Uint8Array()
let words = new DataView(heap.buffer)

function memory(wasm: Exports): Uint8Array {
  if (heap.buffer !== wasm.memory.buffer) {
    heap = new Uint8Array(wasm.memory.buffer)
    words = new DataView(wasm.memory.buffer)
  }
  return heap
}

function maybeText(item: Item): string | null {
  return item === null ? null : text(item)
}

function float(value: number | null): Item {
  if (value === null) return null
  const out = new Uint8Array(8)
  new DataView(out.buffer).setFloat64(0, value, true)
  return out
}

function readFloat(item: Item): number | null {
  if (item === null) return null
  const bytes = item as Uint8Array
  return new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true)
}

// An owner or group: a whole number as its id, one past the integers a
// number holds exactly as a bigint, refused past what an i64 holds as
// Python's binding refuses it; or a name.
function owner(value: number | string | null): Item {
  if (typeof value === 'string') return encode(value)
  if (value === null || Number.isSafeInteger(value)) return value
  if (Number.isInteger(value) && value >= -(2 ** 63) && value < 2 ** 63) return BigInt(value)
  throw new RangeError(`not an owner id an i64 holds: ${String(value)}`)
}

function readOwner(item: Item): number | string | null {
  return item === null || typeof item === 'number' ? item : text(item)
}

function row(item: Item): NodeRow {
  const [target, mtime, mode, uid, gid, atime, observed, xattrs] = item as readonly Item[]
  return {
    target: maybeText(target ?? null),
    mtime: readFloat(mtime ?? null),
    mode: (mode ?? null) as number | null,
    uid: readOwner(uid ?? null),
    gid: readOwner(gid ?? null),
    atime: maybeText(atime ?? null),
    observedMtime: readFloat(observed ?? null),
    xattrs: (xattrs as readonly (readonly Item[])[]).map(
      ([name, value]) => [text(name ?? null), value as Uint8Array] as const,
    ),
  }
}

function rowItem(meta: NodeRow): Item {
  return [
    meta.target === null ? null : encode(meta.target),
    float(meta.mtime),
    meta.mode,
    owner(meta.uid),
    owner(meta.gid),
    meta.atime === null ? null : encode(meta.atime),
    float(meta.observedMtime),
    meta.xattrs.map(([name, value]) => [encode(name), value]),
  ]
}

function changed(item: Item): Changed {
  const [done, held] = item as readonly Item[]
  return [done === true, held === null || held === undefined ? null : row(held)]
}

function texts(item: Item): string[] {
  return (item as readonly Item[]).map(text)
}

function call(op: string, args: readonly Item[]): Item {
  return engine('namespace', op, args)
}

const tables = new FinalizationRegistry<number>((handle) => {
  call('drop', [handle])
})

/**
 * The node table mirage-rs keeps (`Namespace` in mirage-rs), asked by the
 * workspace's namespace, which keeps its store; freed by `close`, or when
 * it is collected. Mirrors Python's Namespace in `mirage._rs`.
 */
export class Namespace {
  private readonly handle: number
  // How many nodes the table holds, asked again after a change.
  private held: number | null = 0
  private closed = false

  constructor() {
    this.handle = call('new', []) as number
    tables.register(this, this.handle, this)
  }

  /**
   * Free the table now, rather than when it is collected: the engine's
   * memory is no pressure the collector sees. Later calls throw.
   */
  close(): void {
    if (this.closed) return
    this.closed = true
    tables.unregister(this)
    call('drop', [this.handle])
  }

  private change(op: string, args: readonly Item[]): Item {
    this.held = null
    return call(op, [this.handle, ...args])
  }

  private ask(op: string, args: readonly Item[]): Item {
    return call(op, [this.handle, ...args])
  }

  load(entries: readonly (readonly [string, NodeRow])[], binFree: boolean, now: number): void {
    this.change('load', [
      entries.map(([path, meta]) => [encode(path), rowItem(meta)]),
      binFree,
      float(now),
    ])
  }

  mountAdded(prefix: string): void {
    this.change('mount_added', [encode(prefix)])
  }

  /** How many nodes the table holds. */
  get size(): number {
    this.held ??= this.ask('len', []) as number
    return this.held
  }

  /** Every path, in table order. */
  keys(): string[] {
    return texts(this.ask('paths', []))
  }

  storedNodes(): [string, NodeRow][] {
    return (this.ask('stored_nodes', []) as readonly (readonly Item[])[]).map(([path, meta]) => [
      text(path ?? null),
      row(meta ?? null),
    ])
  }

  symlinkTargets(): [string, string][] {
    return (this.ask('symlink_targets', []) as readonly (readonly Item[])[]).map(
      ([path, target]) => [text(path ?? null), text(target ?? null)],
    )
  }

  /**
   * Each path's node, or null, in one call, its extended attributes left
   * out (`xattrs` reads them, and a stat never shows them): the paths
   * written into the instance and the rows read where it laid them out,
   * which a tree read takes over one engine request per entry.
   */
  metaForEach(paths: readonly string[]): (NodeRow | null)[] {
    const wasm = instance()
    let room = 0
    for (const path of paths) room += 4 + 3 * path.length
    const at = wasm.mirage_rs_args(room)
    let bytes = memory(wasm)
    let used = at
    for (const path of paths) {
      const len = encodeInto(path, bytes, used + 4)
      words.setUint32(used, len, true)
      used += 4 + len
    }
    const size = wasm.mirage_rs_namespace_nodes(this.handle, paths.length, used - at)
    if (size < 0) throw new Error(`no namespace ${String(this.handle)}`)
    const reply = wasm.mirage_rs_namespace_reply()
    bytes = memory(wasm)
    let tail = reply + ROW * paths.length
    // A rare field after a row's target, as the engine's lay_owner and
    // lay_text write it: a tag, then an id or a text.
    const field = (): number | string | null => {
      const tag = bytes[tail]
      tail += 1
      if (tag === 1) {
        tail += 8
        return Number(words.getBigInt64(tail - 8, true))
      }
      if (tag !== 2) return null
      const end = tail + 4 + words.getUint32(tail, true)
      const value = decode(bytes.subarray(tail + 4, end))
      tail = end
      return value
    }
    return paths.map((_, index) => {
      const row = reply + ROW * index
      const flags = words.getUint32(row, true)
      if ((flags & NODE) === 0) return null
      const end = tail + words.getUint32(row + 4, true)
      const target = (flags & TARGET) !== 0 ? decode(bytes.subarray(tail, end)) : null
      tail = end
      const rare = (flags & RARE) !== 0
      const uid = rare ? field() : null
      const gid = rare ? field() : null
      const atime = rare ? field() : null
      return {
        target,
        mtime: (flags & MTIME) !== 0 ? words.getFloat64(row + 8, true) : null,
        mode: (flags & MODE) !== 0 ? words.getFloat64(row + 24, true) : null,
        uid,
        gid,
        atime: typeof atime === 'string' ? atime : null,
        observedMtime: (flags & OBSERVED_MTIME) !== 0 ? words.getFloat64(row + 16, true) : null,
        xattrs: [],
      }
    })
  }

  metaFor(path: string): NodeRow | null {
    return this.metaForEach([path])[0] ?? null
  }

  // The row holds the caller's own target string, which its store and link
  // map then share.
  symlink(link: string, target: string, mtime: number): NodeRow {
    return { ...row(this.change('symlink', [encode(link), encode(target), float(mtime)])), target }
  }

  setAttrs(
    path: string,
    mode: number | null,
    uid: number | string | null,
    gid: number | string | null,
    atime: string | null,
    mtime: number | null,
  ): NodeRow {
    return row(
      this.change('set_attrs', [
        encode(path),
        mode,
        owner(uid),
        owner(gid),
        atime === null ? null : encode(atime),
        float(mtime),
      ]),
    )
  }

  xattrs(path: string): [string, Uint8Array][] {
    return (this.ask('xattrs', [encode(path)]) as readonly (readonly Item[])[]).map(
      ([name, value]) => [text(name ?? null), value as Uint8Array],
    )
  }

  hasXattrs(path: string): boolean {
    return this.ask('has_xattrs', [encode(path)]) === true
  }

  setXattr(path: string, name: string, value: Uint8Array): NodeRow {
    return row(this.change('set_xattr', [encode(path), encode(name), value]))
  }

  removeXattr(path: string, name: string): Changed {
    return changed(this.change('remove_xattr', [encode(path), encode(name)]))
  }

  dropAttrs(path: string, fields: readonly string[]): Changed {
    const names = fields.map((field) => (field === 'observedMtime' ? 'observed_mtime' : field))
    return changed(this.change('drop_attrs', [encode(path), names]))
  }

  dropOverlay(path: string): boolean {
    return this.change('drop_overlay', [encode(path)]) === true
  }

  dropOverlaysUnder(roots: readonly string[], excluded: readonly string[]): string[] {
    return texts(this.change('drop_overlays_under', [roots.map(encode), excluded.map(encode)]))
  }

  clearTimes(path: string, observed: number | null, systemTime: boolean): Changed {
    return changed(this.change('clear_times', [encode(path), float(observed), systemTime]))
  }

  unlink(path: string): boolean {
    return this.change('unlink', [encode(path)]) === true
  }

  unlinkGlob(pattern: string, keep: Iterable<string>): string[] {
    return texts(this.change('unlink_glob', [encode(pattern), [...keep].map(encode)]))
  }

  rename(src: string, dst: string): NodeRow | null {
    const held = this.change('rename', [encode(src), encode(dst)])
    return held === null ? null : row(held)
  }

  renameUnder(src: string, dst: string, roots: readonly string[]): [string[], [string, NodeRow][]] {
    const [moved, landed] = this.change('rename_under', [
      encode(src),
      encode(dst),
      roots.map(encode),
    ]) as readonly Item[]
    return [
      texts(moved ?? []),
      (landed as readonly (readonly Item[])[]).map(([path, meta]) => [
        text(path ?? null),
        row(meta ?? null),
      ]),
    ]
  }

  purgeUnder(directory: string, keep: Iterable<string>, roots: readonly string[]): string[] {
    return texts(
      this.change('purge_under', [encode(directory), [...keep].map(encode), roots.map(encode)]),
    )
  }
}
