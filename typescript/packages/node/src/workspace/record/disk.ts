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

import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, stat, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { boundedMap } from '@struktoai/mirage-core/concurrency/limiter'
import {
  generationOf,
  type RecordEntry,
  type RecordFields,
} from '@struktoai/mirage-core/workspace/record/types'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.workspace.record.disk')

// A .lock older than this is presumed abandoned by a crashed writer and
// reclaimed (loudly). Live CAS critical sections are milliseconds.
const LOCK_STALE_SECONDS = 10
const LOCK_RETRY_SLEEP_SECONDS = 0.005
const LOCK_RETRY_LIMIT = 2000
const RECORD_IO_WORKERS = 16
const TEMP_RETRIES = 8

// Match Python's urllib quote(safe=""): percent-encode everything
// outside the unreserved set, so both runtimes produce byte-identical
// filenames over one shared state directory.
export function quoteName(name: string): string {
  return encodeURIComponent(name).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function isMissing(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === 'ENOENT'
}

// O_CREAT|O_EXCL ('wx'): filesystem-atomic mutex, the git protocol.
// Local filesystems only (O_EXCL is unreliable on ancient NFS, the
// same caveat git ships with).
async function acquireLock(lockPath: string): Promise<FileHandle | null> {
  let fh: FileHandle
  try {
    fh = await open(lockPath, 'wx')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null
    throw e
  }
  try {
    await fh.write(String(process.pid))
    return fh
  } catch (error) {
    await releaseLock(fh, lockPath)
    throw error
  }
}

/**
 * True when the lock is gone or was stale and removed; false when a
 * live writer still holds it or another waiter is reclaiming it.
 *
 * Reclaimers serialize on a `.reclaim` guard, a lock of its own and
 * reclaimed the same way, and re-check the age under it: no waiter
 * creates a lock while the stale one exists, so the lock found stale
 * is the one removed, unless a live holder outlived the stale window.
 */
export async function reclaimStaleLock(lockPath: string): Promise<boolean> {
  const age = async (): Promise<number | null> => {
    try {
      return (Date.now() - (await stat(lockPath)).mtimeMs) / 1000
    } catch (e) {
      if (isMissing(e)) return null
      throw e
    }
  }
  let seen = await age()
  if (seen === null || seen <= LOCK_STALE_SECONDS) return seen === null
  const guard = `${lockPath}.reclaim`
  let fh = await acquireLock(guard)
  if (fh === null) {
    if (!(await reclaimStaleLock(guard))) return false
    fh = await acquireLock(guard)
    if (fh === null) return false
  }
  try {
    seen = await age()
    if (seen === null || seen <= LOCK_STALE_SECONDS) return seen === null
    logger.warn?.(`mirage: reclaiming stale lock ${lockPath} (age ${seen.toFixed(1)}s)`)
    try {
      await unlink(lockPath)
    } catch (e) {
      // The holder released it between the stat and the unlink; the
      // lock is gone either way, which is all this function promises.
      if (!isMissing(e)) throw e
    }
    return true
  } finally {
    await releaseLock(fh, guard)
  }
}

/** True while `lockPath` is still the lock `fh` holds. */
async function owns(fh: FileHandle, lockPath: string): Promise<boolean> {
  try {
    const held = await fh.stat({ bigint: true })
    const current = await stat(lockPath, { bigint: true })
    return held.dev === current.dev && held.ino === current.ino
  } catch (e) {
    if (!isMissing(e)) throw e
    return false
  }
}

// Unlink only after closing: on Windows an open, unlinked lock can block the next one.
async function releaseLock(fh: FileHandle, lockPath: string): Promise<void> {
  let owned = false
  try {
    owned = await owns(fh, lockPath)
  } finally {
    await fh.close()
  }
  if (owned) {
    try {
      await unlink(lockPath)
      return
    } catch (e) {
      if (!isMissing(e)) throw e
    }
  }
  // The lock vanished or changed hands before release; nothing to undo.
  logger.warn?.(`mirage: lock ${lockPath} was gone or taken before release`)
}

/**
 * One JSON-record-per-file client with lockfile CAS.
 *
 * The disk twin of `S3RecordClient`: a record is one file at
 * `{root}/{prefix}{name}.json`, written atomically (tmp, synced, then
 * rename(2)) so readers never see a torn record. The conditional write serializes
 * on a `{record}.lock` created with O_CREAT|O_EXCL, so compare and
 * write hit the same stored version. Record names are percent-encoded
 * into filenames, so any id is safe. Mirrors the Python
 * DiskRecordClient byte-for-byte on disk.
 */
export class DiskRecordClient {
  private readonly dir: string

  constructor(root: string, prefix: string) {
    this.dir = path.join(root, prefix)
  }

  path(name: string): string {
    return path.join(this.dir, `${quoteName(name)}.json`)
  }

  // The token slot mirrors the S3 client's ETag but stays empty: disk
  // CAS anchors on the lockfile, not on a version token.
  async get(name: string): Promise<[Record<string, unknown> | null, string]> {
    let body: string
    try {
      body = await readFile(this.path(name), 'utf8')
    } catch (e) {
      if (isMissing(e)) return [null, '']
      throw e
    }
    return [JSON.parse(body) as Record<string, unknown>, '']
  }

  async getAll(): Promise<Map<string, RecordEntry>> {
    const names = await this.listNames()
    const records = await boundedMap(names, (name) => this.get(name), RECORD_IO_WORKERS)
    const entries = new Map<string, RecordEntry>()
    for (const [i, [fields, token]] of records.entries()) {
      const name = names[i]
      if (name !== undefined && fields !== null) entries.set(name, [fields, token])
    }
    return entries
  }

  async put(name: string, fields: Record<string, unknown>): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    await this.writeRecord(this.path(name), fields)
  }

  async putMany(fieldsByName: ReadonlyMap<string, RecordFields>): Promise<void> {
    if (fieldsByName.size === 0) return
    await mkdir(this.dir, { recursive: true })
    await boundedMap(
      [...fieldsByName],
      ([name, fields]) => this.writeRecord(this.path(name), fields),
      RECORD_IO_WORKERS,
    )
  }

  /**
   * Write one record iff its stored generation matches.
   *
   * Take the record's lockfile as `lock` does, waiting out a live
   * writer, re-read under the lock, check the generation, then
   * tmp-write + rename. Only a moved generation resolves false, as on
   * every other store: a held lock is a write in progress, and the
   * callers' few retries are for conflicts. The rename happens only
   * while the lock is still this call's, so a holder stalled past the
   * stale window, whose lock a waiter reclaimed, resolves false instead
   * of writing over the newer record.
   */
  async casPut(
    name: string,
    fields: Record<string, unknown>,
    expectedGeneration: number,
  ): Promise<boolean> {
    const fh = await this.lock(name)
    try {
      const [stored] = await this.get(name)
      if (generationOf(stored) !== expectedGeneration) return false
      return await this.writeRecord(this.path(name), fields, fh)
    } finally {
      await this.unlock(name, fh)
    }
  }

  async listNames(): Promise<string[]> {
    let entries: string[]
    try {
      entries = await readdir(this.dir)
    } catch (e) {
      if (isMissing(e)) return []
      throw e
    }
    return entries
      .filter((n) => n.endsWith('.json'))
      .map((n) => decodeURIComponent(n.slice(0, -'.json'.length)))
  }

  async delete(names: Iterable<string>): Promise<void> {
    for (const name of names) {
      try {
        await unlink(this.path(name))
      } catch (e) {
        // Delete promises absence; already-absent is success.
        if (!isMissing(e)) throw e
      }
    }
  }

  async clear(): Promise<void> {
    await this.delete(await this.listNames())
  }

  async close(): Promise<void> {
    // Nothing held open between calls.
  }

  /**
   * Block until this record's lockfile is held; handle to release.
   *
   * For `casPut` and for callers doing a read-modify-write that is not
   * generation-CAS (e.g. the single-file namespace plane); spins past
   * contention and reclaims stale locks, throwing only if a live writer
   * holds the lock for the whole retry budget (~10s).
   */
  async lock(name: string): Promise<FileHandle> {
    await mkdir(this.dir, { recursive: true })
    const lockPath = `${this.path(name)}.lock`
    for (let i = 0; i < LOCK_RETRY_LIMIT; i++) {
      const fh = await acquireLock(lockPath)
      if (fh !== null) return fh
      if (await reclaimStaleLock(lockPath)) continue
      await new Promise((r) => setTimeout(r, LOCK_RETRY_SLEEP_SECONDS * 1000))
    }
    throw new Error(`could not acquire lock ${lockPath}`)
  }

  async unlock(name: string, fh: FileHandle): Promise<void> {
    await releaseLock(fh, `${this.path(name)}.lock`)
  }

  /**
   * Write one record atomically: tmp, synced, then rename(2). With
   * `lock`, the record's lock this write must still hold when it
   * renames, it resolves false and writes nothing once that lock is lost.
   */
  private async writeRecord(
    target: string,
    fields: Record<string, unknown>,
    lock?: FileHandle,
  ): Promise<boolean> {
    let tmp: string
    let fh: FileHandle
    for (let attempt = 0; ; attempt++) {
      tmp = path.join(this.dir, `.${randomUUID()}.tmp`)
      try {
        fh = await open(tmp, 'wx')
        break
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= TEMP_RETRIES) throw err
      }
    }
    let staged = true
    try {
      try {
        await fh.writeFile(JSON.stringify(fields))
        await fh.sync()
      } finally {
        await fh.close()
      }
      if (lock !== undefined && !(await owns(lock, `${target}.lock`))) return false
      await rename(tmp, target)
      staged = false
      return true
    } finally {
      if (staged) await unlink(tmp)
    }
  }
}
