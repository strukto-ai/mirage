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
// A path operand's spellings for the walk: the path it rides, as typed,
// absolute with its dots kept, and whether the classifier refused it.
export type Spelling = readonly [string, string, string | null, boolean]
// What a refusal or a gate names: a kind and an argument, or a spelling.
export type Subject = readonly [number, number] | readonly [number, string]
export type WalkEventRow =
  | readonly [number]
  | readonly [number, string, number]
  | readonly [number, readonly Subject[]]
  | readonly [number, number, Subject]
  | readonly [number, number, string]

/** The dispatcher's op sets an op's name belongs to, as the walk reads them. Mirrors Python's WalkOps. */
export const WalkOps = {
  NO_FOLLOW: 1,
  HIDDEN_CREATE: 2,
  DESTINATION: 4,
  COPY: 8,
  FILE_CREATE: 16,
  ENTRY_CREATE: 32,
  DIRECTORY_OPEN: 64,
} as const

/** What the host does next, in the order the walk found it. Mirrors Python's WalkEvent. */
export const WalkEvent = {
  PROBE: 0,
  JUDGE: 1,
  REFUSE: 2,
  WALKED: 3,
  KEEP_FOLLOWING: 4,
  NO_FOLLOW: 5,
  FOLLOW: 7,
  FOLLOW_LATER: 8,
  FOLLOWED: 9,
  OPERANDS: 10,
} as const

/** The error a refusal raises. Mirrors Python's WalkRefusal. */
export const WalkRefusal = {
  ENOENT: 0,
  EACCES: 1,
  EISDIR: 2,
  ENOTDIR: 3,
  EINVAL: 4,
  EEXIST: 5,
  ELOOP: 6,
  DOT_ENOENT: 7,
  DOT_ENOTDIR: 8,
  WALK: 9,
} as const

/**
 * What the namespace sets on a stat row: the device, and only the other
 * fields it sets, the modified time as epoch seconds for the host to write
 * as its stamp. Mirrors the fields Python's binding hands back.
 */
export interface StatFields {
  dev: number
  name?: string
  mode?: number
  uid?: number | string
  gid?: number | string
  atime?: string
  modified?: number
  nlink?: number
}

/** A store's stat row as the namespace's answer reads it: whether it is a directory, whether it names itself `/` (a mount root), whether it carries a modified time, and its link count. */
export type HeldRow = readonly [boolean, boolean, boolean, number | null]

/** A row of a subtree read as the namespace's answer reads it: its path below the directory, whether it carries a modified time, its link count. */
export type TreeEntry = readonly [string, boolean, number | null]

/** How the dispatcher answers a stat. Mirrors Python's StatAnswer. */
export const StatAnswer = { MISSING: 0, CHECK: 1, MADE: 2, ROW: 3 } as const
export type StatAnswerRow =
  | readonly [typeof StatAnswer.MISSING]
  | readonly [typeof StatAnswer.CHECK, string[]]
  | readonly [typeof StatAnswer.MADE | typeof StatAnswer.ROW, StatFields]

/** What a store holds at a folder the namespace adds. Mirrors Python's Checked. */
export const Checked = { MISSING: 0, DIRECTORY: 1, OTHER: 2, UNCHECKED: 3 } as const

/** How a subject names an argument. Mirrors Python's SubjectKind. */
export const SubjectKind = { TYPED: 0, WALKED: 1, FOLLOWED: 2, TEXT: 3 } as const

// The argument a subject or a walked spelling is about; an operand by its
// position from zero.
export const WHICH_PATH = -1
export const WHICH_DST = -2

// The most UTF-16 units one String.fromCharCode call is handed: applied to
// a typed array, which spreading would walk through its iterator.
const CHUNK = 4096

// The two fixed-size records in shell-wasm/src/namespace.rs. Each starts
// with a flags word. Variable-length fields follow all records in the batch.
const NodeLayout = {
  BYTES: 32,
  TARGET: 1,
  MTIME: 2,
  MODE: 4,
  OBSERVED_MTIME: 8,
  RARE: 16, // owner, group, access time or extended attributes
  NODE: 32,
} as const

const PatchLayout = {
  BYTES: 32,
  NAME: 1,
  MODE: 2,
  MODIFIED: 4,
  NLINK: 8,
  UID: 16,
  GID: 32,
  ATIME: 64,
} as const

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

  begin(wasm: Exports, size: number): void {
    this.reset(wasm, wasm.mirage_rs_args(size))
  }

  reset(wasm: Exports, at: number): void {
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

function maybeText(item: Item): string | null {
  return item === null ? null : text(item)
}

export function float(value: number | null): Item {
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

function roomOf([held, raw, dotted]: Spelling): number {
  return 1 + WireCursor.room(held) + WireCursor.room(raw) + WireCursor.room(dotted)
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
 * workspace's namespace, which keeps its store; freed when it is collected.
 * Mirrors Python's Namespace in `mirage._rs`.
 */
export class Namespace {
  private readonly handle: number
  private readonly io = new WireCursor()
  // How many nodes the table holds, asked again after a change.
  private held: number | null = 0

  constructor() {
    this.handle = call('new', []) as number
    tables.register(this, this.handle)
  }

  private putSpelling([held, raw, dotted, refused]: Spelling): void {
    this.io.putText(held)
    this.io.putText(raw)
    this.io.putText(dotted)
    this.io.putByte(refused ? 1 : 0)
  }

  private takeWhich(): number {
    const held = this.io.words.getInt32(this.io.pos, true)
    this.io.pos += 4
    return held
  }

  private takeSubject(): Subject {
    const kind = this.io.takeByte()
    return kind === SubjectKind.TEXT ? [kind, this.io.takeText()] : [kind, this.takeWhich()]
  }

  // An owner or a group after a patch row, as the engine's lay_owner writes
  // it: 1 and an id, or 2 and a text.
  private takeOwner(tag = this.io.takeByte()): number | string {
    if (tag !== 1) return this.io.takeText()
    this.io.pos += 8
    return Number(this.io.words.getBigInt64(this.io.pos - 8, true))
  }

  /** Read fixed fields from the patch row and variable fields from its tail. */
  private takePatch(row: number, dev: number): StatFields {
    const flags = this.io.words.getUint32(row, true)
    const patch: StatFields = { dev }
    if ((flags & PatchLayout.MODE) !== 0) patch.mode = this.io.words.getFloat64(row + 8, true)
    if ((flags & PatchLayout.MODIFIED) !== 0)
      patch.modified = this.io.words.getFloat64(row + 16, true)
    if ((flags & PatchLayout.NLINK) !== 0) patch.nlink = this.io.words.getFloat64(row + 24, true)
    if ((flags & PatchLayout.NAME) !== 0) patch.name = this.io.takeText()
    if ((flags & PatchLayout.UID) !== 0) patch.uid = this.takeOwner()
    if ((flags & PatchLayout.GID) !== 0) patch.gid = this.takeOwner()
    if ((flags & PatchLayout.ATIME) !== 0) patch.atime = this.io.takeText()
    return patch
  }

  /** `count` patches laid out from `at`, their rows then their tails, each on `dev`. */
  private takePatches(at: number, count: number, dev: number): StatFields[] {
    this.io.pos = at + PatchLayout.BYTES * count
    const out: StatFields[] = []
    for (let index = 0; index < count; index++)
      out.push(this.takePatch(at + PatchLayout.BYTES * index, dev))
    return out
  }

  private putHidden(hidden: readonly number[]): void {
    this.io.putWord(hidden.length)
    for (const at of hidden) this.io.putWord(at)
  }

  /** The walk's events as the engine laid them out, each a tag byte and what it names. */
  private walkEvents(size: number): WalkEventRow[] {
    const end = this.io.pos + size
    const out: WalkEventRow[] = []
    while (this.io.pos < end) {
      const tag = this.io.takeByte()
      switch (tag) {
        case WalkEvent.PROBE: {
          const path = this.io.takeText()
          out.push([tag, path, this.io.takeWord()])
          break
        }
        case WalkEvent.JUDGE: {
          const count = this.io.takeByte()
          const named: Subject[] = []
          for (let index = 0; index < count; index++) named.push(this.takeSubject())
          out.push([tag, named])
          break
        }
        case WalkEvent.REFUSE: {
          const code = this.io.takeByte()
          out.push([tag, code, this.takeSubject()])
          break
        }
        case WalkEvent.WALKED:
        case WalkEvent.FOLLOWED: {
          const held = this.takeWhich()
          out.push([tag, held, this.io.takeText()])
          break
        }
        default:
          out.push([tag])
      }
    }
    return out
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

  /**
   * The walk of an op and, where it needs no probe, its follow, as event
   * rows; `vis` is the session's visibility in the policy stream's shape,
   * null for none, and `probed` the probes asked, each as
   * `[path, exists, isDir]`.
   */
  walk(
    classes: number,
    path: Spelling,
    dst: Spelling | null,
    operands: readonly Spelling[],
    nofollow: boolean,
    vis: string | null,
    probed: readonly (readonly [string, boolean, boolean])[],
  ): WalkEventRow[] {
    return this.walked(0, classes, path, dst, operands, nofollow, vis, probed, null)
  }

  /**
   * The follow a walk left for later, from where the walk left the op:
   * `walked` is `[path, dst, nofollow, noFollow]`, or null to walk the
   * other path arguments alone.
   */
  followLater(
    classes: number,
    path: Spelling,
    dst: Spelling | null,
    operands: readonly Spelling[],
    walked: readonly [string, string | null, boolean, boolean] | null,
    vis: string | null,
    probed: readonly (readonly [string, boolean, boolean])[],
  ): WalkEventRow[] {
    return this.walked(1, classes, path, dst, operands, false, vis, probed, walked)
  }

  // The walk's arguments written into the instance and its events read
  // where it laid them out, which an op takes over the engine's request.
  private walked(
    later: number,
    classes: number,
    path: Spelling,
    dst: Spelling | null,
    operands: readonly Spelling[],
    nofollow: boolean,
    vis: string | null,
    probed: readonly (readonly [string, boolean, boolean])[],
    walked: readonly [string, string | null, boolean, boolean] | null,
  ): WalkEventRow[] {
    const wasm = instance()
    let room =
      22 +
      WireCursor.room(vis) +
      probed.reduce((sum, [held]) => sum + 1 + WireCursor.room(held), 0) +
      roomOf(path) +
      operands.reduce((sum, operand) => sum + roomOf(operand), 0)
    if (dst !== null) room += roomOf(dst)
    if (walked !== null) room += 2 + WireCursor.room(walked[0]) + WireCursor.room(walked[1])
    const io = this.io
    io.begin(wasm, room)
    io.putWord(classes)
    io.putByte(nofollow ? 1 : 0)
    io.putText(vis)
    io.putWord(probed.length)
    for (const [held, exists, isDir] of probed) {
      io.putText(held)
      io.putByte((exists ? 1 : 0) | (isDir ? 2 : 0))
    }
    this.putSpelling(path)
    io.putByte(dst === null ? 0 : 1)
    if (dst !== null) this.putSpelling(dst)
    io.putWord(operands.length)
    for (const operand of operands) this.putSpelling(operand)
    if (later === 1) {
      io.putByte(walked === null ? 0 : 1)
      if (walked !== null) {
        io.putText(walked[0])
        io.putText(walked[1])
        io.putByte(walked[2] ? 1 : 0)
        io.putByte(walked[3] ? 1 : 0)
      }
    }
    const size = wasm.mirage_rs_namespace_walk(this.handle, later, io.used)
    if (size === -2) throw new Error(`no namespace ${String(this.handle)}`)
    if (size < 0) throw new Error(`the walk refused its arguments (${String(size)})`)
    const reply = wasm.mirage_rs_namespace_reply()
    io.reset(wasm, reply)
    return this.walkEvents(size)
  }

  /** Take `prefixes` as the mount table, in the registry's order. */
  setMounts(prefixes: readonly string[]): void {
    this.ask('set_mounts', [prefixes.map(encode)])
  }

  /** The device `path` is on; `hidden` names by place the mounts a callback keeps from the caller's session. */
  device(path: string, hidden: readonly number[]): number {
    return this.ask('device', [encode(path), [...hidden]]) as number
  }

  /** The name and link count of the directory `path` stats as where it exists only as namespace structure, or null. */
  namespaceStat(
    path: string,
    vis: string | null,
    hidden: readonly number[],
  ): [string, number] | null {
    const held = this.ask('namespace_stat', [
      encode(path),
      vis === null ? null : encode(vis),
      [...hidden],
    ]) as readonly Item[] | null
    return held === null ? null : [text(held[0] ?? null), held[1] as number]
  }

  /**
   * The stat of `path` as the dispatcher answers it, from its store's row
   * (null for a miss) and what the store holds at each folder asked so far
   * (`Checked` codes): a miss that stands, names to ask the store about, a
   * directory the namespace makes, or the row's patch.
   */
  statAnswer(
    path: string,
    vis: string | null,
    hidden: readonly number[],
    held: HeldRow | null,
    checked: readonly number[],
  ): StatAnswerRow {
    const wasm = instance()
    const io = this.io
    io.begin(
      wasm,
      25 + WireCursor.room(vis) + 4 * hidden.length + WireCursor.room(path) + checked.length,
    )
    io.putText(vis)
    this.putHidden(hidden)
    io.putText(path)
    if (held === null) {
      io.putByte(0)
      io.putFloat(0)
    } else {
      const [directory, root, dated, nlink] = held
      io.putByte(
        1 | (directory ? 2 : 0) | (root ? 4 : 0) | (dated ? 8 : 0) | (nlink === null ? 0 : 16),
      )
      io.putFloat(nlink ?? 0)
    }
    io.putWord(checked.length)
    for (const code of checked) io.putByte(code)
    const size = wasm.mirage_rs_namespace_stat(this.handle, io.used)
    if (size === -2) throw new Error(`no namespace ${String(this.handle)}`)
    if (size < 0) throw new Error(`the stat answer refused its arguments (${String(size)})`)
    const reply = wasm.mirage_rs_namespace_reply()
    io.reset(wasm, reply)
    const tag = io.takeByte()
    if (tag === StatAnswer.MISSING) return [StatAnswer.MISSING]
    if (tag === StatAnswer.CHECK) {
      const count = io.takeWord()
      const names: string[] = []
      for (let index = 0; index < count; index++) names.push(io.takeText())
      return [StatAnswer.CHECK, names]
    }
    const dev = io.takeFloat()
    const row = io.pos
    io.pos += PatchLayout.BYTES
    const patch = this.takePatch(row, dev)
    return [tag === StatAnswer.MADE ? StatAnswer.MADE : StatAnswer.ROW, patch]
  }

  /** What the dispatcher sets on each row of a subtree read of `path`, in order. */
  treeAnswer(
    path: string,
    vis: string | null,
    hidden: readonly number[],
    entries: readonly TreeEntry[],
  ): StatFields[] {
    const wasm = instance()
    let room = WireCursor.room(vis) + 4 + 4 * hidden.length + WireCursor.room(path)
    for (const [rel] of entries) room += 9 + WireCursor.room(rel)
    const io = this.io
    io.begin(wasm, room)
    io.putText(vis)
    this.putHidden(hidden)
    io.putText(path)
    for (const [rel, dated, nlink] of entries) {
      io.putText(rel)
      io.putByte((dated ? 1 : 0) | (nlink === null ? 0 : 2))
      io.putFloat(nlink ?? 0)
    }
    const size = wasm.mirage_rs_namespace_tree(this.handle, entries.length, io.used)
    if (size === -2) throw new Error(`no namespace ${String(this.handle)}`)
    if (size < 0) throw new Error(`the tree answer refused its arguments (${String(size)})`)
    const reply = wasm.mirage_rs_namespace_reply()
    io.reset(wasm, reply)
    return this.takePatches(reply + 8, entries.length, io.takeFloat())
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
    for (const path of paths) room += WireCursor.room(path)
    const io = this.io
    io.begin(wasm, room)
    for (const path of paths) io.putText(path)
    const size = wasm.mirage_rs_namespace_nodes(this.handle, paths.length, io.used)
    if (size < 0) throw new Error(`no namespace ${String(this.handle)}`)
    const reply = wasm.mirage_rs_namespace_reply()
    io.reset(wasm, reply + NodeLayout.BYTES * paths.length)
    const { words } = io
    // Optional metadata uses the same owner encoding as a stat patch,
    // with a zero tag for a missing field.
    const field = (): number | string | null => {
      const tag = io.takeByte()
      return tag === 0 ? null : this.takeOwner(tag)
    }
    return paths.map((_, index) => {
      const row = reply + NodeLayout.BYTES * index
      const flags = words.getUint32(row, true)
      if ((flags & NodeLayout.NODE) === 0) return null
      const length = words.getUint32(row + 4, true)
      const target = (flags & NodeLayout.TARGET) !== 0 ? io.takeText(length) : null
      const rare = (flags & NodeLayout.RARE) !== 0
      const uid = rare ? field() : null
      const gid = rare ? field() : null
      const atime = rare ? field() : null
      return {
        target,
        mtime: (flags & NodeLayout.MTIME) !== 0 ? words.getFloat64(row + 8, true) : null,
        mode: (flags & NodeLayout.MODE) !== 0 ? words.getFloat64(row + 24, true) : null,
        uid,
        gid,
        atime: typeof atime === 'string' ? atime : null,
        observedMtime:
          (flags & NodeLayout.OBSERVED_MTIME) !== 0 ? words.getFloat64(row + 16, true) : null,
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
