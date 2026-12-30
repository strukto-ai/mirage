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

import type { PathSpec } from '../../../../types.ts'
import { type Blocks, openBlocks, readBlocks } from './lazyfile.ts'
import type { Files } from '../../../../workspace/files.ts'
import { PACK_DIR, IDX_SUFFIX, PACK_CACHE_BYTES } from './constants.ts'
import pako from 'pako'
import { GitError } from './errors.ts'
import { concat } from '../../../../utils/bytes.ts'
import { toHex, fromHex } from '../../../../utils/hex.ts'
import { readNames, readRange, statOf, readOptional } from './io.ts'
import { entryName } from '../../../../utils/remnants.ts'
import { decodeText } from '../../../../shell/bytes.ts'

const ENC = new TextEncoder()

export const KINDS = ['commit', 'tree', 'blob', 'tag']
export const OFS_DELTA = 6
const REF_DELTA = 7
export const SHA_BYTES = 20
export const IDX_MAGIC = [0xff, 0x74, 0x4f, 0x63]
export const FANOUT_SIZE = 256 * 4
export const V2_HEADER = 8
export const LARGE = 0x80000000
const STORED_BLOCK = 0xffff
const ADLER_MOD = 65521
const ADLER_RUN = 5552

/** In a v1 pack index each id follows its offset. A v2 index has a
 * header before the fanout and keeps offsets separate from the names. */
export function packLayout(v2: boolean): {
  fanoutAt: number
  namesAt: number
  stride: number
  lead: number
} {
  const fanoutAt = v2 ? V2_HEADER : 0
  const lead = v2 ? 0 : 4
  return { fanoutAt, namesAt: fanoutAt + FANOUT_SIZE, stride: lead + SHA_BYTES, lead }
}

/** One object a packed read hands back: its type and its content. */
export interface Packed {
  readonly type: string
  readonly content: Uint8Array
}

/** One pack, as far as reading has opened its index. */
interface PackFile {
  readonly idx: PathSpec
  readonly pack: PathSpec
  readonly v2: boolean
  readonly fanout: DataView
  readonly count: number
  /** Each fanout bucket's names, read once asked. */
  readonly buckets: Map<number, Uint8Array>
  /** Every entry's offset in index order, read once asked. */
  offsets: number[] | null
  /** The same offsets sorted, then where the trailer starts. */
  ends: number[] | null
  readonly blocks: Blocks
}

/**
 * What reading packed objects has learned in one invocation: each pack's
 * index tables, read a bucket at a time, and the objects lately resolved,
 * which delta chains reach again and again.
 */
export interface Packs {
  readonly vfs: Files
  readonly dir: PathSpec
  files: PackFile[] | null
  readonly resolved: Map<string, Packed>
  held: number
}

/** The packs of one object database, opened as reads need them. */
export function openPacks(vfs: Files, commondir: PathSpec): Packs {
  return { vfs, dir: commondir.join(PACK_DIR), files: null, resolved: new Map(), held: 0 }
}

/** pako's inflater, with what its declarations leave out and zlib's code as a number. */
interface Inflater extends Omit<pako.Inflate, 'err'> {
  err: number
  ended: boolean
  strm: { avail_in: number }
}

/**
 * zlib's inflate of one complete stream, its bytes exactly: a stream cut
 * short, or bytes past its end, fail it as a corrupt object does.
 *
 * Inflated in place, not through a DecompressionStream: a Durable Object
 * holds an awaited stream's answer until the storage writes before it are
 * confirmed, so a checkout writing a file between inflates waited out a
 * round trip for every file.
 */
export function inflate(data: Uint8Array): Uint8Array {
  const inflater = new pako.Inflate() as Inflater
  inflater.push(data, false)
  if (inflater.err !== 0 || !inflater.ended || inflater.strm.avail_in !== 0) {
    throw new GitError(`inflate: ${inflater.msg || 'not one whole zlib stream'}`)
  }
  return inflater.result as Uint8Array
}

/**
 * `data` as a zlib stream of stored blocks: the bytes a loose object file
 * holds for an object, without the cost of compressing what is read once.
 */
export function storedZlib(data: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(data.byteLength / STORED_BLOCK))
  const out = new Uint8Array(2 + blocks * 5 + data.byteLength + 4)
  out[0] = 0x78
  out[1] = 0x01
  let at = 2
  for (let block = 0; block < blocks; block++) {
    const start = block * STORED_BLOCK
    const length = Math.min(STORED_BLOCK, data.byteLength - start)
    out[at] = block === blocks - 1 ? 1 : 0
    out[at + 1] = length & 0xff
    out[at + 2] = length >> 8
    out[at + 3] = ~length & 0xff
    out[at + 4] = (~length >> 8) & 0xff
    out.set(data.subarray(start, start + length), at + 5)
    at += 5 + length
  }
  let a = 1
  let b = 0
  for (let start = 0; start < data.byteLength; start += ADLER_RUN) {
    const end = Math.min(start + ADLER_RUN, data.byteLength)
    for (let i = start; i < end; i++) {
      a += data[i] ?? 0
      b += a
    }
    a %= ADLER_MOD
    b %= ADLER_MOD
  }
  new DataView(out.buffer).setUint32(at, ((b << 16) | a) >>> 0, false)
  return out
}

/** An object's bytes as git hashes and stores them: its header, then its content. */
export function wrapped(type: string, content: Uint8Array): Uint8Array {
  return concat([ENC.encode(`${type} ${String(content.byteLength)}\0`), content])
}

/**
 * Rebuild an object from a delta against its base, as git's patch-delta
 * does: the base's size, the result's, then copies out of the base and
 * literal inserts.
 */
export function applyDelta(delta: Uint8Array, base: Uint8Array): Uint8Array {
  let at = 0
  const next = (): number => {
    const byte = delta[at++]
    if (byte === undefined) throw new GitError('delta ends inside an instruction')
    return byte
  }
  const size = (): number => {
    let value = 0
    let shift = 0
    let byte: number
    do {
      byte = next()
      value += (byte & 0x7f) * 2 ** shift
      shift += 7
    } while (byte & 0x80)
    return value
  }
  if (size() !== base.byteLength) throw new GitError('delta base size mismatch')
  const out = new Uint8Array(size())
  let wrote = 0
  while (at < delta.byteLength) {
    const op = next()
    if (op & 0x80) {
      let offset = 0
      let length = 0
      for (let bit = 0; bit < 4; bit++) if (op & (1 << bit)) offset += next() * 2 ** (8 * bit)
      for (let bit = 0; bit < 3; bit++) if (op & (0x10 << bit)) length += next() * 2 ** (8 * bit)
      if (length === 0) length = 0x10000
      if (offset + length > base.byteLength || wrote + length > out.byteLength)
        throw new GitError('delta copies past its base')
      out.set(base.subarray(offset, offset + length), wrote)
      wrote += length
    } else if (op !== 0) {
      if (at + op > delta.byteLength || wrote + op > out.byteLength)
        throw new GitError('delta inserts past its end')
      out.set(delta.subarray(at, at + op), wrote)
      at += op
      wrote += op
    } else throw new GitError('unexpected delta opcode 0')
  }
  if (wrote !== out.byteLength) throw new GitError('delta result size mismatch')
  return out
}

/** One entry's header: its kind, the length of the header, and its base if a delta. */
function entryHead(
  raw: Uint8Array,
  offset: number,
): { kind: number; at: number; base: number | string | null } {
  let at = 0
  let byte = raw[at++] ?? 0
  const kind = (byte >> 4) & 7
  while (byte & 0x80) byte = raw[at++] ?? 0
  if (kind === OFS_DELTA) {
    byte = raw[at++] ?? 0
    let back = byte & 0x7f
    while (byte & 0x80) {
      byte = raw[at++] ?? 0
      back = (back + 1) * 128 + (byte & 0x7f)
    }
    const base = offset - back
    if (base <= 0 || base >= offset)
      throw new GitError(
        `pack has bad object at offset ${String(offset)}: delta base offset is out of bound`,
      )
    return { kind, at, base }
  }
  if (kind === REF_DELTA)
    return { kind, at: at + SHA_BYTES, base: toHex(raw.subarray(at, at + SHA_BYTES)) }
  return { kind, at, base: null }
}

async function packFiles(packs: Packs): Promise<PackFile[]> {
  if (packs.files !== null) return packs.files
  const files: PackFile[] = []
  for (const entry of await readNames(packs.vfs, packs.dir)) {
    const name = entryName(entry)
    if (!name.endsWith(IDX_SUFFIX)) continue
    const idx = packs.dir.join(name)
    const head = await readRange(packs.vfs, idx, 0, V2_HEADER + FANOUT_SIZE)
    const v2 = IDX_MAGIC.every((value, i) => head[i] === value)
    const { fanoutAt, namesAt } = packLayout(v2)
    const table = head.subarray(fanoutAt, namesAt)
    if (table.byteLength < FANOUT_SIZE) continue
    const fanout = new DataView(table.buffer, table.byteOffset, FANOUT_SIZE)
    files.push({
      idx,
      pack: packs.dir.join(`${name.slice(0, -IDX_SUFFIX.length)}.pack`),
      v2,
      fanout,
      count: fanout.getUint32(255 * 4, false),
      buckets: new Map(),
      offsets: null,
      ends: null,
      blocks: openBlocks(packs.vfs, packs.dir.join(`${name.slice(0, -IDX_SUFFIX.length)}.pack`)),
    })
  }
  packs.files = files
  return files
}

/** Where a pack stores an object, null when none of them does. */
async function locate(
  packs: Packs,
  oid: string,
): Promise<{ file: PackFile; offset: number } | null> {
  const want = fromHex(oid)
  const first = want[0] ?? 0
  for (const file of await packFiles(packs)) {
    const start = first === 0 ? 0 : file.fanout.getUint32((first - 1) * 4, false)
    const end = file.fanout.getUint32(first * 4, false)
    if (end <= start) continue
    const { namesAt, stride, lead } = packLayout(file.v2)
    let names = file.buckets.get(first)
    if (names === undefined) {
      names = await readRange(packs.vfs, file.idx, namesAt + start * stride, (end - start) * stride)
      file.buckets.set(first, names)
    }
    let low = 0
    let high = end - start
    while (low < high) {
      const middle = (low + high) >> 1
      const at = middle * stride + lead
      let order = 0
      for (let i = 0; i < SHA_BYTES && order === 0; i++)
        order = (names[at + i] ?? 0) - (want[i] ?? 0)
      if (order === 0) {
        const offsets = await offsetTable(packs, file)
        return { file, offset: offsets[start + middle] ?? 0 }
      }
      if (order < 0) low = middle + 1
      else high = middle
    }
  }
  return null
}

/**
 * Every entry's offset in index order, the index's whole offset table read
 * once, with the sorted copy entry ends are found in.
 */
async function offsetTable(packs: Packs, file: PackFile): Promise<number[]> {
  if (file.offsets !== null) return file.offsets
  const offsets: number[] = []
  if (file.v2) {
    const tables = V2_HEADER + FANOUT_SIZE + file.count * (SHA_BYTES + 4)
    const small = await readRange(packs.vfs, file.idx, tables, file.count * 4)
    const view = new DataView(small.buffer, small.byteOffset, small.byteLength)
    const wide: number[] = []
    for (let i = 0; i < file.count; i++) {
      const value = view.getUint32(i * 4, false)
      offsets.push(value)
      if (value & LARGE) wide.push(value - LARGE)
    }
    if (wide.length) {
      const table = await readRange(
        packs.vfs,
        file.idx,
        tables + file.count * 4,
        (Math.max(...wide) + 1) * 8,
      )
      const big = new DataView(table.buffer, table.byteOffset, table.byteLength)
      offsets.forEach((value, i) => {
        if (!(value & LARGE)) return
        const slot = (value - LARGE) * 8
        offsets[i] = big.getUint32(slot, false) * 2 ** 32 + big.getUint32(slot + 4, false)
      })
    }
  } else {
    const { namesAt, stride } = packLayout(false)
    const table = await readRange(packs.vfs, file.idx, namesAt, file.count * stride)
    const view = new DataView(table.buffer, table.byteOffset, table.byteLength)
    for (let i = 0; i < file.count; i++) offsets.push(view.getUint32(i * stride, false))
  }
  const size =
    (await statOf(packs.vfs, file.pack))?.size ??
    (await readOptional(packs.vfs, file.pack))?.byteLength ??
    0
  file.offsets = offsets
  file.ends = [...offsets].sort((a, b) => a - b)
  file.ends.push(size - SHA_BYTES)
  return offsets
}

/** Where the entry at `offset` ends: the next entry, or the trailer. */
async function entryEnd(packs: Packs, file: PackFile, offset: number): Promise<number> {
  await offsetTable(packs, file)
  const ends = file.ends ?? []
  let low = 0
  let high = ends.length - 1
  while (low < high) {
    const middle = (low + high) >> 1
    if ((ends[middle] ?? 0) <= offset) low = middle + 1
    else high = middle
  }
  return ends[low] ?? offset
}

function remember(packs: Packs, key: string, object: Packed): void {
  if (object.content.byteLength > PACK_CACHE_BYTES / 4) return
  packs.resolved.set(key, object)
  packs.held += object.content.byteLength
  for (const [old, kept] of packs.resolved) {
    if (packs.held <= PACK_CACHE_BYTES) break
    packs.resolved.delete(old)
    packs.held -= kept.content.byteLength
  }
}

/** The object stored at `offset`, its deltas applied. */
async function readAt(packs: Packs, file: PackFile, offset: number): Promise<Packed> {
  const key = `${file.pack.virtual}:${String(offset)}`
  const cached = packs.resolved.get(key)
  if (cached !== undefined) {
    packs.resolved.delete(key)
    packs.resolved.set(key, cached)
    return cached
  }
  const end = await entryEnd(packs, file, offset)
  const raw = await readBlocks(file.blocks, offset, end - offset)
  const { kind, at, base } = entryHead(raw, offset)
  const data = inflate(raw.subarray(at))
  let object: Packed
  if (base === null) {
    const type = KINDS[kind - 1]
    if (type === undefined)
      throw new GitError(
        `unknown object type ${String(kind)} at offset ${String(offset)} in ${file.pack.virtual}`,
      )
    object = { type, content: data }
  } else {
    const parent =
      typeof base === 'number' ? await readAt(packs, file, base) : await anyObject(packs, base)
    if (parent === null) throw new GitError(`failed to read delta base object ${String(base)}`)
    object = { type: parent.type, content: applyDelta(data, parent.content) }
  }
  remember(packs, key, object)
  return object
}

/** An object from the packs, or else loose: a reference delta's base may be either. */
async function anyObject(packs: Packs, oid: string): Promise<Packed | null> {
  const packed = await packedObject(packs, oid)
  if (packed !== null) return packed
  const stored = await readOptional(
    packs.vfs,
    packs.dir.parent.join(`${oid.slice(0, 2)}/${oid.slice(2)}`),
  )
  if (stored === null) return null
  const raw = inflate(stored)
  const space = raw.indexOf(0x20)
  const nul = raw.indexOf(0)
  return { type: decodeText(raw.subarray(0, space)), content: raw.subarray(nul + 1) }
}

/**
 * One object out of the packs, null when none holds it. Only the index
 * bucket its id falls in, its offset and its own entry are read, then each
 * base a delta names, where git maps the whole pack.
 */
export async function packedObject(packs: Packs, oid: string): Promise<Packed | null> {
  const found = await locate(packs, oid)
  return found === null ? null : readAt(packs, found.file, found.offset)
}

/**
 * An object's entry as its pack stores it, header and compressed data, which a
 * pack built from this one carries as it is, as git's pack-objects reuses one.
 * Null for a delta, which the receiver would have to rebuild (costing it what
 * the reuse saves), or an object no pack holds.
 */
export async function storedEntry(packs: Packs, oid: string): Promise<Uint8Array | null> {
  const found = await locate(packs, oid)
  if (found === null) return null
  const end = await entryEnd(packs, found.file, found.offset)
  const raw = await readBlocks(found.file.blocks, found.offset, end - found.offset)
  return entryHead(raw, found.offset).base === null ? raw : null
}

/** Whether a pack holds an object, reading only its index. */
export async function holdsPacked(packs: Packs, oid: string): Promise<boolean> {
  return (await locate(packs, oid)) !== null
}
