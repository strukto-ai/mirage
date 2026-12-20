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

import type { SqlAccessor } from '../../../accessor/sql.ts'
import { chunks } from '../../../io/cooperative.ts'
import { materialize, type ByteSource } from '../../../io/types.ts'
import { record, startOp } from '../../../observe/context.ts'
import { VFSName, type PathSpec } from '../../../types.ts'
import { concat } from '../../../utils/bytes.ts'
import { uuid7 } from '../../../utils/ids.ts'
import { getLogger } from '../../../utils/log.ts'
import { fsError } from '../../../errors/fs.ts'
import type { SqlStatement } from '../../../vfs/sql/types.ts'
import { FILE, FLUSH_BYTES, LAST_INO, SQL } from '../constants.ts'
import { placeBytes } from '../data.ts'
import {
  byEntry,
  byIno,
  dropInodes,
  inodeAt,
  makeNode,
  nowStamp,
  resizedFrom,
  touched,
  type Inode,
  type InoRef,
  type Stamp,
} from '../inode.ts'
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
} from '../path.ts'

const logger = getLogger('mirage.core.sql.fs.write')

// The tries a write that read a file gets when other writers keep changing it.
const TRIES = 3

// What an `fs_config` key of a stage starts with, the inode after it: an
// atomic stream lands on an inode no entry names, whose row holds the second
// its last block landed, until one batch names it in the file's place.
const STAGE = 'stage:'

// What a stage's row holds while a batch drops the stage.
const REAPING = 'reaping'

// The seconds a stage goes without a block before a later atomic write takes
// it for one a crash left.
const STAGE_IDLE = 3600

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

/** A stage: its `fs_config` key, the inode it lands on, and its row's token. */
interface Stage {
  readonly key: string
  readonly ino: number
  readonly token: string
}

// Now on the host's clock, in whole seconds: what a stage's row holds, so
// another process can tell its age whatever times files were stamped with.
function wallSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

// What a stage's row holds: the second its last block landed, and a token
// no other stage's row holds.
function stageValue(token: string): string {
  return `${String(wallSeconds())} ${token}`
}

// The statements by which a sweep drops a stage a crash left, claimed
// through its row first: while the row still holds the `value` the sweep
// read, it is marked as going, and only on that mark does the stage's inode
// go, with its bytes, and only while no entry names it. Every batch of a
// writer touches its row first, so a database that runs batches side by side
// (Postgres) holds one until the other has ended, and a sweep never drops a
// stage whose writer landed a block since.
function reapStage(accessor: SqlAccessor, key: string, ino: number, value: string): SqlStatement[] {
  const claimed = `EXISTS (SELECT 1 FROM fs_config c WHERE c.key = ? AND c.value = '${REAPING}')`
  return [
    {
      sql: `UPDATE fs_config SET value = '${REAPING}' WHERE key = ? AND value = ?`,
      params: [key, value],
    },
    ...dropInodes(accessor, [ino]).map((statement) => ({
      sql: `${statement.sql} AND ${claimed}`,
      params: [...(statement.params ?? []), key],
    })),
    { sql: `DELETE FROM fs_config WHERE key = ? AND value = '${REAPING}'`, params: [key] },
  ]
}

// The statements by which a writer drops its own stage: its row, then its
// inode and bytes while no entry names it, whether or not a sweep took the
// row first, so a write that fails leaves none of its bytes.
function dropStage(accessor: SqlAccessor, stage: Stage): SqlStatement[] {
  return [
    { sql: 'DELETE FROM fs_config WHERE key = ?', params: [stage.key] },
    ...dropInodes(accessor, [stage.ino]),
  ]
}

// The stage's inode as a statement names it while the stage's row stands:
// none once a sweep dropped the stage, so a block written to it then fails
// its batch rather than land where nothing will name it.
function stageRef(stage: Stage): InoRef {
  return {
    sql: '(SELECT ino FROM fs_inode WHERE ino = ? AND EXISTS (SELECT 1 FROM fs_config WHERE key = ?))',
    params: [stage.ino, stage.key],
  }
}

// The stage whose row holds `value`, null for none.
async function registered(
  accessor: SqlAccessor,
  value: string,
  token: string,
): Promise<Stage | null> {
  const [row] = await accessor.query(
    `SELECT key FROM fs_config WHERE key LIKE '${STAGE}%' AND value = ?`,
    [value],
  )
  if (row === undefined) return null
  const key = String(row.key)
  return { key, ino: Number(key.slice(STAGE.length)), token }
}

// A new stage: an empty inode no entry names and its row, made in one batch,
// so no stop leaves one without the other, and dropped again when the stage
// cannot be handed back. The stages a crash left go first.
async function openStage(accessor: SqlAccessor, path: PathSpec): Promise<Stage> {
  const now = wallSeconds()
  for (const row of await accessor.query(SQL.stages)) {
    const key = String(row.key)
    const value = String(row.value)
    if (now - Number(value.split(' ')[0]) >= STAGE_IDLE) {
      await accessor.batch(reapStage(accessor, key, Number(key.slice(STAGE.length)), value))
    }
  }
  const token = uuid7()
  const value = `${String(now)} ${token}`
  const [seconds, nanoseconds] = nowStamp(accessor)
  try {
    await accessor.batch([
      { sql: SQL.newInode, params: [FILE, 0, seconds, nanoseconds] },
      {
        sql: `INSERT INTO fs_config (key, value)
          VALUES ('${STAGE}' || CAST(${LAST_INO[accessor.driver.dialect]} AS TEXT), ?)`,
        params: [value],
      },
    ])
    const stage = await registered(accessor, value, token)
    if (stage === null) throw fsError(path, 'EIO')
    return stage
  } catch (err) {
    try {
      const left = await registered(accessor, value, token)
      if (left !== null) await accessor.batch(dropStage(accessor, left))
    } catch (dropped) {
      logger.debug?.('could not drop a stage that was not handed back', dropped)
    }
    throw err
  }
}

// Land `data` on the stage `FLUSH_BYTES` at a time, each block with the
// second it landed on the stage's row; the bytes it holds. A block that finds
// the stage gone, dropped by a sweep while the stream stood still an hour,
// fails the write (EIO).
async function fillStage(
  accessor: SqlAccessor,
  path: PathSpec,
  stage: Stage,
  data: ByteSource,
): Promise<number> {
  let size = 0
  let pending: Uint8Array[] = []
  let held = 0
  const flush = async (): Promise<void> => {
    if (held === 0) return
    const block = concat(pending)
    pending = []
    held = 0
    const node: Inode | null =
      size === 0 ? null : { ino: stage.ino, mode: FILE, size, mtime: 0, mtimeNsec: 0 }
    try {
      await accessor.batch([
        {
          sql: 'UPDATE fs_config SET value = ? WHERE key = ?',
          params: [stageValue(stage.token), stage.key],
        },
        ...(await placeBytes(accessor, stageRef(stage), node, size, block)),
      ])
    } catch (err) {
      const [row] = await accessor.query('SELECT 1 AS hit FROM fs_config WHERE key = ?', [
        stage.key,
      ])
      if (row === undefined) throw fsError(path, 'EIO')
      throw err
    }
    size += block.byteLength
  }
  for await (const chunk of chunks(data)) {
    if (chunk.byteLength === 0) continue
    pending.push(chunk)
    held += chunk.byteLength
    if (held >= FLUSH_BYTES) await flush()
  }
  await flush()
  return size
}

// Name the stage in the file's place in one batch, as rename(2) puts a file
// over another: the entry names the stage, the inode it named goes unless
// another entry names it, and on a synced database the stage takes its
// attributes. The entry goes only while it names the inode the walk found, so
// a file another writer put there since fails the batch, which walks again.
async function nameStage(
  accessor: SqlAccessor,
  path: PathSpec,
  walked: Walk,
  stage: Stage,
  size: number,
): Promise<void> {
  let w = walked
  for (let tries = 1; ; tries++) {
    const existing = target(w)
    const parent = parentRef(w)
    const [seconds, nanoseconds] = nowStamp(accessor, existing)
    const statements: SqlStatement[] = [
      { sql: 'DELETE FROM fs_config WHERE key = ?', params: [stage.key] },
      {
        sql: 'UPDATE fs_inode SET size = ?, mtime = ?, mtime_nsec = ? WHERE ino = ?',
        params: [size, seconds, nanoseconds, stage.ino],
      },
    ]
    if (existing !== null) {
      statements.push({
        sql: `DELETE FROM fs_dentry WHERE parent_ino = ${parent.sql} AND name = ? AND ino = ?`,
        params: [...parent.params, leaf(w), existing.ino],
      })
    }
    statements.push({
      sql: `INSERT INTO fs_dentry (name, parent_ino, ino)
        VALUES (?, (SELECT ino FROM fs_inode WHERE ino = ${parent.sql}),
          (SELECT ino FROM fs_inode WHERE ino = ?))`,
      params: [leaf(w), ...parent.params, stage.ino],
    })
    if (existing === null) {
      statements.push(touched(parent, [seconds, nanoseconds]))
    } else {
      if (accessor.synced()) {
        statements.push({
          sql: `INSERT INTO sync_attr (ino, perm, link_target, mtime_generation)
            SELECT ?, perm, link_target, mtime_generation FROM sync_attr WHERE ino = ?`,
          params: [stage.ino, existing.ino],
        })
      }
      statements.push(...dropInodes(accessor, [existing.ino]))
    }
    try {
      await accessor.batch(statements)
      return
    } catch (err) {
      const fresh = await walk(accessor, path)
      const moved = target(fresh)?.ino !== existing?.ino || parentRef(fresh).sql !== parent.sql
      if (tries === TRIES || !moved) throw err
      checkDestParents(fresh, path)
      checkArchivePath(accessor, fresh, path)
      checkWriteTarget(fresh, path)
      w = fresh
    }
  }
}

/**
 * Replace a file's bytes with a stream that shows nothing until it has ended
 * whole, without holding it: its blocks land on a stage, an inode no entry
 * names, which one batch then names in the file's place, as a temporary file
 * is renamed over it. A stage a failure leaves goes at once; one a crash
 * leaves, with a later atomic write. The bytes the file holds. Mirrors
 * Python's `_land_staged`.
 */
async function landStaged(
  accessor: SqlAccessor,
  path: PathSpec,
  w: Walk,
  data: ByteSource,
): Promise<number> {
  const stage = await openStage(accessor, path)
  try {
    const size = await fillStage(accessor, path, stage, data)
    await nameStage(accessor, path, w, stage, size)
    return size
  } catch (err) {
    try {
      await accessor.batch(dropStage(accessor, stage))
    } catch (dropped) {
      logger.debug?.('could not drop the stage of a failed write', dropped)
    }
    throw err
  }
}

/**
 * Replace a file's bytes, or add them to its end. Bytes land in one
 * transaction. A replacing stream under `atomic` lands on a stage, named in
 * the file's place once it ends (`landStaged`). Any other stream lands
 * `FLUSH_BYTES` at a time, so a reader watches the file grow: a replacement
 * empties the file first and writes at its own position, an append writes
 * past the file's end. An append that brings nothing leaves an existing file
 * as it was (`true >> f`). `walked` is the path as its caller walked it a step
 * ago, which saves walking it again. Mirrors Python's `write`.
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
  if (atomic && !append && !(data instanceof Uint8Array)) {
    record(op, path.virtual, VFSName.SQL, await landStaged(accessor, path, w, data), timer)
    return
  }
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
