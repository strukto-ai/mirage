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

import type { SqlAccessor } from '../../accessor/sql.ts'
import { chunks } from '../../io/cooperative.ts'
import { materialize, type ByteSource } from '../../io/types.ts'
import { record, startOp } from '../../observe/context.ts'
import { VFSName, type PathSpec } from '../../types.ts'
import { concat } from '../../utils/bytes.ts'
import type { SqlStatement } from '../../vfs/sql/types.ts'
import { FILE, FLUSH_BYTES } from './constants.ts'
import { placeBytes } from './data.ts'
import {
  byEntry,
  byIno,
  inodeAt,
  makeNode,
  nowStamp,
  resizedFrom,
  type Inode,
  type Stamp,
} from './inode.ts'
import {
  checkArchivePath,
  checkDestParents,
  checkWriteTarget,
  found,
  leaf,
  parentRef,
  target,
  walk,
  type Walk,
} from './path.ts'

// The tries a write that read a file gets when other writers keep changing it.
const TRIES = 3

// Land what `build` makes of the file as last read. When another writer
// changed it since (the guard in `resizedFrom` failed the batch whole), read
// the same inode again, wherever it went, as an open file follows its inode,
// and build afresh; the file as the batch found it.
export async function landFresh(
  accessor: SqlAccessor,
  node: Inode,
  build: (node: Inode) => Promise<SqlStatement[]>,
): Promise<Inode> {
  for (let tries = 1; ; tries++) {
    try {
      await accessor.batch(await build(node))
      return node
    } catch (err) {
      const fresh = await inodeAt(accessor, node.ino)
      const same =
        fresh !== null &&
        fresh.size === node.size &&
        fresh.mtime === node.mtime &&
        fresh.mtimeNsec === node.mtimeNsec
      if (tries === TRIES || fresh === null || same) throw err
      node = fresh
    }
  }
}

// The statements that land `data` whole: a new file made with it, an existing
// one's rows replaced, or `data` added at its end.
async function landing(
  accessor: SqlAccessor,
  w: Walk,
  node: Inode | null,
  data: Uint8Array,
  append: boolean,
): Promise<SqlStatement[]> {
  const now = nowStamp(accessor, node)
  if (node === null) {
    const ref = byEntry(parentRef(w), leaf(w))
    return [
      ...makeNode(accessor, parentRef(w), leaf(w), FILE, data.byteLength, now),
      ...(await placeBytes(accessor, ref, null, 0, data)),
    ]
  }
  const ino = byIno(node.ino)
  if (append) {
    return [
      ...(await placeBytes(accessor, ino, node, node.size, data)),
      resizedFrom(node, node.size + data.byteLength, now),
    ]
  }
  return [
    { sql: `DELETE FROM fs_data WHERE ino = ${ino.sql}` },
    ...(await placeBytes(accessor, ino, null, 0, data)),
    resizedFrom(node, data.byteLength, now),
  ]
}

// Land `data` as the whole file: a new one made with it, or an existing one's
// rows replaced, retried on the inode as it is now when another writer
// changed it after the walk read it. Mirrors Python's `_replace`.
async function replace(
  accessor: SqlAccessor,
  w: Walk,
  existing: Inode | null,
  data: Uint8Array,
): Promise<void> {
  if (existing === null) {
    await accessor.batch(await landing(accessor, w, null, data, false))
    return
  }
  await landFresh(accessor, existing, (n) => landing(accessor, w, n, data, false))
}

/**
 * Replace a file's bytes, or add them to its end. Bytes land in one
 * transaction, as does a stream under `atomic`, staged until it ends. Any
 * other stream lands `FLUSH_BYTES` at a time, so a reader watches the file
 * grow: a replacement empties the file first and writes at its own position,
 * an append writes past the file's end. An append that brings nothing leaves
 * an existing file as it was (`true >> f`). `walked` is the path as its caller
 * walked it a step ago, which saves walking it again. Mirrors Python's `write`.
 */
export async function write(
  accessor: SqlAccessor,
  path: PathSpec,
  data: ByteSource,
  append = false,
  atomic = false,
  walked?: Walk,
): Promise<void> {
  const timer = startOp()
  const w = walked ?? (await walk(accessor, path))
  checkDestParents(w, path)
  checkArchivePath(accessor, w, path)
  checkWriteTarget(w, path)
  const op = append ? 'append' : 'write'
  const existing = target(w)
  if (data instanceof Uint8Array || atomic) {
    const whole = await materialize(data)
    if (append && whole.byteLength === 0 && existing !== null) return
    if (append && existing !== null) {
      await landFresh(accessor, existing, (n) => landing(accessor, w, n, whole, true))
    } else {
      await replace(accessor, w, existing, whole)
    }
    record(op, path.virtual, VFSName.SQL, whole.byteLength, timer)
    return
  }
  if (existing === null || !append) {
    await replace(accessor, w, existing, new Uint8Array(0))
  }
  let node = found(await walk(accessor, path), path)
  let offset = append ? node.size : 0
  let pending: Uint8Array[] = []
  let held = 0
  let written = 0
  // Each block lands on the file as it is now: an append at its end, which
  // another writer may have moved.
  const flush = async (): Promise<void> => {
    if (held === 0) return
    const block = concat(pending)
    let stamp: Stamp = [node.mtime, node.mtimeNsec]
    let at = offset
    let size = 0
    // Stamped on each try, past the inode as that try finds it.
    const used = await landFresh(accessor, node, async (n) => {
      stamp = nowStamp(accessor, n)
      at = append ? n.size : offset
      size = Math.max(n.size, at + block.byteLength)
      return [
        ...(await placeBytes(accessor, byIno(n.ino), n, at, block)),
        resizedFrom(n, size, stamp),
      ]
    })
    node = { ...used, size, mtime: stamp[0], mtimeNsec: stamp[1] }
    offset = at + block.byteLength
    written += block.byteLength
    pending = []
    held = 0
  }
  for await (const chunk of chunks(data)) {
    if (chunk.byteLength === 0) continue
    pending.push(chunk)
    held += chunk.byteLength
    if (held >= FLUSH_BYTES) await flush()
  }
  await flush()
  record(op, path.virtual, VFSName.SQL, written, timer)
}

// What a file's inode held when read, to tell whether another writer changed
// it since: its size and time, null for no inode.
function seen(node: Inode | null): string | null {
  return node === null
    ? null
    : `${String(node.size)}:${String(node.mtime)}:${String(node.mtimeNsec)}`
}

/**
 * Replace several whole files in one transaction. Every file is walked and
 * checked first, so a refusal sends nothing; then every file's statements go
 * in one batch, which lands whole or not at all. When another writer changed
 * one of the files since it was read (a guard in `resizedFrom` failed the
 * batch whole), each replaced file's inode is read again, wherever it went,
 * and the batch built afresh, as `landFresh` does for one file; a file the
 * batch makes is made again, so a name another writer took in between fails
 * the batch, as it fails a single write. A failure that finds every inode as
 * it was, or one gone, is thrown. `files` names no path twice. Mirrors
 * Python's `batch_write`.
 */
export async function batchWrite(
  accessor: SqlAccessor,
  files: readonly (readonly [PathSpec, Uint8Array])[],
): Promise<void> {
  const timer = startOp()
  let walked: (readonly [Uint8Array, Walk, Inode | null])[] = []
  for (const [spec, data] of files) {
    const w = await walk(accessor, spec)
    checkDestParents(w, spec)
    checkArchivePath(accessor, w, spec)
    checkWriteTarget(w, spec)
    walked.push([data, w, target(w)])
  }
  for (let tries = 1; ; tries++) {
    const statements: SqlStatement[] = []
    for (const [data, w, node] of walked) {
      statements.push(...(await landing(accessor, w, node, data, false)))
    }
    try {
      await accessor.batch(statements)
      break
    } catch (err) {
      const fresh: (Inode | null)[] = []
      for (const [, , node] of walked) {
        fresh.push(node === null ? null : await inodeAt(accessor, node.ino))
      }
      const gone = walked.some(([, , node], i) => node !== null && fresh[i] === null)
      const before = walked.map(([, , node]) => seen(node)).join('\n')
      if (tries === TRIES || gone || fresh.map(seen).join('\n') === before) throw err
      walked = walked.map(([data, w], i) => [data, w, fresh[i] ?? null] as const)
    }
  }
  for (const [spec, data] of files) {
    record('write', spec.virtual, VFSName.SQL, data.byteLength, timer)
  }
}
