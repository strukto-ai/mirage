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

// The index file as bytes. isomorphic-git reads and writes the same file, but
// makes a byte of a path that is not UTF-8 U+FFFD, so an entry would name
// another file.

import { byteView, decodeText, encodeText } from '../../../../shell/bytes.ts'
import { Digest } from '../../../../utils/hash.ts'
import { fromHex, toHex } from '../../../../utils/hex.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { CorruptIndexError, GitError } from './errors.ts'
import type { IndexEntry, StagedEntry } from './types.ts'

// The file, as git's index-format page lays it out: a header, the rows, and
// the SHA-1 of both. `DIRC` is the signature.
const SIGNATURE = 0x44495243
const VERSION = 2
const HEADER_BYTES = 12
const SHA_BYTES = 20
// A row's fixed bytes are ten 32-bit stat fields, the id and 16 bits of flags,
// of which two are the merge stage and twelve the path's length.
const FIXED_BYTES = 62
const DEV_AT = 16
const INO_AT = 20
const MODE_AT = 24
const SIZE_AT = 36
const OID_AT = 40
const FLAGS_AT = 60
const STAGE_MASK = 0x3000
const STAGE_SHIFT = 12
const NAME_MASK = 0x0fff

const KIND_MASK = 0o170000
const REGULAR_KIND = 0o100000
const ANY_EXECUTE = 0o111

/** A row of the index file: its fixed bytes as they are stored, its path and its merge stage. */
export interface IndexRow {
  readonly fixed: Uint8Array
  readonly path: string
  readonly stage: number
}

/**
 * The rows of an index file, a byte of a path that is not UTF-8 kept as its
 * surrogate escape; none where there is no file. A broken file is refused in
 * git's words, pinned against git 2.50.1.
 */
export function parseIndex(data: Uint8Array | null): IndexRow[] {
  if (data === null) return []
  const end = data.length - SHA_BYTES
  if (end < HEADER_BYTES) throw new GitError('.git/index: index file smaller than expected')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const signature = view.getUint32(0)
  const version = view.getUint32(4)
  if (signature !== SIGNATURE)
    throw new CorruptIndexError(`bad signature 0x${signature.toString(16).padStart(8, '0')}`)
  if (version === 3 || version === 4)
    throw new GitError(`index version ${String(version)} is not supported`)
  if (version !== VERSION) throw new CorruptIndexError(`bad index version ${String(version)}`)
  const rows: IndexRow[] = []
  let at = HEADER_BYTES
  for (let left = view.getUint32(8); left > 0; left--) {
    const nul = data.indexOf(0, at + FIXED_BYTES)
    if (nul < 0 || nul >= end) throw new GitError('.git/index: index file smaller than expected')
    const path = decodeText(data.subarray(at + FIXED_BYTES, nul))
    // No entry leaves the working tree, as isomorphic-git has it.
    if (path.split('/').includes('..')) throw new GitError(`invalid path '${path}'`)
    rows.push({
      fixed: data.subarray(at, at + FIXED_BYTES),
      path,
      stage: (view.getUint16(at + FLAGS_AT) & STAGE_MASK) >> STAGE_SHIFT,
    })
    at += paddedLength(nul - at)
  }
  return rows
}

/** A row's length with the one to eight NULs after its path, a multiple of eight. */
function paddedLength(length: number): number {
  return (length + 8) & ~7
}

/** The index file holding `rows`, in the order git keeps: the path's bytes, then the stage. */
export function renderIndex(rows: readonly IndexRow[]): Uint8Array {
  const sorted = rows
    .map((row) => ({ row, name: encodeText(row.path), order: byteView(row.path) }))
    .sort((a, b) => compareCodePoints(a.order, b.order) || a.row.stage - b.row.stage)
  const size = sorted.reduce(
    (total, { name }) => total + paddedLength(FIXED_BYTES + name.length),
    HEADER_BYTES,
  )
  const out = new Uint8Array(size + SHA_BYTES)
  const view = new DataView(out.buffer)
  view.setUint32(0, SIGNATURE)
  view.setUint32(4, VERSION)
  view.setUint32(8, sorted.length)
  let at = HEADER_BYTES
  for (const { row, name } of sorted) {
    out.set(row.fixed, at)
    out.set(name, at + FIXED_BYTES)
    at += paddedLength(FIXED_BYTES + name.length)
  }
  const digest = new Digest('sha1')
  digest.update(out.subarray(0, size))
  out.set(fromHex(digest.digest()), size)
  return out
}

/** The row `updateIndex` writes for a path: stage 0, its times zeroed. */
export function stagedRow(path: string, entry: StagedEntry): IndexRow {
  const fixed = new Uint8Array(FIXED_BYTES)
  const view = new DataView(fixed.buffer)
  view.setUint32(DEV_AT, entry.dev ?? 0)
  view.setUint32(INO_AT, entry.ino ?? 0)
  view.setUint32(MODE_AT, indexMode(entry.mode))
  view.setUint32(SIZE_AT, entry.size)
  fixed.set(fromHex(entry.oid), OID_AT)
  view.setUint16(FLAGS_AT, Math.min(encodeText(path).length, NAME_MASK))
  return { fixed, path, stage: 0 }
}

/** The mode an index keeps: a file is 644 or 755, and nothing else carries permissions. */
function indexMode(mode: number): number {
  const kind = mode & KIND_MASK
  if (kind !== REGULAR_KIND) return kind
  return REGULAR_KIND | ((mode & ANY_EXECUTE) === 0 ? 0o644 : 0o755)
}

/** What a row records for its path. */
export function rowEntry({ fixed, path, stage }: IndexRow): IndexEntry {
  const view = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength)
  return {
    path,
    oid: toHex(fixed.subarray(OID_AT, FLAGS_AT)),
    mode: view.getUint32(MODE_AT),
    size: view.getUint32(SIZE_AT),
    dev: view.getUint32(DEV_AT),
    ino: view.getUint32(INO_AT),
    stage,
  }
}
