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
import { SyncArchiveError } from '../../io/errors.ts'
import {
  ARCHIVE_ENTRY_LIMIT,
  ARCHIVE_HEADER_BYTES,
  type ArchiveControl,
  type ArchiveEnd,
  type ArchiveEntry,
  type ArchiveRecord,
  decodeArchive,
  encodeArchive,
  fitsArchive,
  fitsLinkTarget,
} from '../../io/sync_archive.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { Digest } from '../../utils/hash.ts'
import { getLogger } from '../../utils/log.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { SqlRow, SqlStatement, SqlValue, SyncSqlDriver } from '../../vfs/sql/types.ts'
import { invalidateUsage } from './fs/capacity.ts'
import {
  DIR,
  FILE,
  FLUSH_BYTES,
  LINK,
  MAX_PARAMS,
  MAX_SYNC_MTIME_NS,
  READ_BYTES,
  ROOT_INO,
} from './constants.ts'
import { readBytes } from './data.ts'
import { dropInodes, type Inode } from './inode.ts'
import { pathsBelow } from './path.ts'
import { readInodeStream } from './fs/stream.ts'

const logger = getLogger('mirage.core.sql.sync')

/** The layout of the sync tables this module reads and writes. */
export const SYNC_SCHEMA_VERSION = 1

/** The permission bits a directory without a `sync_attr` row has. */
export const DEFAULT_DIR_PERM = 0o755

/** The permission bits a file without a `sync_attr` row has. */
export const DEFAULT_FILE_PERM = 0o644

/**
 * The tables a synced SQLite database holds beside the tree, made on
 * activation and never on an unsynced mount:
 * - `sync_state`, one row: the head revision, the replica, the lease and
 *   its phase, the last receipt and any loss;
 * - `sync_attr`, per inode: permission bits, a link's target and how many
 *   times its mtime was set by hand;
 * - `sync_token`, per path: the host token the replica was last brought to,
 *   at `token_rev`, whose entry count and sizes the `tree_` columns keep;
 * - `sync_stash`, archive blocks of a stale capture.
 */
const SYNC_TABLES: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS sync_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    root_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('lifecycle', 'command')),
    head_rev INTEGER NOT NULL CHECK (head_rev >= 0),
    host_dirty INTEGER NOT NULL CHECK (host_dirty IN (0, 1)),
    generation INTEGER NOT NULL CHECK (generation >= 0),
    phase TEXT NOT NULL CHECK (phase IN ('clean', 'dirty', 'flushing', 'unconfirmed_loss')),
    epoch INTEGER NOT NULL CHECK (epoch >= 0),
    machine TEXT, sandbox_id TEXT, incarnation TEXT,
    base_rev INTEGER, attempt TEXT, patch TEXT, armed_from TEXT, discard TEXT,
    scratch TEXT NOT NULL,
    token_rev INTEGER, tree_entries INTEGER, tree_header_bytes INTEGER, tree_bytes INTEGER,
    last_receipt TEXT,
    unpublished INTEGER NOT NULL DEFAULT 0 CHECK (unpublished >= 0),
    loss TEXT,
    CHECK (phase <> 'clean' OR (attempt IS NULL AND base_rev IS NULL)),
    CHECK (phase <> 'dirty' OR (base_rev IS NOT NULL AND incarnation IS NOT NULL)),
    CHECK (phase <> 'flushing' OR attempt IS NOT NULL))`,
  `CREATE TABLE IF NOT EXISTS sync_attr (
    ino INTEGER PRIMARY KEY, perm INTEGER, link_target TEXT,
    mtime_generation INTEGER NOT NULL DEFAULT 0)`,
  'CREATE TABLE IF NOT EXISTS sync_token (path TEXT PRIMARY KEY, token TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS sync_stash (
    attempt TEXT NOT NULL, block INTEGER NOT NULL, data BLOB NOT NULL, expires INTEGER,
    PRIMARY KEY (attempt, block))`,
]

const STATE_COLUMNS = `schema_version, root_id, mode, head_rev, host_dirty, generation, phase,
  epoch, machine, sandbox_id, incarnation, base_rev, attempt, patch, armed_from, discard,
  scratch, token_rev, tree_entries, tree_header_bytes, tree_bytes, last_receipt, unpublished, loss`

/** Every entry of the tree with its inode row and attributes, by root-relative path. */
const TREE_ROWS = `WITH RECURSIVE tree (ino, rel) AS (
    SELECT ino, name FROM fs_dentry WHERE parent_ino = ${String(ROOT_INO)}
    UNION ALL
    SELECT d.ino, t.rel || '/' || d.name FROM fs_dentry d JOIN tree t ON d.parent_ino = t.ino)
  SELECT t.rel, i.ino, i.mode, i.size, i.mtime, i.mtime_nsec,
    a.perm, a.link_target, a.mtime_generation
  FROM tree t JOIN fs_inode i ON i.ino = t.ino LEFT JOIN sync_attr a ON a.ino = i.ino`

/** The highest inode number the database ever gave, past which a stage numbers its own. */
const TOP_INO = `SELECT MAX(
    COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'fs_inode'), 0),
    COALESCE((SELECT MAX(ino) FROM fs_inode), 0)) AS top`

/**
 * Inodes no entry names, other than the root: a stage a crash left, or bodies
 * a splice unnamed. A registered atomic write's stage is left to its writer,
 * or to the sweep of a later atomic write.
 */
const UNNAMED = `SELECT i.ino FROM fs_inode i
  WHERE i.ino <> ${String(ROOT_INO)} AND NOT EXISTS (SELECT 1 FROM fs_dentry d WHERE d.ino = i.ino)
    AND NOT EXISTS (SELECT 1 FROM fs_config c WHERE c.key = 'stage:' || CAST(i.ino AS TEXT))
  LIMIT 500`

/** A lease phase. Mirrors Python's `SyncPhase`. */
export type SyncPhase = 'clean' | 'dirty' | 'flushing' | 'unconfirmed_loss'

/** Which trigger publishes the root. Mirrors Python's `SyncMode`. */
export type SyncMode = 'lifecycle' | 'command'

/** Why a seal may stand as its run's boundary. Mirrors Python's `SealProof`. */
export type SealProof = 'empty' | 'frozen'

/**
 * A host patch queued with an arm: the replica goes from revision `base` to
 * `target` by the archive whose transfer digest is `sha256`. Mirrors
 * Python's `HostPatch`.
 */
export interface HostPatch {
  readonly base: number
  readonly target: number
  readonly sha256: string
}

/** The replica a lease names. Mirrors Python's `Replica`. */
export interface Replica {
  readonly machine: string
  readonly sandboxId: string
  readonly incarnation: string
}

/**
 * What a confirmed publication records for its run, and what the guest's
 * ACK repeats. Mirrors Python's `SyncReceipt`.
 */
export interface SyncReceipt {
  readonly attempt: string
  readonly epoch: number
  readonly base: number
  readonly sha256: string
  readonly revision: number
  readonly exit: number | null
  readonly proof: SealProof
  readonly outcome: 'published' | 'noop'
  readonly image: boolean
}

// Why the store refused a seal: `limit` or `quota` for a tree too big,
// `path` or `field` for an entry no replica holds.
type Refusal = 'limit' | 'quota' | 'path' | 'field'

/**
 * A seal the store refused, which the next run's `pre` names to drop, and
 * the code it was refused with. Mirrors Python's `SyncDiscard`.
 */
export interface SyncDiscard {
  readonly attempt: string
  readonly sha256: string
  readonly code: Refusal
}

/**
 * The durable record of a replica lost while its changes were unpublished:
 * the revision the store holds, the epoch and sandbox lost, when, and how
 * many runs' changes were lost with it. Mirrors Python's `SyncLoss`.
 */
export interface SyncLoss {
  readonly revision: number
  readonly epoch: number
  readonly sandbox: string | null
  readonly at: string
  readonly runs: number
}

/**
 * The size of the tree at the token baseline, as the restorable limit and
 * the capacity read it: its entries, their hydrate header bytes, and its
 * files' bytes. Mirrors Python's `TreeTotals`.
 */
export interface TreeTotals {
  readonly entries: number
  readonly headerBytes: number
  readonly bytes: number
}

/** The decoded `sync_state` row. Mirrors Python's `SyncState`. */
export interface SyncState {
  readonly rootId: string
  readonly mode: SyncMode
  readonly headRev: number
  readonly hostDirty: boolean
  readonly generation: number
  readonly phase: SyncPhase
  readonly epoch: number
  readonly replica: Replica | null
  readonly baseRev: number | null
  readonly attempt: string | null
  readonly patch: HostPatch | null
  readonly discard: SyncDiscard | null
  readonly scratch: string
  readonly tokenRev: number | null
  readonly totals: TreeTotals | null
  readonly lastReceipt: SyncReceipt | null
  readonly unpublished: number
  readonly loss: SyncLoss | null
}

/** A sealed capture as the guest reports it. Mirrors Python's `SealRecord`. */
export interface SealRecord {
  readonly attempt: string
  readonly epoch: number
  readonly base: number
  /** The digest of the whole archive, as its transfer carries it. */
  readonly sha256: string
  readonly exit: number | null
  readonly proof: SealProof
  readonly image: boolean
}

/** How a publication ended. Mirrors Python's `Publication`. */
export type Publication =
  | { readonly outcome: 'published' | 'noop'; readonly receipt: SyncReceipt }
  | { readonly outcome: 'refused'; readonly code: Refusal }

/** An archive that brings a replica from revision `base` (none for a hydrate) to `target`. Mirrors Python's `ReplicaArchive`. */
export interface ReplicaArchive {
  readonly base: number | null
  readonly target: number
  readonly archive: AsyncIterable<Uint8Array>
}

/** The lease does not hold what the operation requires; nothing changed. Mirrors Python's `SyncFenced`. */
export class SyncFenced extends Error {
  readonly code = 'fenced'
  constructor(message: string) {
    super(message)
    this.name = 'SyncFenced'
  }
}

/** Durable state that contradicts itself, or an archive that is not its seal's. Mirrors Python's `SyncIntegrityError`. */
export class SyncIntegrityError extends Error {
  readonly code = 'integrity'
  constructor(message: string) {
    super(message)
    this.name = 'SyncIntegrityError'
  }
}

type Kind = 'directory' | 'file' | 'symlink'

/** One entry of the tree. */
interface TreeNode {
  readonly ino: number
  readonly kind: Kind
  readonly perm: number
  readonly size: number
  readonly mtime: number
  readonly nsec: number
  readonly generation: number
  readonly target: string | null
}

/** A capture's effect on the tree: the tree it leaves, its statements, the inodes it unnamed and the paths it touched. */
interface Splice {
  readonly tree: Map<string, TreeNode>
  readonly statements: SqlStatement[]
  readonly unnamed: number[]
  readonly touched: Set<string>
}

/** A guard on the singleton row: the batch fails whole unless `condition` holds. */
interface Condition {
  readonly sql: string
  readonly params: readonly SqlValue[]
}

function nodeOf(row: SqlRow): TreeNode {
  const mode = Number(row.mode)
  const kind: Kind = mode === DIR ? 'directory' : mode === LINK ? 'symlink' : 'file'
  const perm = row.perm === null || row.perm === undefined ? null : Number(row.perm)
  return {
    ino: Number(row.ino),
    kind,
    perm: perm ?? (kind === 'directory' ? DEFAULT_DIR_PERM : DEFAULT_FILE_PERM),
    size: Number(row.size ?? 0),
    mtime: Number(row.mtime ?? 0),
    nsec: Number(row.mtime_nsec ?? 0),
    generation: Number(row.mtime_generation ?? 0),
    target:
      row.link_target === null || row.link_target === undefined ? null : String(row.link_target),
  }
}

/**
 * The host token of one entry: every field a host change moves, so a
 * replica brought to a tree sees each path whose token differs. A file
 * rewritten in place moves its mtime, and one whose mtime was set back
 * moves its generation.
 */
function tokenOf(node: TreeNode): string {
  return [
    node.kind,
    node.ino,
    `${String(node.mtime)}.${String(node.nsec).padStart(9, '0')}`,
    node.generation,
    node.size,
    node.perm,
    node.target ?? '',
  ].join(':')
}

/** The entry a host token describes. */
function nodeOfToken(token: string): TreeNode {
  const [kind, ino, stamp, generation, size, perm, ...target] = token.split(':')
  const [mtime, nsec] = (stamp ?? '0.0').split('.')
  return {
    ino: Number(ino),
    kind: kind as Kind,
    perm: Number(perm),
    size: Number(size),
    mtime: Number(mtime),
    nsec: Number(nsec),
    generation: Number(generation),
    target: kind === 'symlink' ? target.join(':') : null,
  }
}

function mtimeNs(node: TreeNode): bigint {
  return BigInt(node.mtime) * 1_000_000_000n + BigInt(node.nsec)
}

function splitNs(ns: bigint): [number, number] {
  return [Number(ns / 1_000_000_000n), Number(ns % 1_000_000_000n)]
}

function parentOf(path: string): string {
  const at = path.lastIndexOf('/')
  return at === -1 ? '' : path.slice(0, at)
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

/** The bytes in one entry's canonical hydrate header. */
function headerBytes(path: string, node: TreeNode): number {
  const quoted = utf8Length(JSON.stringify(path))
  const stamp = String(mtimeNs(node))
  switch (node.kind) {
    case 'directory':
      return (
        quoted +
        `{"mode":${String(node.perm)},"mtimeNs":"${stamp}","path":,"type":"directory"}`.length
      )
    case 'file':
      return (
        quoted +
        `{"mode":${String(node.perm)},"mtimeNs":"${stamp}","path":,"sha256":"${'0'.repeat(64)}","size":${String(node.size)},"type":"file"}`
          .length
      )
    case 'symlink':
      return (
        quoted +
        utf8Length(JSON.stringify(node.target ?? '')) +
        '{"path":,"target":,"type":"symlink"}'.length
      )
  }
}

/** The totals of `tree`. */
function totalsOf(tree: ReadonlyMap<string, TreeNode>): TreeTotals {
  let headerTotal = 0
  let bytes = 0
  for (const [path, node] of tree) {
    headerTotal += headerBytes(path, node)
    if (node.kind === 'file') bytes += node.size
  }
  return { entries: tree.size, headerBytes: headerTotal, bytes }
}

/** `totals` after a splice: less each touched path's entry before it, plus its entry after. */
function totalsAfter(
  totals: TreeTotals,
  before: ReadonlyMap<string, TreeNode>,
  splice: Splice,
): TreeTotals {
  let { entries, headerBytes: headerTotal, bytes } = totals
  for (const path of splice.touched) {
    const old = before.get(path)
    const now = splice.tree.get(path)
    if (old !== undefined) {
      entries -= 1
      headerTotal -= headerBytes(path, old)
      if (old.kind === 'file') bytes -= old.size
    }
    if (now !== undefined) {
      entries += 1
      headerTotal += headerBytes(path, now)
      if (now.kind === 'file') bytes += now.size
    }
  }
  return { entries, headerBytes: headerTotal, bytes }
}

function totalsParams(totals: TreeTotals): number[] {
  return [totals.entries, totals.headerBytes, totals.bytes]
}

/** Whether `root` at `revision` fits one hydrate archive's wire limits. */
function fitsOneArchive(totals: TreeTotals, root: string, revision: number): boolean {
  if (
    totals.entries > ARCHIVE_ENTRY_LIMIT ||
    !Number.isSafeInteger(totals.bytes) ||
    !Number.isSafeInteger(revision)
  ) {
    return false
  }
  const control: ArchiveControl = {
    type: 'control',
    purpose: 'hydrate',
    root,
    incarnation: '0'.repeat(32),
    epoch: null,
    attempt: null,
    base: null,
    target: revision,
  }
  const end: ArchiveEnd = {
    type: 'end',
    count: totals.entries,
    bytes: totals.bytes,
    sha256: '0'.repeat(64),
  }
  return (
    totals.headerBytes + utf8Length(JSON.stringify(control)) + utf8Length(JSON.stringify(end)) <=
    ARCHIVE_HEADER_BYTES
  )
}

function parsed(value: SqlValue | undefined): unknown {
  return value === null || value === undefined ? null : JSON.parse(String(value))
}

/** Paths in archive order: component by component, by code point (as UTF-8 bytes order them). */
function comparePaths(a: string, b: string): number {
  const left = a.split('/')
  const right = b.split('/')
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    const order = compareCodePoints(left[i] ?? '', right[i] ?? '')
    if (order !== 0) return order
  }
  return left.length - right.length
}

/**
 * `INSERT` that voids the batch unless the state row holds `condition`: it
 * would add a second row 1, or a row with no phase where the row is gone,
 * and the table refuses both.
 */
function predicate(condition: Condition): SqlStatement {
  return {
    sql: `INSERT INTO sync_state (id, phase) SELECT 1, NULL
      WHERE NOT EXISTS (SELECT 1 FROM sync_state WHERE id = 1 AND (${condition.sql}))`,
    params: condition.params,
  }
}

/** The lease holding run `state.attempt` at `state`'s epoch, head and replica. */
function armedAt(state: SyncState): Condition {
  return {
    sql: `phase = 'dirty' AND epoch = ? AND attempt = ? AND base_rev = ? AND head_rev = ?
      AND incarnation = ?`,
    params: [
      state.epoch,
      state.attempt,
      state.headRev,
      state.headRev,
      state.replica?.incarnation ?? null,
    ],
  }
}

/** Statements that delete `inos`' rows from `table`, at most `MAX_PARAMS` a statement. */
function perInodes(table: string, inos: readonly number[]): SqlStatement[] {
  const out: SqlStatement[] = []
  for (let i = 0; i < inos.length; i += MAX_PARAMS) {
    const batch = inos.slice(i, i + MAX_PARAMS)
    out.push({
      sql: `DELETE FROM ${table} WHERE ino IN (${batch.map(() => '?').join(', ')})`,
      params: batch,
    })
  }
  return out
}

/**
 * The publication engine of one synced SQLite database rooted at `/`: its
 * sync tables, the lease, the guarded batch that splices a sealed capture
 * into the tree with its receipt and the lease's next phase, and the host
 * patches and hydrate archives that bring a replica to the store's head.
 * Every method assumes the caller holds the root's exclusive permit.
 * Mirrors Python's `SqlSync`.
 */
export class SqlSync {
  /**
   * @param accessor the mount's database, served from `/`
   * @param driver the accessor's own driver, proven its exclusive owner
   * @param capacity the most bytes the named tree's files may hold, or null
   */
  constructor(
    readonly accessor: SqlAccessor,
    readonly driver: SyncSqlDriver,
    readonly capacity: number | null = null,
  ) {
    if (driver !== accessor.driver) {
      throw new SyncIntegrityError("the sync driver is not the accessor's own")
    }
  }

  /**
   * Make the sync tables and the state row, or check the ones there, and
   * reclaim what an interrupted publication left. The driver proves it owns
   * the database before anything changes. The accessor's ops then read and
   * write permission bits, links and mtime generations.
   *
   * @param rootId the root's identity, fixed when the row is first made
   * @param mode the trigger that publishes it
   * @param scratch the exclude and include rules, as the guest reads them
   */
  async activate(rootId: string, mode: SyncMode, scratch: string): Promise<SyncState> {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(rootId)) {
      throw new SyncIntegrityError('invalid sync archive root identifier')
    }
    if (this.accessor.root !== '/') {
      throw new SyncIntegrityError(
        `a synced mount serves the whole database, not ${this.accessor.root}`,
      )
    }
    await this.driver.sync()
    if (!this.driver.exclusive) {
      throw new SyncIntegrityError('the sync driver does not own its database')
    }
    const aliased = await this.accessor.query(
      'SELECT 1 FROM fs_dentry GROUP BY ino HAVING COUNT(*) > 1 LIMIT 1',
    )
    if (aliased.length > 0) throw new SyncIntegrityError('the tree names an inode twice')
    const [seconds, nanoseconds] = splitNs(MAX_SYNC_MTIME_NS)
    const invalid = await this.accessor.query(
      `SELECT 1 FROM fs_dentry d JOIN fs_inode i ON i.ino = d.ino
       WHERE i.mode IN (?, ?) AND
         (i.mtime < 0 OR i.mtime > ? OR (i.mtime = ? AND i.mtime_nsec > ?)) LIMIT 1`,
      [DIR, FILE, seconds, seconds, nanoseconds],
    )
    if (invalid.length > 0) {
      throw new SyncIntegrityError('the tree has an mtime outside the archive range')
    }
    const invalidNames = await this.accessor.query(
      `SELECT 1 FROM fs_dentry WHERE name IN ('', '.', '..')
       OR instr(name, '/') > 0 OR instr(name, char(0)) > 0 LIMIT 1`,
    )
    if (
      invalidNames.length > 0 ||
      !(await pathsBelow(this.accessor, ROOT_INO)).every((rel) => fitsArchive(rel.split('/')))
    ) {
      throw new SyncIntegrityError('the tree has an invalid archive path')
    }
    await this.accessor.batch([
      ...SYNC_TABLES.map((sql) => ({ sql })),
      {
        sql: `INSERT INTO sync_state (id, schema_version, root_id, mode, head_rev, host_dirty,
          generation, phase, epoch, scratch)
          SELECT 1, ?, ?, ?, 0, 0, 0, 'clean', 0, ?
          WHERE NOT EXISTS (SELECT 1 FROM sync_state WHERE id = 1)`,
        params: [SYNC_SCHEMA_VERSION, rootId, mode, scratch],
      },
    ])
    const state = await this.state()
    if (state.rootId !== rootId || state.mode !== mode) {
      throw new SyncIntegrityError(
        `database belongs to root ${state.rootId} (${state.mode}), not ${rootId} (${mode})`,
      )
    }
    if (state.scratch !== scratch) {
      await this.accessor.batch([
        { sql: 'UPDATE sync_state SET scratch = ? WHERE id = 1', params: [scratch] },
      ])
    }
    this.accessor.markSynced()
    await this.reclaim()
    await this.driver.sync()
    return this.state()
  }

  /** The state row as it stands. */
  async state(): Promise<SyncState> {
    const row = (
      await this.accessor.query(`SELECT ${STATE_COLUMNS} FROM sync_state WHERE id = 1`)
    )[0]
    if (row === undefined) throw new SyncIntegrityError('sync_state has no row')
    if (Number(row.schema_version) !== SYNC_SCHEMA_VERSION) {
      throw new SyncIntegrityError(`unsupported sync schema ${String(row.schema_version)}`)
    }
    const text = (value: SqlValue | undefined): string | null =>
      value === null || value === undefined ? null : String(value)
    const count = (value: SqlValue | undefined): number | null =>
      value === null || value === undefined ? null : Number(value)
    const machine = text(row.machine)
    const incarnation = text(row.incarnation)
    return {
      rootId: String(row.root_id),
      mode: String(row.mode) as SyncMode,
      headRev: Number(row.head_rev),
      hostDirty: Number(row.host_dirty) === 1,
      generation: Number(row.generation),
      phase: String(row.phase) as SyncPhase,
      epoch: Number(row.epoch),
      replica:
        machine === null || incarnation === null
          ? null
          : { machine, sandboxId: text(row.sandbox_id) ?? '', incarnation },
      baseRev: count(row.base_rev),
      attempt: text(row.attempt),
      patch: parsed(row.patch) as HostPatch | null,
      discard: parsed(row.discard) as SyncDiscard | null,
      scratch: String(row.scratch),
      tokenRev: count(row.token_rev),
      totals:
        row.tree_entries === null || row.tree_entries === undefined
          ? null
          : {
              entries: Number(row.tree_entries),
              headerBytes: Number(row.tree_header_bytes),
              bytes: Number(row.tree_bytes),
            },
      lastReceipt: parsed(row.last_receipt) as SyncReceipt | null,
      unpublished: Number(row.unpublished),
      loss: parsed(row.loss) as SyncLoss | null,
    }
  }

  /**
   * Run `statements` in one batch behind `condition`, then confirm them. A
   * batch the condition voided is `SyncFenced`.
   */
  private async guarded(
    condition: Condition,
    statements: readonly SqlStatement[],
    options?: { changesUsage: boolean },
  ): Promise<void> {
    try {
      await this.accessor.batch([predicate(condition), ...statements])
    } catch (err) {
      const row = (
        await this.accessor.query(
          `SELECT CASE WHEN ${condition.sql} THEN 1 ELSE 0 END AS holds FROM sync_state WHERE id = 1`,
          condition.params,
        )
      )[0]
      if (Number(row?.holds) !== 1)
        throw new SyncFenced(`the lease moved under the batch: ${String(err)}`)
      throw err
    } finally {
      if (options?.changesUsage === true) invalidateUsage(this.accessor.driver)
    }
    await this.driver.sync()
  }

  /**
   * A fresh admission generation, confirmed before it is used: every exec
   * and every `close_admission` takes one.
   */
  async nextGeneration(): Promise<number> {
    await this.accessor.batch([
      { sql: 'UPDATE sync_state SET generation = generation + 1 WHERE id = 1' },
    ])
    await this.driver.sync()
    return (await this.state()).generation
  }

  /**
   * Take a new head revision for a host mutation, confirmed before the
   * mutation lands, which then reaches the replica as the next patch.
   * Refused unless the lease is clean.
   */
  async markHostWrite(): Promise<number> {
    const state = await this.state()
    if (state.phase !== 'clean')
      throw new SyncFenced(`a host write needs a clean lease, not ${state.phase}`)
    await this.guarded({ sql: "phase = 'clean' AND head_rev = ?", params: [state.headRev] }, [
      { sql: 'UPDATE sync_state SET head_rev = head_rev + 1, host_dirty = 1 WHERE id = 1' },
    ])
    return state.headRev + 1
  }

  /**
   * Arm the lease for run `run` at the head it starts from, with the host
   * patch queued for it, and take its launch generation: `dirty(epoch,
   * run, base)` from `clean` (a new epoch) or from a dirty lease no run
   * holds (the same epoch). The replica must be the one the lease names,
   * holding a host-token baseline. Confirmed before the run launches.
   *
   * @param replica the replica the run executes on
   * @param run the run's identifier, used once
   * @param patch the host patch `pre` applies, or null when the replica is at the head
   */
  async arm(replica: Replica, run: string, patch: HostPatch | null): Promise<SyncState> {
    const state = await this.state()
    const free = state.phase === 'clean' || (state.phase === 'dirty' && state.attempt === null)
    if (!free)
      throw new SyncFenced(
        `cannot arm ${run}: the lease is ${state.phase} for ${String(state.attempt)}`,
      )
    if (state.replica?.incarnation !== replica.incarnation || state.tokenRev === null) {
      throw new SyncFenced(`replica ${replica.incarnation} is not the lease's hydrated replica`)
    }
    if (
      patch === null
        ? state.hostDirty
        : patch.base !== state.tokenRev || patch.target !== state.headRev
    ) {
      throw new SyncFenced(
        `the replica at ${String(state.tokenRev)} needs a patch to ${String(state.headRev)}`,
      )
    }
    const epoch = state.phase === 'clean' ? state.epoch + 1 : state.epoch
    const from = { phase: state.phase, epoch: state.epoch, base: state.baseRev }
    await this.guarded(
      {
        sql: `(phase = 'clean' OR (phase = 'dirty' AND attempt IS NULL)) AND head_rev = ?
          AND incarnation = ? AND token_rev = ?`,
        params: [state.headRev, replica.incarnation, state.tokenRev],
      },
      [
        {
          sql: `UPDATE sync_state SET phase = 'dirty', epoch = ?, attempt = ?, base_rev = head_rev,
            patch = ?, armed_from = ?, generation = generation + 1 WHERE id = 1`,
          params: [epoch, run, patch === null ? null : JSON.stringify(patch), JSON.stringify(from)],
        },
      ],
    )
    return this.state()
  }

  /**
   * Return an armed lease to the phase the arm replaced, after `pre`
   * refused run `run` before changing the replica, so an idle replica's
   * later loss is not taken for one.
   */
  async undoArm(run: string): Promise<SyncState> {
    const state = await this.state()
    if (state.phase !== 'dirty' || state.attempt !== run)
      throw new SyncFenced(`run ${run} is not armed`)
    const row = (await this.accessor.query('SELECT armed_from FROM sync_state WHERE id = 1'))[0]
    const from = parsed(row?.armed_from) as {
      phase: SyncPhase
      epoch: number
      base: number | null
    } | null
    if (from === null) throw new SyncIntegrityError(`run ${run} has no armed_from record`)
    await this.guarded({ sql: "phase = 'dirty' AND attempt = ?", params: [run] }, [
      {
        sql: `UPDATE sync_state SET phase = ?, epoch = ?, base_rev = ?, attempt = NULL,
          patch = NULL, armed_from = NULL WHERE id = 1`,
        params: [from.phase, from.epoch, from.base],
      },
    ])
    return this.state()
  }

  /**
   * Leave run `run` unpublished: the guest recorded a failure for it, or
   * the store refused its seal, which `discard` names for the next `pre`
   * to drop. The lease stays dirty with no run, and the run's host patch
   * counts as applied.
   */
  async releaseRun(run: string, discard: SyncDiscard | null): Promise<SyncState> {
    const state = await this.state()
    this.requireArmed(state, run)
    const tree = await this.tree()
    await this.guarded(armedAt(state), [
      ...(await this.allTokens(tree)),
      {
        sql: `UPDATE sync_state SET attempt = NULL, patch = NULL, armed_from = NULL, host_dirty = 0,
          token_rev = head_rev, tree_entries = ?, tree_header_bytes = ?, tree_bytes = ?, discard = ?,
          unpublished = unpublished + 1 WHERE id = 1`,
        params: [
          ...totalsParams(totalsOf(tree)),
          discard === null ? null : JSON.stringify(discard),
        ],
      },
    ])
    return this.state()
  }

  private requireArmed(state: SyncState, run: string): void {
    if (state.phase !== 'dirty' || state.attempt !== run || state.baseRev !== state.headRev) {
      throw new SyncFenced(
        `lease ${state.phase}(${String(state.epoch)}, ${String(state.attempt)}) does not hold run ${run}`,
      )
    }
  }

  /**
   * Publish the sealed capture of the armed run: stage its file bodies,
   * then in one guarded batch splice its delta (or replace the tree with
   * its image), write its receipt and the lease's next phase from the
   * seal's proof: `clean` after an empty group, `dirty(epoch + 1)` after a
   * frozen one. A capture that changes nothing keeps the head revision. A
   * replay of a confirmed publication returns its receipt, and so does a
   * batch that committed before it failed, which its own change fences. A
   * capture that names an entry no replica holds, or a tree past one
   * hydrate archive or the capacity, is refused, and its run released with
   * the seal to discard; a replay of that seal returns the refusal.
   *
   * @param recorded the seal as the guest recorded it, read once on entry
   * @param archive the seal's archive bytes
   */
  async publish(
    recorded: SealRecord,
    archive: Uint8Array | AsyncIterable<Uint8Array>,
  ): Promise<Publication> {
    const seal: SealRecord = { ...recorded }
    const state = await this.state()
    const replayed = await this.published(state, seal)
    if (replayed !== null) return replayed
    const discarded = state.discard
    if (discarded !== null && discarded.attempt === seal.attempt) {
      if (discarded.sha256 !== seal.sha256) {
        throw new SyncIntegrityError(`run ${seal.attempt} sealed another archive`)
      }
      await this.driver.sync()
      await this.reclaim()
      return { outcome: 'refused', code: discarded.code }
    }
    this.requireArmed(state, seal.attempt)
    if (seal.epoch !== state.epoch || seal.base !== state.headRev) {
      throw new SyncFenced(
        `seal ${seal.attempt} is for epoch ${String(seal.epoch)} at ${String(seal.base)}`,
      )
    }
    const expected: ArchiveControl = {
      type: 'control',
      purpose: seal.image ? 'image' : 'capture',
      root: state.rootId,
      incarnation: state.replica?.incarnation ?? '',
      epoch: seal.epoch,
      attempt: seal.attempt,
      base: seal.base,
      target: null,
    }
    let stage: Awaited<ReturnType<SqlSync['stage']>>
    try {
      stage = await this.stage(expected, seal.sha256, archive)
    } catch (err) {
      if (!(err instanceof UnholdableEntry)) throw err
      return this.refuse(seal, err.code)
    }
    const { entries, staged, next } = stage
    try {
      const known =
        state.patch === null && state.tokenRev === state.headRev && !seal.image
          ? state.totals
          : null
      const before = known === null ? await this.tree() : await this.baselineAt(entries)
      const splice = spliced(before, entries, staged, next, seal.image)
      const totals = totalsAfter(known ?? totalsOf(before), before, splice)
      const changed = entries.length > 0 || (seal.image && before.size > 0)
      const revision = changed ? state.headRev + 1 : state.headRev
      const code = !fitsOneArchive(totals, state.rootId, revision)
        ? 'limit'
        : this.capacity !== null && totals.bytes > this.capacity
          ? 'quota'
          : null
      if (code !== null) {
        const refusal = await this.refuse(seal, code)
        await this.dropFailedStage(staged)
        return refusal
      }
      const receipt: SyncReceipt = {
        attempt: seal.attempt,
        epoch: seal.epoch,
        base: seal.base,
        sha256: seal.sha256,
        revision,
        exit: seal.exit,
        proof: seal.proof,
        outcome: changed ? 'published' : 'noop',
        image: seal.image,
      }
      const successor =
        seal.proof === 'empty'
          ? { phase: 'clean', epoch: state.epoch, baseRev: null }
          : { phase: 'dirty', epoch: state.epoch + 1, baseRev: revision }
      const tokens = known === null ? await this.allTokens(splice.tree) : touchedTokens(splice)
      await this.guarded(
        armedAt(state),
        [
          ...splice.statements,
          ...tokens,
          {
            sql: `UPDATE sync_state SET head_rev = ?, host_dirty = 0, patch = NULL, armed_from = NULL,
            phase = ?, epoch = ?, attempt = NULL, base_rev = ?, token_rev = ?, tree_entries = ?,
            tree_header_bytes = ?, tree_bytes = ?, last_receipt = ?, discard = NULL, unpublished = 0
            WHERE id = 1`,
            params: [
              revision,
              successor.phase,
              successor.epoch,
              successor.baseRev,
              revision,
              ...totalsParams(totals),
              JSON.stringify(receipt),
            ],
          },
        ],
        { changesUsage: changed },
      )
      await this.drop(splice.unnamed)
      return { outcome: receipt.outcome, receipt }
    } catch (err) {
      const landed =
        err instanceof SyncFenced
          ? await this.state().then(
              (now) => this.published(now, seal),
              () => null,
            )
          : null
      if (landed !== null) return landed
      await this.dropFailedStage(staged)
      throw err
    }
  }

  /**
   * The publication the store already holds for `seal`'s run, confirmed
   * again, or null when it holds none: a replayed seal, or a batch whose
   * confirmation was lost.
   */
  private async published(state: SyncState, seal: SealRecord): Promise<Publication | null> {
    const receipt = state.lastReceipt
    if (receipt?.attempt !== seal.attempt) return null
    if (receipt.sha256 !== seal.sha256) {
      throw new SyncIntegrityError(`run ${seal.attempt} published another archive`)
    }
    await this.driver.sync()
    await this.reclaim()
    return { outcome: receipt.outcome, receipt }
  }

  /** Release the seal's run with the seal to discard, refused as `code`. */
  private async refuse(seal: SealRecord, code: Refusal): Promise<Publication> {
    await this.releaseRun(seal.attempt, { attempt: seal.attempt, sha256: seal.sha256, code })
    return { outcome: 'refused', code }
  }

  /**
   * Decode the archive into unnamed inodes, numbered past every inode the
   * database ever gave, in bounded batches; check its control record, that
   * a replica can hold each entry, and that its bytes are the ones the seal
   * names. An entry no replica holds is refused only once the bytes prove
   * to be the seal's, so a bad transfer leaves the run to retry. A failed
   * stage drops what it made.
   */
  private async stage(
    expected: ArchiveControl,
    sha256: string,
    archive: Uint8Array | AsyncIterable<Uint8Array>,
  ): Promise<{ entries: ArchiveEntry[]; staged: Map<string, TreeNode>; next: number }> {
    const chunkSize = await this.accessor.chunkSize()
    let next = Number((await this.accessor.query(TOP_INO))[0]?.top ?? 0) + 1
    let got: string | undefined
    const entries: ArchiveEntry[] = []
    const staged = new Map<string, TreeNode>()
    let pending: SqlStatement[] = []
    let bytes = 0
    const flush = async (): Promise<void> => {
      await this.accessor.batch(pending)
      pending = []
      bytes = 0
    }
    let file: { ino: number; index: number; carry: Uint8Array } | null = null
    let refusal: 'path' | 'field' | null = null
    const land = (data: Uint8Array): void => {
      if (file === null) return
      pending.push({
        sql: 'INSERT INTO fs_data (ino, chunk_index, data) VALUES (?, ?, ?)',
        params: [file.ino, file.index, data],
      })
      file.index += 1
      bytes += data.byteLength
    }
    try {
      const decoded = decodeArchive(archive, (digest) => {
        got = digest
      })
      for await (const event of decoded) {
        if (refusal !== null) continue
        if (event.type === 'control') {
          if (!sameControl(event, expected)) {
            throw new SyncFenced(`archive control ${JSON.stringify(event)} is not the seal's`)
          }
        } else if (event.type === 'body') {
          if (file === null) throw new SyncIntegrityError('a body outside a file')
          let data = event.data
          if (file.carry.byteLength > 0) {
            data = new Uint8Array(file.carry.byteLength + event.data.byteLength)
            data.set(file.carry)
            data.set(event.data, file.carry.byteLength)
          }
          let at = 0
          for (; at + chunkSize <= data.byteLength; at += chunkSize)
            land(data.slice(at, at + chunkSize))
          file.carry = data.slice(at)
          if (bytes >= FLUSH_BYTES) await flush()
        } else if (event.type !== 'end') {
          if (file !== null && file.carry.byteLength > 0) land(file.carry)
          file = null
          refusal = replicaRefusal(event)
          if (refusal !== null) continue
          entries.push(event)
          if (event.type !== 'file') continue
          const ino = next
          next += 1
          const [seconds, nanoseconds] = splitNs(event.mtimeNs)
          staged.set(event.path, {
            ino,
            kind: 'file',
            perm: event.mode,
            size: event.size,
            mtime: seconds,
            nsec: nanoseconds,
            generation: 0,
            target: null,
          })
          pending.push(
            {
              sql: 'INSERT INTO fs_inode (ino, mode, size, mtime, mtime_nsec) VALUES (?, ?, ?, ?, ?)',
              params: [ino, FILE, event.size, seconds, nanoseconds],
            },
            { sql: 'INSERT INTO sync_attr (ino, perm) VALUES (?, ?)', params: [ino, event.mode] },
          )
          if (event.size > 0) file = { ino, index: 0, carry: new Uint8Array() }
          if (pending.length >= MAX_PARAMS) await flush()
        }
      }
      if (file !== null && file.carry.byteLength > 0) land(file.carry)
      await flush()
      if (got !== sha256)
        throw new SyncIntegrityError(`archive digest ${String(got)} is not the seal's ${sha256}`)
      if (refusal !== null) throw new UnholdableEntry(refusal)
    } catch (err) {
      await this.dropFailedStage(staged)
      throw err
    }
    return { entries, staged, next }
  }

  /** Try to reclaim staged inodes while preserving the capture error. */
  private async dropFailedStage(staged: ReadonlyMap<string, TreeNode>): Promise<void> {
    try {
      await this.drop([...staged.values()].map((node) => node.ino))
    } catch {
      logger.debug?.('could not reclaim the failed capture stage')
    }
  }

  /** The named tree, by root-relative path. */
  private async tree(): Promise<Map<string, TreeNode>> {
    const tree = new Map<string, TreeNode>()
    for (const row of await this.accessor.query(TREE_ROWS)) tree.set(String(row.rel), nodeOf(row))
    return tree
  }

  /**
   * The entries a capture's paths name in the token baseline, which holds
   * the tree as the store last confirmed it: each path, its directory, and
   * everything under a directory the capture replaces.
   */
  private async baselineAt(entries: readonly ArchiveEntry[]): Promise<Map<string, TreeNode>> {
    const known = new Map<string, TreeNode>()
    const paths = new Set<string>()
    for (const entry of entries) {
      paths.add(entry.path)
      const up = parentOf(entry.path)
      if (up !== '') paths.add(up)
    }
    const list = [...paths]
    for (let i = 0; i < list.length; i += MAX_PARAMS) {
      const batch = list.slice(i, i + MAX_PARAMS)
      const rows = await this.accessor.query(
        `SELECT path, token FROM sync_token WHERE path IN (${batch.map(() => '?').join(', ')})`,
        batch,
      )
      for (const row of rows) known.set(String(row.path), nodeOfToken(String(row.token)))
    }
    for (const entry of entries) {
      if (entry.type === 'directory' || known.get(entry.path)?.kind !== 'directory') continue
      const rows = await this.accessor.query(
        'SELECT path, token FROM sync_token WHERE path > ? AND path < ?',
        [`${entry.path}/`, `${entry.path}0`],
      )
      for (const row of rows) known.set(String(row.path), nodeOfToken(String(row.token)))
    }
    return known
  }

  /** Statements that bring every path's `sync_token` row to `tree`'s token. */
  private async allTokens(tree: ReadonlyMap<string, TreeNode>): Promise<SqlStatement[]> {
    const stored = new Map<string, string>()
    for (const row of await this.accessor.query('SELECT path, token FROM sync_token')) {
      stored.set(String(row.path), String(row.token))
    }
    const out: SqlStatement[] = []
    for (const [path, node] of tree) {
      const token = tokenOf(node)
      if (stored.get(path) !== token) out.push(upsertToken(path, token))
      stored.delete(path)
    }
    for (const path of stored.keys())
      out.push({ sql: 'DELETE FROM sync_token WHERE path = ?', params: [path] })
    return out
  }

  /** Delete `inos` where no entry names them, with their bodies and attributes. */
  private async drop(inos: readonly number[]): Promise<void> {
    await this.accessor.batch(dropInodes(this.accessor, inos))
  }

  /**
   * Delete, in bounded batches, every inode no entry names, its bodies and
   * attributes: what a splice unnamed, or a stage a crash left.
   */
  private async reclaim(): Promise<void> {
    for (;;) {
      const inos = (await this.accessor.query(UNNAMED)).map((row) => Number(row.ino))
      if (inos.length === 0) break
      invalidateUsage(this.accessor.driver)
      await this.accessor.batch([
        ...perInodes('fs_data', inos),
        ...perInodes('sync_attr', inos),
        ...perInodes('fs_inode', inos),
      ])
    }
    await this.accessor.batch([
      { sql: 'DELETE FROM sync_attr WHERE ino NOT IN (SELECT ino FROM fs_inode)' },
    ])
  }

  /**
   * The host patch that brings the lease's replica from its token baseline
   * to the head: every path whose token changed, and the top-most removed
   * ones. Null when the replica is at the head. The archive streams, one
   * file's bytes at a time.
   */
  async hostPatch(replica: Replica): Promise<ReplicaArchive | null> {
    const state = await this.state()
    if (state.replica?.incarnation !== replica.incarnation || state.tokenRev === null) {
      throw new SyncFenced(`replica ${replica.incarnation} has no token baseline; hydrate it`)
    }
    if (!state.hostDirty) return null
    const tree = await this.tree()
    const stored = new Map<string, string>()
    for (const row of await this.accessor.query('SELECT path, token FROM sync_token')) {
      stored.set(String(row.path), String(row.token))
    }
    const items: { path: string; node: TreeNode | null }[] = []
    for (const path of stored.keys()) {
      if (tree.has(path)) continue
      const parent = parentOf(path)
      if (parent === '' || tree.get(parent)?.kind === 'directory') items.push({ path, node: null })
    }
    for (const [path, node] of tree)
      if (stored.get(path) !== tokenOf(node)) items.push({ path, node })
    const control: ArchiveControl = {
      type: 'control',
      purpose: 'apply',
      root: state.rootId,
      incarnation: replica.incarnation,
      epoch: null,
      attempt: null,
      base: state.tokenRev,
      target: state.headRev,
    }
    return {
      base: state.tokenRev,
      target: state.headRev,
      archive: encodeArchive(control, this.recordsOf(items)),
    }
  }

  /**
   * The whole tree at the head as a hydrate archive for a fresh replica,
   * streamed one file's bytes at a time. `hydrated` records the replica's
   * baseline once the guest confirms it.
   */
  async hydrateArchive(replica: Replica): Promise<ReplicaArchive> {
    const state = await this.state()
    const tree = await this.tree()
    const control: ArchiveControl = {
      type: 'control',
      purpose: 'hydrate',
      root: state.rootId,
      incarnation: replica.incarnation,
      epoch: null,
      attempt: null,
      base: null,
      target: state.headRev,
    }
    const items = [...tree].map(([path, node]) => ({ path, node }))
    return {
      base: null,
      target: state.headRev,
      archive: encodeArchive(control, this.recordsOf(items)),
    }
  }

  /**
   * Record that `replica` holds the tree at `revision` (a confirmed
   * hydrate): the lease names it, its token baseline is the tree's, and
   * host changes before it count as sent.
   */
  async hydrated(replica: Replica, revision: number): Promise<SyncState> {
    const state = await this.state()
    if (state.phase !== 'clean' || state.headRev !== revision) {
      throw new SyncFenced(
        `a hydrate at ${String(revision)} is not the clean head ${String(state.headRev)}`,
      )
    }
    const tree = await this.tree()
    await this.guarded({ sql: "phase = 'clean' AND head_rev = ?", params: [revision] }, [
      ...(await this.allTokens(tree)),
      {
        sql: `UPDATE sync_state SET machine = ?, sandbox_id = ?, incarnation = ?, host_dirty = 0,
          token_rev = head_rev, tree_entries = ?, tree_header_bytes = ?, tree_bytes = ?,
          discard = NULL, last_receipt = NULL, unpublished = 0 WHERE id = 1`,
        params: [
          replica.machine,
          replica.sandboxId,
          replica.incarnation,
          ...totalsParams(totalsOf(tree)),
        ],
      },
    ])
    return this.state()
  }

  /**
   * Archive records for `items`, a removal where the node is null, in path
   * order. A file up to `READ_BYTES` is read once, and those bytes give both
   * its digest and its body; a larger one is streamed twice, a window at a time.
   */
  private async *recordsOf(
    items: readonly { path: string; node: TreeNode | null }[],
  ): AsyncGenerator<ArchiveRecord> {
    const sorted = [...items].sort((a, b) => comparePaths(a.path, b.path))
    for (const { path, node } of sorted) {
      if (node === null) {
        yield { entry: { type: 'remove', path } }
      } else if (node.kind === 'directory') {
        yield { entry: { type: 'directory', path, mode: node.perm, mtimeNs: mtimeNs(node) } }
      } else if (node.kind === 'symlink') {
        yield { entry: { type: 'symlink', path, target: node.target ?? '' } }
      } else {
        const inode: Inode = {
          ino: node.ino,
          mode: FILE,
          size: node.size,
          mtime: node.mtime,
          mtimeNsec: node.nsec,
        }
        const whole = inode.size <= READ_BYTES ? await readBytes(this.accessor, inode) : null
        const digest = new Digest('sha256')
        const budget = new YieldBudget()
        let sha256: string
        try {
          for await (const chunk of whole === null
            ? readInodeStream(this.accessor, inode)
            : [whole]) {
            digest.update(chunk)
            const turn = budget.run()
            if (turn !== undefined) await turn
          }
          sha256 = digest.digest()
        } finally {
          digest.close()
        }
        yield {
          entry: {
            type: 'file',
            path,
            mode: node.perm,
            mtimeNs: mtimeNs(node),
            size: inode.size,
            sha256,
          },
          body: whole ?? readInodeStream(this.accessor, inode),
        }
      }
    }
  }
}

/**
 * An entry a capture names that no replica can hold, refused by the rule
 * the replica's own check names. `publish` refuses its seal.
 */
class UnholdableEntry extends SyncArchiveError {
  constructor(readonly code: 'path' | 'field') {
    super(code)
  }
}

/**
 * The rule an entry no replica can hold breaks, or null: `path` for a name
 * past 255 bytes, `field` for a link target that is empty or past 4095
 * bytes. The archive's rules allow both.
 */
function replicaRefusal(entry: ArchiveEntry): 'path' | 'field' | null {
  if (!fitsArchive(entry.path.split('/'))) return 'path'
  if (entry.type === 'symlink' && !fitsLinkTarget(entry.target)) return 'field'
  return null
}

function sameControl(a: ArchiveControl, b: ArchiveControl): boolean {
  return (
    a.purpose === b.purpose &&
    a.root === b.root &&
    a.incarnation === b.incarnation &&
    a.epoch === b.epoch &&
    a.attempt === b.attempt &&
    a.base === b.base &&
    a.target === b.target
  )
}

function upsertToken(path: string, token: string): SqlStatement {
  return {
    sql: 'INSERT INTO sync_token (path, token) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET token = excluded.token',
    params: [path, token],
  }
}

/** Statements that bring the `sync_token` rows of the paths a splice touched to its tree. */
function touchedTokens(splice: Splice): SqlStatement[] {
  const out: SqlStatement[] = []
  for (const path of splice.touched) {
    const node = splice.tree.get(path)
    out.push(
      node === undefined
        ? { sql: 'DELETE FROM sync_token WHERE path = ?', params: [path] }
        : upsertToken(path, tokenOf(node)),
    )
  }
  return out
}

/**
 * The tree a capture leaves, and the statements that make it from
 * `before`: an image replaces every entry; a delta removes, replaces and
 * adds the paths it names. A kept directory keeps its inode; every other
 * entry it writes is a new inode numbered from `first`, a file's the one
 * staged for it.
 */
function spliced(
  before: ReadonlyMap<string, TreeNode>,
  entries: readonly ArchiveEntry[],
  staged: ReadonlyMap<string, TreeNode>,
  first: number,
  image: boolean,
): Splice {
  const tree = new Map(image ? [] : before)
  const children = new Map<string, Set<string>>()
  const indexChild = (parent: string, path: string): void => {
    const paths = children.get(parent) ?? new Set<string>()
    paths.add(path)
    children.set(parent, paths)
  }
  for (const path of tree.keys()) indexChild(parentOf(path), path)
  const unnamed: number[] = image ? [...before.values()].map((node) => node.ino) : []
  const touched = new Set<string>(image ? before.keys() : [])
  const named: SqlStatement[] = []
  let next = first
  const dropAt = (path: string): void => {
    if (!tree.has(path)) return
    children.get(parentOf(path))?.delete(path)
    const gone = [path]
    let each: string | undefined
    while ((each = gone.pop()) !== undefined) {
      const child = tree.get(each)
      if (child === undefined) continue
      for (const descendant of children.get(each) ?? []) gone.push(descendant)
      children.delete(each)
      unnamed.push(child.ino)
      tree.delete(each)
      touched.add(each)
    }
  }
  const name = (path: string, node: TreeNode): void => {
    const up = parentOf(path)
    const parent = up === '' ? null : tree.get(up)
    if (up !== '' && parent?.kind !== 'directory') {
      throw new SyncIntegrityError(`the capture names ${path} without its directory`)
    }
    named.push({
      sql: 'INSERT INTO fs_dentry (name, parent_ino, ino) VALUES (?, ?, ?)',
      params: [path.slice(up === '' ? 0 : up.length + 1), parent?.ino ?? ROOT_INO, node.ino],
    })
    tree.set(path, node)
    indexChild(up, path)
    touched.add(path)
  }
  for (const entry of entries) {
    const path = entry.path
    const old = tree.get(path)
    if (entry.type === 'remove') {
      dropAt(path)
    } else if (entry.type === 'directory') {
      const [seconds, nanoseconds] = splitNs(entry.mtimeNs)
      if (old?.kind === 'directory') {
        tree.set(path, { ...old, perm: entry.mode, mtime: seconds, nsec: nanoseconds })
        touched.add(path)
        named.push(
          {
            sql: 'UPDATE fs_inode SET mtime = ?, mtime_nsec = ? WHERE ino = ?',
            params: [seconds, nanoseconds, old.ino],
          },
          {
            sql: 'INSERT INTO sync_attr (ino, perm) VALUES (?, ?) ON CONFLICT(ino) DO UPDATE SET perm = excluded.perm',
            params: [old.ino, entry.mode],
          },
        )
        continue
      }
      dropAt(path)
      const node: TreeNode = {
        ino: next,
        kind: 'directory',
        perm: entry.mode,
        size: 0,
        mtime: seconds,
        nsec: nanoseconds,
        generation: 0,
        target: null,
      }
      next += 1
      named.push(
        {
          sql: 'INSERT INTO fs_inode (ino, mode, size, mtime, mtime_nsec) VALUES (?, ?, 0, ?, ?)',
          params: [node.ino, DIR, seconds, nanoseconds],
        },
        { sql: 'INSERT INTO sync_attr (ino, perm) VALUES (?, ?)', params: [node.ino, entry.mode] },
      )
      name(path, node)
    } else if (entry.type === 'file') {
      const node = staged.get(path)
      if (node === undefined) throw new SyncIntegrityError(`${path} was not staged`)
      dropAt(path)
      name(path, node)
    } else {
      dropAt(path)
      const node: TreeNode = {
        ino: next,
        kind: 'symlink',
        perm: 0o777,
        size: utf8Length(entry.target),
        mtime: 0,
        nsec: 0,
        generation: 0,
        target: entry.target,
      }
      next += 1
      named.push(
        {
          sql: 'INSERT INTO fs_inode (ino, mode, size, mtime, mtime_nsec) VALUES (?, ?, ?, 0, 0)',
          params: [node.ino, LINK, node.size],
        },
        {
          sql: 'INSERT INTO sync_attr (ino, perm, link_target) VALUES (?, ?, ?)',
          params: [node.ino, node.perm, entry.target],
        },
      )
      name(path, node)
    }
  }
  const unlinked: SqlStatement[] = image
    ? [{ sql: 'DELETE FROM fs_dentry' }]
    : perInodes('fs_dentry', unnamed)
  return { tree, statements: [...unlinked, ...named], unnamed, touched }
}
