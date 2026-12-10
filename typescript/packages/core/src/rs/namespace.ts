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

// The flags word that opens a patch's row, one bit for each field set, and
// the bytes of one row: flags, four unused, mode, modified, link count. The
// name, owner, group and access time follow the rows where set.
const PATCH_NAME = 1
const PATCH_MODE = 2
const PATCH_MODIFIED = 4
const PATCH_NLINK = 8
const PATCH_UID = 16
const PATCH_GID = 32
const PATCH_ATIME = 64
const PATCH_ROW = 32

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

// The instance's memory as bytes and as numbers, taken again once a call has
// grown it, which detaches the old buffer.
let heap = new Uint8Array()
let words = new DataView(heap.buffer)

export function memory(wasm: Exports): Uint8Array {
  if (heap.buffer !== wasm.memory.buffer) {
    heap = new Uint8Array(wasm.memory.buffer)
    words = new DataView(wasm.memory.buffer)
  }
  return heap
}

export function maybeText(item: Item): string | null {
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

// Where the walk's arguments are written next, and its events read next,
// in the instance's memory.
let cursor = 0

/** The bytes a text takes in the walk's arguments, at most three per unit. */
function room4(text: string | null): number {
  return 4 + 3 * (text?.length ?? 0)
}

function roomOf([held, raw, dotted]: Spelling): number {
  return 1 + room4(held) + room4(raw) + room4(dotted)
}

function putWord(value: number): void {
  words.setUint32(cursor, value, true)
  cursor += 4
}

function putByte(value: number): void {
  heap[cursor] = value
  cursor += 1
}

// A text as its length then its bytes; a missing one as the length 2^32 - 1.
function putText(text: string | null): void {
  if (text === null) {
    putWord(0xffffffff)
    return
  }
  const len = encodeInto(text, heap, cursor + 4)
  words.setUint32(cursor, len, true)
  cursor += 4 + len
}

function putSpelling([held, raw, dotted, refused]: Spelling): void {
  putText(held)
  putText(raw)
  putText(dotted)
  putByte(refused ? 1 : 0)
}

function takeText(): string {
  const len = words.getUint32(cursor, true)
  const text = decode(heap.subarray(cursor + 4, cursor + 4 + len))
  cursor += 4 + len
  return text
}

function takeWhich(): number {
  const held = words.getInt32(cursor, true)
  cursor += 4
  return held
}

function takeSubject(): Subject {
  const kind = heap[cursor] ?? SubjectKind.TEXT
  cursor += 1
  return kind === SubjectKind.TEXT ? [kind, takeText()] : [kind, takeWhich()]
}

// An owner or a group after a patch row, as the engine's lay_owner writes
// it: 1 and an id, or 2 and a text.
function takeOwner(): number | string {
  const tag = heap[cursor]
  cursor += 1
  if (tag !== 1) return takeText()
  cursor += 8
  return Number(words.getBigInt64(cursor - 8, true))
}

/** The patch whose row is at `row`, on `dev`, its tail read from the cursor. */
function takePatch(row: number, dev: number): StatFields {
  const flags = words.getUint32(row, true)
  const patch: StatFields = { dev }
  if ((flags & PATCH_MODE) !== 0) patch.mode = words.getFloat64(row + 8, true)
  if ((flags & PATCH_MODIFIED) !== 0) patch.modified = words.getFloat64(row + 16, true)
  if ((flags & PATCH_NLINK) !== 0) patch.nlink = words.getFloat64(row + 24, true)
  if ((flags & PATCH_NAME) !== 0) patch.name = takeText()
  if ((flags & PATCH_UID) !== 0) patch.uid = takeOwner()
  if ((flags & PATCH_GID) !== 0) patch.gid = takeOwner()
  if ((flags & PATCH_ATIME) !== 0) patch.atime = takeText()
  return patch
}

/** `count` patches laid out from `at`, their rows then their tails, each on `dev`. */
function takePatches(at: number, count: number, dev: number): StatFields[] {
  cursor = at + PATCH_ROW * count
  const out: StatFields[] = []
  for (let index = 0; index < count; index++) out.push(takePatch(at + PATCH_ROW * index, dev))
  return out
}

function putFloat(value: number): void {
  words.setFloat64(cursor, value, true)
  cursor += 8
}

function putHidden(hidden: readonly number[]): void {
  putWord(hidden.length)
  for (const at of hidden) putWord(at)
}

/** The walk's events as the engine laid them out, each a tag byte and what it names. */
function walkEvents(reply: number, size: number): WalkEventRow[] {
  cursor = reply
  const end = reply + size
  const out: WalkEventRow[] = []
  while (cursor < end) {
    const tag = heap[cursor] ?? 0
    cursor += 1
    switch (tag) {
      case WalkEvent.PROBE: {
        const path = takeText()
        out.push([tag, path, words.getUint32(cursor, true)])
        cursor += 4
        break
      }
      case WalkEvent.JUDGE: {
        const count = heap[cursor] ?? 0
        cursor += 1
        const named: Subject[] = []
        for (let index = 0; index < count; index++) named.push(takeSubject())
        out.push([tag, named])
        break
      }
      case WalkEvent.REFUSE: {
        const code = heap[cursor] ?? 0
        cursor += 1
        out.push([tag, code, takeSubject()])
        break
      }
      case WalkEvent.WALKED:
      case WalkEvent.FOLLOWED: {
        const held = takeWhich()
        out.push([tag, held, takeText()])
        break
      }
      default:
        out.push([tag])
    }
  }
  return out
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
  // How many nodes the table holds, asked again after a change.
  private held: number | null = 0

  constructor() {
    this.handle = call('new', []) as number
    tables.register(this, this.handle)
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
      room4(vis) +
      probed.reduce((sum, [held]) => sum + 1 + room4(held), 0) +
      roomOf(path) +
      operands.reduce((sum, operand) => sum + roomOf(operand), 0)
    if (dst !== null) room += roomOf(dst)
    if (walked !== null) room += 2 + room4(walked[0]) + room4(walked[1])
    const at = wasm.mirage_rs_args(room)
    memory(wasm)
    cursor = at
    putWord(classes)
    putByte(nofollow ? 1 : 0)
    putText(vis)
    putWord(probed.length)
    for (const [held, exists, isDir] of probed) {
      putText(held)
      putByte((exists ? 1 : 0) | (isDir ? 2 : 0))
    }
    putSpelling(path)
    putByte(dst === null ? 0 : 1)
    if (dst !== null) putSpelling(dst)
    putWord(operands.length)
    for (const operand of operands) putSpelling(operand)
    if (later === 1) {
      putByte(walked === null ? 0 : 1)
      if (walked !== null) {
        putText(walked[0])
        putText(walked[1])
        putByte(walked[2] ? 1 : 0)
        putByte(walked[3] ? 1 : 0)
      }
    }
    const used = cursor
    const size = wasm.mirage_rs_namespace_walk(this.handle, later, used - at)
    if (size === -2) throw new Error(`no namespace ${String(this.handle)}`)
    if (size < 0) throw new Error(`the walk refused its arguments (${String(size)})`)
    const reply = wasm.mirage_rs_namespace_reply()
    memory(wasm)
    return walkEvents(reply, size)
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
    const at = wasm.mirage_rs_args(
      25 + room4(vis) + 4 * hidden.length + room4(path) + checked.length,
    )
    memory(wasm)
    cursor = at
    putText(vis)
    putHidden(hidden)
    putText(path)
    if (held === null) {
      putByte(0)
      putFloat(0)
    } else {
      const [directory, root, dated, nlink] = held
      putByte(
        1 | (directory ? 2 : 0) | (root ? 4 : 0) | (dated ? 8 : 0) | (nlink === null ? 0 : 16),
      )
      putFloat(nlink ?? 0)
    }
    putWord(checked.length)
    for (const code of checked) putByte(code)
    const size = wasm.mirage_rs_namespace_stat(this.handle, cursor - at)
    if (size === -2) throw new Error(`no namespace ${String(this.handle)}`)
    if (size < 0) throw new Error(`the stat answer refused its arguments (${String(size)})`)
    const reply = wasm.mirage_rs_namespace_reply()
    memory(wasm)
    const tag = heap[reply] ?? StatAnswer.MISSING
    if (tag === StatAnswer.MISSING) return [StatAnswer.MISSING]
    if (tag === StatAnswer.CHECK) {
      const count = words.getUint32(reply + 1, true)
      cursor = reply + 5
      const names: string[] = []
      for (let index = 0; index < count; index++) names.push(takeText())
      return [StatAnswer.CHECK, names]
    }
    cursor = reply + 9 + PATCH_ROW
    const patch = takePatch(reply + 9, words.getFloat64(reply + 1, true))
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
    let room = room4(vis) + 4 + 4 * hidden.length + room4(path)
    for (const [rel] of entries) room += 9 + room4(rel)
    const at = wasm.mirage_rs_args(room)
    memory(wasm)
    cursor = at
    putText(vis)
    putHidden(hidden)
    putText(path)
    for (const [rel, dated, nlink] of entries) {
      putText(rel)
      putByte((dated ? 1 : 0) | (nlink === null ? 0 : 2))
      putFloat(nlink ?? 0)
    }
    const size = wasm.mirage_rs_namespace_tree(this.handle, entries.length, cursor - at)
    if (size === -2) throw new Error(`no namespace ${String(this.handle)}`)
    if (size < 0) throw new Error(`the tree answer refused its arguments (${String(size)})`)
    const reply = wasm.mirage_rs_namespace_reply()
    memory(wasm)
    return takePatches(reply + 8, entries.length, words.getFloat64(reply, true))
  }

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
