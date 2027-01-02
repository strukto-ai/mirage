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

import { checkMemory, type SpoolFactory, type SpoolStore } from '@struktoai/mirage-core/io/memory'
import { turn } from '@struktoai/mirage-core/io/yield_budget'

/** What scratch needs of a Durable Object's `ctx.storage`. */
export interface ScratchStorage {
  readonly sql: {
    exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] }
  }
}

/** A driver whose Durable Object keeps scratch for the workspace on it. */
export interface ScratchDriver {
  scratch(): SpoolFactory
}

// An object is billed for each row it writes, and a row holds 2 MB at most.
const BLOCK = 1024 * 1024
const PREFIX = 'mirage_spool_'

const swept = new WeakSet()
let made = 0

function bytesOf(value: unknown): Uint8Array<ArrayBuffer> {
  return new Uint8Array(value as ArrayBuffer)
}

/**
 * One spool in a table of its own, in blocks that each fill a row. The last
 * block stays in memory until it is full, so a spool read as it is filled
 * writes no row twice. The table is dropped with the spool, which bills no
 * row, where deleting its rows would bill each.
 */
class ObjectSpool implements SpoolStore {
  private length = 0
  private rows = 0
  private readonly tail = new Uint8Array(BLOCK)

  constructor(
    private readonly sql: ScratchStorage['sql'],
    private readonly table: string,
  ) {
    sql.exec(`CREATE TABLE ${table} (block INTEGER PRIMARY KEY, data BLOB NOT NULL)`)
  }

  async write(at: number, data: Uint8Array): Promise<void> {
    for (let done = 0; done < data.length;) {
      const block = Math.floor((at + done) / BLOCK)
      const start = (at + done) % BLOCK
      const part = data.subarray(done, done + BLOCK - start)
      if (block < this.rows) this.patch(block, start, part)
      else {
        this.tail.set(part, start)
        if (start + part.length === BLOCK) {
          this.sql.exec(`INSERT INTO ${this.table} VALUES (?, ?)`, block, this.tail.buffer)
          this.rows += 1
          // The object commits what it wrote only as its loop turns.
          await turn('timer')
        }
      }
      done += part.length
    }
    this.length = Math.max(this.length, at + data.length)
  }

  read(offset: number, size: number): Promise<Uint8Array> {
    const end = Math.min(this.length, offset + size)
    const out = new Uint8Array(Math.max(0, end - offset))
    for (let at = offset; at < end;) {
      const start = at % BLOCK
      const count = Math.min(BLOCK - start, end - at)
      out.set(this.window(Math.floor(at / BLOCK), start, count), at - offset)
      at += count
    }
    return Promise.resolve(out)
  }

  /** The whole spool in memory, which `max_memory` bounds: a stream here has no length to upload by. */
  async body(): Promise<Uint8Array> {
    checkMemory(this.length)
    return this.read(0, this.length)
  }

  close(): Promise<void> {
    this.sql.exec(`DROP TABLE ${this.table}`)
    return Promise.resolve()
  }

  private window(block: number, start: number, count: number): Uint8Array {
    if (block === this.rows) return this.tail.subarray(start, start + count)
    const [row] = this.sql
      .exec(
        `SELECT substr(data, ?, ?) AS data FROM ${this.table} WHERE block = ?`,
        start + 1,
        count,
        block,
      )
      .toArray()
    return bytesOf(row?.data)
  }

  private patch(block: number, start: number, part: Uint8Array): void {
    const data = new Uint8Array(BLOCK)
    data.set(this.window(block, 0, BLOCK))
    data.set(part, start)
    this.sql.exec(`UPDATE ${this.table} SET data = ? WHERE block = ?`, data.buffer, block)
  }
}

/**
 * Scratch for the spools of a workspace in a Durable Object, in the object's
 * own storage. An object that stopped while a command ran left its tables
 * behind, which the first call of its next run drops.
 */
export function objectScratch(storage: ScratchStorage): SpoolFactory {
  const { sql } = storage
  // The databases of one object each wrap its storage, over the same `sql`.
  // Some storages answer a new `sql` each time.
  const backing = storage.sql === sql ? sql : storage
  if (!swept.has(backing)) {
    swept.add(backing)
    const left = sql.exec(`SELECT name FROM sqlite_master WHERE name GLOB '${PREFIX}*'`).toArray()
    for (const { name } of left) sql.exec(`DROP TABLE ${String(name)}`)
  }
  return () => Promise.resolve(new ObjectSpool(sql, `${PREFIX}${String(++made)}`))
}
