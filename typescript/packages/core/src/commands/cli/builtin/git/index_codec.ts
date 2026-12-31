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

import { byteView, decodeText, encodeText } from '../../../../shell/bytes.ts'
import { Digest } from '../../../../stdlib/hashlib.ts'
import { CorruptIndexError, GitError } from './errors.ts'
import type { IndexEntry, StagedEntry } from './types.ts'
import { fromHex, toHex } from '../../../../stdlib/bytes.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

// The file, as git's index-format page lays it out: a header, the rows, the
// extensions, and the SHA-1 of them all, `DIRC` its signature. Sizes are in
// bytes.
const SIGNATURE = 0x44495243
const HEADER = 12
const SHA_BYTES = 20
// A row's fixed bytes are ten 32-bit stat fields, the id and 16 bits of flags,
// of which two are the merge stage and twelve the path's length. The extended
// bit says that 16 more follow.
const FIXED = 62
const AT = { dev: 16, ino: 20, mode: 24, size: 36, oid: 40, flags: 60 } as const
const STAGE_MASK = 0x3000
const STAGE_SHIFT = 12
const NAME_MASK = 0x0fff
const EXTENDED_BIT = 0x4000
const EXTENDED = 2
// An extension's name and its length.
const EXTENSION = 8
const SHORT = '.git/index: index file smaller than expected'

const KIND_MASK = 0o170000
const REGULAR_KIND = 0o100000
const ANY_EXECUTE = 0o111

// The marks an entry can carry, its extended flags in the upper half:
// `update-index --assume-unchanged` and `--skip-worktree`, and `add -N`.
export const ASSUME_UNCHANGED = 0x8000
export const SKIP_WORKTREE = 0x40000000
export const INTENT_TO_ADD = 0x20000000
const KNOWN = (SKIP_WORKTREE | INTENT_TO_ADD) >>> 16

/** A row of the index file: its fixed bytes as they are stored, its extended flags, path and stage. */
export interface IndexRow {
  readonly fixed: Uint8Array
  readonly extended: number
  readonly path: string
  readonly stage: number
}

/**
 * The version of an index file and its rows, none where there is no file. A byte
 * of a path that is not UTF-8 is kept as its surrogate escape, where
 * isomorphic-git makes it U+FFFD, which names another file.
 *
 * A broken file is refused in git's words. So is an extension with a lowercase
 * name, which git may not pass over: the rows alone would say something else.
 * Pinned against git 2.50.1.
 */
export function parseIndex(data: Uint8Array | null): [number, IndexRow[]] {
  if (data === null) return [2, []]
  const end = data.length - SHA_BYTES
  if (end < HEADER) throw new GitError(SHORT)
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const signature = view.getUint32(0)
  const version = view.getUint32(4)
  if (signature !== SIGNATURE)
    throw new CorruptIndexError(`bad signature 0x${signature.toString(16).padStart(8, '0')}`)
  if (![2, 3, 4].includes(version))
    throw new CorruptIndexError(`bad index version ${String(version)}`)
  const body = data.subarray(0, end)
  const rows: IndexRow[] = []
  let at = HEADER
  let before: Uint8Array = new Uint8Array()
  for (let left = view.getUint32(8); left > 0; left--) {
    const [row, name, next] = readRow(body, at, version, before)
    rows.push(row)
    before = name
    at = next
  }
  while (at + EXTENSION <= end) {
    const first = data[at] ?? 0
    if (first < 0x41 || first > 0x5a) {
      const name = decodeText(data.subarray(at, at + 4))
      throw new CorruptIndexError(`index uses ${name} extension, which we do not understand`)
    }
    at += EXTENSION + view.getUint32(at + 4)
  }
  return [version, rows]
}

/** One row, its path's bytes and where the next row starts. */
function readRow(
  body: Uint8Array,
  start: number,
  version: number,
  before: Uint8Array,
): [IndexRow, Uint8Array, number] {
  let at = start + FIXED
  if (at + EXTENDED > body.length) throw new GitError(SHORT)
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  const flags = view.getUint16(start + AT.flags)
  let extended = 0
  if ((flags & EXTENDED_BIT) !== 0) {
    extended = view.getUint16(at)
    at += EXTENDED
    if ((extended & ~KNOWN) !== 0) {
      const format = extended.toString(16).padStart(4, '0')
      throw new GitError(`unknown index entry format 0x${format}0000`)
    }
  }
  let kept = new Uint8Array()
  if (version === 4) {
    const [cut, next] = readCut(body, at)
    if (cut > before.length)
      throw new GitError(`malformed name field in the index, near path '${decodeText(before)}'`)
    kept = before.slice(0, before.length - cut)
    at = next
  }
  const nul = body.indexOf(0, at)
  if (nul < 0) throw new GitError(SHORT)
  const name = new Uint8Array(kept.length + nul - at)
  name.set(kept)
  name.set(body.subarray(at, nul), kept.length)
  const path = decodeText(name)
  // No entry leaves the working tree.
  if (path.split('/').includes('..')) throw new GitError(`invalid path '${path}'`)
  const row = {
    fixed: body.subarray(start, start + FIXED),
    extended,
    path,
    stage: (flags & STAGE_MASK) >> STAGE_SHIFT,
  }
  return [row, name, version === 4 ? nul + 1 : start + paddedLength(nul - start)]
}

/** A row's length with the one to eight NULs after its path, a multiple of eight. */
function paddedLength(length: number): number {
  return (length + 8) & ~7
}

/**
 * How many bytes a path drops from the end of the one before, and where what it
 * adds starts.
 */
function readCut(body: Uint8Array, at: number): [number, number] {
  let byte = body[at]
  let cut = (byte ?? 0) & 0x7f
  while (byte !== undefined && (byte & 0x80) !== 0) {
    at++
    byte = body[at]
    cut = (cut + 1) * 128 + ((byte ?? 0) & 0x7f)
  }
  return [cut, at + 1]
}

/**
 * `readCut`'s number as the file spells it: seven bits to a byte, the lowest
 * last, each byte but that one marked and counting from one.
 */
function writtenCut(cut: number): number[] {
  const out = [cut & 0x7f]
  for (let left = cut >> 7; left > 0; left = left >> 7) {
    left--
    out.unshift(0x80 | (left & 0x7f))
  }
  return out
}

/**
 * The index file holding `rows`, in the order git keeps: the path's bytes, then
 * the stage.
 *
 * Version 4 stays 4. Any other is 3 where a row has extended flags and 2 where
 * none has, as git writes it (git 2.50.1).
 */
export function renderIndex(version: number, rows: readonly IndexRow[]): Uint8Array {
  const written = version === 4 ? 4 : rows.some((row) => row.extended !== 0) ? 3 : 2
  let before: Uint8Array = new Uint8Array()
  const laid = rows
    .map((row) => ({ row, name: encodeText(row.path), order: byteView(row.path) }))
    .sort((a, b) => compareCodePoints(a.order, b.order) || a.row.stage - b.row.stage)
    .map(({ row, name }) => {
      let shared = 0
      if (written === 4) while (shared < name.length && name[shared] === before[shared]) shared++
      const cut = written === 4 ? writtenCut(before.length - shared) : []
      const added = name.subarray(shared)
      before = name
      const extended = row.extended === 0 ? 0 : EXTENDED
      const length = FIXED + extended + cut.length + added.length
      return { row, cut, added, length: written === 4 ? length + 1 : paddedLength(length) }
    })
  const size = laid.reduce((total, { length }) => total + length, HEADER)
  const out = new Uint8Array(size + SHA_BYTES)
  const view = new DataView(out.buffer)
  view.setUint32(0, SIGNATURE)
  view.setUint32(4, written)
  view.setUint32(8, laid.length)
  let start = HEADER
  for (const { row, cut, added, length } of laid) {
    out.set(row.fixed, start)
    let at = start + FIXED
    const flags = view.getUint16(start + AT.flags) & ~EXTENDED_BIT
    view.setUint16(start + AT.flags, row.extended === 0 ? flags : flags | EXTENDED_BIT)
    if (row.extended !== 0) {
      view.setUint16(at, row.extended)
      at += EXTENDED
    }
    out.set(cut, at)
    out.set(added, at + cut.length)
    start += length
  }
  const digest = new Digest('sha1')
  digest.update(out.subarray(0, size))
  out.set(fromHex(digest.digest()), size)
  return out
}

/** The row `writeIndex` writes for a path: stage 0, its times zeroed. */
export function stagedRow(path: string, entry: StagedEntry): IndexRow {
  const fixed = new Uint8Array(FIXED)
  const view = new DataView(fixed.buffer)
  const marks = entry.marks ?? 0
  view.setUint32(AT.dev, entry.dev ?? 0)
  view.setUint32(AT.ino, entry.ino ?? 0)
  view.setUint32(AT.mode, indexMode(entry.mode))
  view.setUint32(AT.size, entry.size)
  fixed.set(fromHex(entry.oid), AT.oid)
  const length = Math.min(encodeText(path).length, NAME_MASK)
  view.setUint16(AT.flags, (marks & ASSUME_UNCHANGED) | length)
  return { fixed, extended: marks >>> 16, path, stage: 0 }
}

/** The mode an index keeps: a file is 644 or 755, and nothing else carries permissions. */
function indexMode(mode: number): number {
  const kind = mode & KIND_MASK
  if (kind !== REGULAR_KIND) return kind
  return REGULAR_KIND | ((mode & ANY_EXECUTE) === 0 ? 0o644 : 0o755)
}

/** What a row records for its path. */
export function rowEntry({ fixed, extended, path, stage }: IndexRow): IndexEntry {
  const view = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength)
  return {
    path,
    oid: toHex(fixed.subarray(AT.oid, AT.flags)),
    mode: view.getUint32(AT.mode),
    size: view.getUint32(AT.size),
    dev: view.getUint32(AT.dev),
    ino: view.getUint32(AT.ino),
    marks: (extended << 16) | (view.getUint16(AT.flags) & ASSUME_UNCHANGED),
    stage,
  }
}
