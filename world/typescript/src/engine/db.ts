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

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { SnapshotError } from './errors.ts'
import { open } from './sql.ts'
import type { SeedReport } from './types.ts'
import { runId } from './tenant.ts'

export interface PoolOptions {
  service: string
  schema: string
}

const SIDECARS = ['-journal', '-wal', '-shm']

function unlink(file: string): void {
  for (const suffix of ['', ...SIDECARS]) rmSync(`${file}${suffix}`, { force: true })
}

// The schema's tables, made in a new file. Measured on this repo: 3 to 15 ms,
// and a file copy is ~1ms, so the tables are made ONCE into a template file
// per pool and every run file is a copy of it.
function makeTables(schema: string, target: string): void {
  const db = open(target)
  try {
    db.exec(readFileSync(schema, 'utf8'))
  } finally {
    db.close()
  }
}

// The template file and the seed report it would have produced. The report
// rides along because /reset answers with it, and a run served from a copy
// never ran the seed that counts the rows.
export interface SeededTemplate {
  file: string
  rows: SeedReport[]
}

// One SQLite FILE per run, keyed by run name. This is the isolation level that
// lets two runs share a process; the tenant column is the other one and lives
// inside a file.
export class RunPool {
  readonly service: string
  readonly schema: string
  readonly root: string
  private readonly internal: string
  private readonly handles = new Map<string, DatabaseSync>()
  private readonly seeded = new Map<string, Promise<SeededTemplate>>()
  private readonly seedKeys = new Map<string, string>()
  private builds = 0
  private template: string | null = null

  constructor(opts: PoolOptions) {
    this.service = opts.service
    this.schema = opts.schema
    this.root = mkdtempSync(join(tmpdir(), `simworld-${opts.service}-${runId()}-`))
    // Templates live BESIDE the run files, not among them. A run is named by
    // the caller and its file is `<root>/<run>.db`, so a template sharing that
    // directory is only safe while no legal run name can spell one. That is
    // true today (checkName refuses a leading underscore, which is why these
    // names have one) but it is an invariant enforced in another module, and a
    // template quietly overwritten by a reset would hand later runs the wrong
    // database while still reporting the original seed. A directory the run
    // namespace cannot reach at all costs one mkdir.
    this.internal = join(this.root, '.templates')
    mkdirSync(this.internal, { recursive: true })
  }

  fileFor(run: string): string {
    return join(this.root, `${run}.db`)
  }

  has(run: string): boolean {
    return this.handles.has(run) || existsSync(this.fileFor(run))
  }

  private ensureTemplate(): string {
    if (this.template === null) {
      const path = join(this.internal, 'schema.db')
      makeTables(this.schema, path)
      this.template = path
    }
    return this.template
  }

  // The run's database, a copy of the empty template the first time the run is
  // asked for.
  sql(run: string): DatabaseSync {
    return this.handles.get(run) ?? this.openFrom(run, this.ensureTemplate())
  }

  private openFrom(run: string, template: string): DatabaseSync {
    copyFileSync(template, this.fileFor(run))
    return this.opened(run)
  }

  // The run's connection over the file already at its path. The busy timeout
  // covers a write a test holds the file's lock for from its own process.
  private opened(run: string): DatabaseSync {
    const db = open(this.fileFor(run))
    db.exec('PRAGMA busy_timeout = 5000')
    this.handles.set(run, db)
    return db
  }

  // The run's database as one consistent file: a VACUUM INTO through the run's
  // own connection. The caller holds the run's queue, so no write is half done.
  snapshot(run: string): Buffer {
    const target = join(this.internal, `snapshot-${String(this.builds++)}.db`)
    try {
      this.sql(run).prepare('VACUUM INTO ?').run(target)
      return readFileSync(target)
    } finally {
      rmSync(target, { force: true })
    }
  }

  // A run whose file is a snapshot's database. The bytes are written to a
  // file of their own and SQLite's integrity_check run on it first, so a
  // damaged or truncated snapshot is refused with the run as it was; only
  // then is the run dropped, the checked file moved to its path, and its
  // connection opened over that file rather than a copy of the template.
  async load(run: string, db: Uint8Array): Promise<DatabaseSync> {
    const checked = join(this.internal, `load-${String(this.builds++)}.db`)
    writeFileSync(checked, db)
    try {
      const probe = open(checked)
      let found: string
      try {
        const rows = probe.prepare('PRAGMA integrity_check').all()
        found = rows.map((row) => String(Object.values(row)[0])).join('; ')
      } finally {
        probe.close()
      }
      if (found !== 'ok') throw new SnapshotError(`a snapshot db is damaged: ${found}`)
    } catch (err: unknown) {
      unlink(checked)
      if ((err as { code?: string }).code === 'ERR_SQLITE_ERROR') {
        throw new SnapshotError(`a snapshot db does not open: ${(err as Error).message}`)
      }
      throw err
    }
    for (const suffix of SIDECARS) rmSync(`${checked}${suffix}`, { force: true })
    await this.drop(run)
    renameSync(checked, this.fileFor(run))
    return this.opened(run)
  }

  // A run whose seed is already on disk costs a file copy instead of a seed.
  // The template is built ONCE per key, in a throwaway database that is CLOSED
  // before the file is copied, so the copy holds every commit of the seed.
  //
  // Only NEW runs can use it. An existing run is reset by deleting its named
  // tenants and reseeding them, because recreating its file would destroy the
  // other tenants living in it, which is the whole reason a scoped reset
  // exists.
  // The IN-FLIGHT build is cached, not just the finished one. Router.enqueue
  // serializes per RUN, so two fresh runs sharing a fixture is the ordinary
  // parallel-host case rather than a corner: with only the finished template
  // cached, both callers saw the miss before either could store a result, and
  // each paid a full seed and left an orphaned template file behind. Storing
  // the promise means the second caller awaits the first caller's build.
  private seededTemplate(
    key: string,
    seed: (sql: DatabaseSync) => Promise<SeedReport[]>,
  ): Promise<SeededTemplate> {
    const live = this.seeded.get(key)
    if (live !== undefined) return live
    const made = this.buildTemplate(seed)
    this.seeded.set(key, made)
    // A failed build must not be remembered, or every later run with this key
    // replays the same rejection instead of retrying the seed.
    made.catch(() => {
      if (this.seeded.get(key) === made) this.seeded.delete(key)
    })
    return made
  }

  // The throwaway is NOT a run, so it is built without ever entering the run
  // registry or the run directory: `runs()` then never reports an internal
  // build to whoever is polling /_world/health.
  private async buildTemplate(
    seed: (sql: DatabaseSync) => Promise<SeedReport[]>,
  ): Promise<SeededTemplate> {
    // Taken ONCE, before the first await, and used for both names. Reading the
    // counter again after the seed gave two concurrent builds the same number,
    // so two different keys could write the same template file and the second
    // silently handed the first key's later runs another fixture's database.
    const n = String(this.builds++)
    const scratch = join(this.internal, `build-${n}.db`)
    copyFileSync(this.ensureTemplate(), scratch)
    const sql = open(scratch)
    try {
      const rows = await seed(sql)
      sql.close()
      const file = join(this.internal, `seeded-${n}.db`)
      copyFileSync(scratch, file)
      return { file, rows }
    } finally {
      // Also on the failure path. The rejected promise is evicted so a later
      // reset retries, so without this every retry left another open database
      // and another set of SQLite files behind until disposal.
      if (sql.isOpen) sql.close()
      unlink(scratch)
    }
  }

  async sqlFromSeeded(
    run: string,
    key: string,
    seed: (sql: DatabaseSync) => Promise<SeedReport[]>,
  ): Promise<{ sql: DatabaseSync; rows: SeedReport[] }> {
    // Register before awaiting the build, so another run dropping its last
    // reference cannot unlink a template this run is about to copy.
    this.seedKeys.set(run, key)
    try {
      const template = await this.seededTemplate(key, seed)
      const sql = this.handles.get(run) ?? this.openFrom(run, template.file)
      return { sql, rows: template.rows }
    } catch (err: unknown) {
      await this.releaseSeed(run)
      throw err
    }
  }

  private async releaseSeed(run: string): Promise<void> {
    const key = this.seedKeys.get(run)
    this.seedKeys.delete(run)
    if (key === undefined || [...this.seedKeys.values()].includes(key)) return
    const pending = this.seeded.get(key)
    this.seeded.delete(key)
    if (pending !== undefined) rmSync((await pending).file, { force: true })
  }

  // /reset recreates the run rather than deleting rows: a copy of the
  // template is one syscall and cannot leave a table the fake forgot to clear.
  async recreate(run: string): Promise<DatabaseSync> {
    await this.drop(run)
    return this.sql(run)
  }

  async drop(run: string): Promise<void> {
    this.close(run)
    unlink(this.fileFor(run))
    await this.releaseSeed(run)
  }

  close(run: string): void {
    this.handles.get(run)?.close()
    this.handles.delete(run)
  }

  runs(): string[] {
    return [...this.handles.keys()].sort()
  }

  dispose(): void {
    for (const run of [...this.handles.keys()]) this.close(run)
    rmSync(this.root, { recursive: true, force: true })
    this.template = null
    this.seeded.clear()
    this.seedKeys.clear()
  }
}
