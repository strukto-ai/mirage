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

import { SqlAccessor } from '../../accessor/sql.ts'
import { count as sqlCount, sharedUsage, sizeOf as sqlSizeOf } from '../../core/sql/fs/capacity.ts'
import { copy as sqlCopy } from '../../core/sql/fs/copy.ts'
import { create as sqlCreate } from '../../core/sql/fs/create.ts'
import { exists as sqlExists } from '../../core/sql/fs/exists.ts'
import { mkdir as sqlMkdir } from '../../core/sql/fs/mkdir.ts'
import { walk, type Walk } from '../../core/sql/path.ts'
import { pwrite as sqlPwrite } from '../../core/sql/fs/pwrite.ts'
import {
  read as sqlRead,
  batchRead as sqlBatchRead,
  readMany as sqlReadMany,
} from '../../core/sql/fs/read.ts'
import { readdir as sqlReaddir, readTree as sqlReadTree } from '../../core/sql/fs/readdir.ts'
import { rename as sqlRename } from '../../core/sql/fs/rename.ts'
import { rmR as sqlRmR } from '../../core/sql/fs/rm.ts'
import { rmdir as sqlRmdir } from '../../core/sql/fs/rmdir.ts'
import {
  filesContaining as sqlFilesContaining,
  searchFiles as sqlSearchFiles,
} from '../../core/sql/search.ts'
import { setAttrs as sqlSetAttrs } from '../../core/sql/fs/set_attrs.ts'
import { restore, snapshot, type SqlSnapshot } from '../../core/sql/snapshot.ts'
import { stat as sqlStat } from '../../core/sql/fs/stat.ts'
import { readStream as sqlStream } from '../../core/sql/fs/stream.ts'
import { truncate as sqlTruncate } from '../../core/sql/fs/truncate.ts'
import { unlink as sqlUnlink } from '../../core/sql/fs/unlink.ts'
import { batchWrite as sqlBatchWrite, write as sqlWrite } from '../../core/sql/fs/write.ts'
import type { ByteSource } from '../../io/types.ts'
import {
  CapacityState,
  PathSpec,
  VFSName,
  type CapacityResult,
  type DirListing,
  type FileEntry,
  type FileRead,
  type FileSearchQuery,
  type FileStat,
  type SetAttrFields,
} from '../../types.ts'
import { stripSlash } from '../../utils/slash.ts'
import { BaseVFS } from '../base.ts'
import { charge, chargeBatch, type Charge, type StorageUsage } from '../capacity.ts'
import { LOCAL_WALK_LIMIT } from '../constants.ts'
import type { FileSearchControls, Handed, ReadDirOptions, VFSStateBase } from '../types.ts'
import type { SqlDriver } from './types.ts'

export interface SqlVFSOptions {
  /** The most bytes the database's files may hold: a size like `100MB` or a count of bytes. */
  capacity?: number | string | null
  /** The folder of the database the mount serves, made when missing; `/` for all of it. */
  root?: string
  /** Whether closing the mount closes `driver`; a passed driver is borrowed by default. */
  ownsDriver?: boolean
}

/**
 * A filesystem kept in SQL tables, over whatever driver it is given: a SQLite
 * file, a Postgres server, a Durable Object's own storage, a D1 database.
 *
 * The tables are laid out as AgentFS's: an inode per file and directory, an
 * entry naming each under its parent, and a file's bytes in rows of the
 * database's chunk size. Each op resolves its path in one query and lands its
 * change in one transaction. A mount serves one folder of its database (`/`,
 * all of it, by default), so several mounts can share one database. Mirrors
 * Python's `SqlVFS`.
 */
export class SqlVFS extends BaseVFS<SqlAccessor> {
  override readonly name: string = VFSName.SQL
  override readonly searchCoversTree: boolean = true
  override readonly unsearchable: readonly string[] = []
  override readonly cachesReads: boolean = false
  // byte store: stat() sizes every file from metadata
  override readonly sizesAlwaysKnown: boolean = true
  override readonly indexTtl: number = 0
  override readonly readsRanges: boolean = true
  override readonly refusesTaken: boolean = true
  override readonly local: boolean = true
  override walkLimit: number = LOCAL_WALK_LIMIT
  override readonly accessor: SqlAccessor
  override readonly usage: StorageUsage | null
  override readonly soleWriter: boolean
  private readonly ownsDriver: boolean

  /**
   * `capacity` is the most bytes the database's files may hold, whichever
   * folder they are in, a size like `100MB` or a count of bytes; null for no
   * limit. Mounts handed one driver with one capacity share it. Counted at
   * the first write or `df`; a writer in another process is counted at the
   * next `df`. `root` is the folder of the database the mount serves, made
   * with its parents on the first op when missing.
   *
   * @throws VFSConfigError when `capacity` is not a size.
   */
  constructor(driver: SqlDriver, options: SqlVFSOptions = {}) {
    super()
    this.accessor = new SqlAccessor(driver, options.root ?? '/')
    this.usage = sharedUsage(this.name, driver, options.capacity ?? null)
    this.soleWriter = driver.exclusive
    this.ownsDriver = options.ownsDriver ?? false
  }

  // The usage tells writes on one file apart by path, and mounts on one
  // driver share it, so its key names the file from the database's root:
  // `/w/f` through `/` and `/f` through a mount on `/w` are one file. The
  // ops and the error still take the mount's own path.
  private key(path: PathSpec): PathSpec {
    const { root } = this.accessor
    return root === '/'
      ? path
      : new PathSpec({
          virtual: path.virtual,
          directory: path.directory,
          vfsPath: stripSlash(`${root}/${path.vfsPath}`),
        })
  }

  private charge<T>(
    path: PathSpec,
    write: (held: Charge) => Promise<T>,
    sizeOf: () => Promise<number> = () => sqlSizeOf(this.accessor, path),
  ): Promise<T> {
    return charge(this.usage, this.key(path), sizeOf, () => sqlCount(this.accessor), write)
  }

  // The folder joins the location, so a file reads as one key through every
  // mount on the database, as `/` and its folder `/a` name `/a/x` and `/x`.
  override storageLocation(): string {
    const { root } = this.accessor
    return `${this.name}:${this.accessor.driver.location}${root === '/' ? '' : root}`
  }

  override async close(): Promise<void> {
    if (this.ownsDriver) await this.accessor.driver.close()
    await super.close()
  }

  override searchFiles(
    scope: PathSpec,
    query: FileSearchQuery,
    controls: FileSearchControls,
  ): Promise<AsyncIterable<FileEntry> | null> {
    return sqlSearchFiles(this.accessor, scope, query, controls.inlineBytes)
  }

  override filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[] | null> {
    return sqlFilesContaining(this.accessor, path, text, opts.ignoreCase)
  }

  override readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    return sqlReadTree(this.accessor, path, handed?.limit)
  }

  override supportsMetadataProjection(): boolean {
    return this.stat === SqlVFS.prototype.stat && this.readdir === SqlVFS.prototype.readdir
  }

  override listingStatVersion(): number | null {
    // Another workspace can borrow even an owned in-memory driver.
    // Its writes advance the driver counter outside our change log.
    const { driver } = this.accessor
    if (this.ownsDriver && driver.exclusive && this.stat === SqlVFS.prototype.stat)
      return driver.readVersion ?? null
    return null
  }

  override readdir(path: PathSpec): Promise<FileStat[]>
  override readdir(path: PathSpec, handed?: ReadDirOptions): Promise<FileStat[] | DirListing>
  override readdir(path: PathSpec, handed?: ReadDirOptions): Promise<FileStat[] | DirListing> {
    return sqlReaddir(this.accessor, path, handed)
  }

  override read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (offset === 0 && size === null) return sqlStream(this.accessor, path)
    return sqlRead(this.accessor, path, size === null ? { offset } : { offset, size })
  }

  override batchRead(
    paths: PathSpec[],
    limit: number,
    _handed?: readonly Handed[],
    room: number | null = null,
  ): Promise<Map<string, Uint8Array>> {
    return sqlBatchRead(this.accessor, paths, limit, room)
  }

  override windowedBatchesOnly(): boolean {
    return this.readMany === SqlVFS.prototype.readMany
  }

  override batchesStats(): boolean {
    return !this.windowedBatchesOnly() || this.canBatchStats()
  }

  private canBatchStats(): boolean {
    return this.listingStatVersion() !== null && this.read === SqlVFS.prototype.read
  }

  override readMany(
    paths: readonly PathSpec[],
    options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
  ): AsyncIterable<FileRead> | null {
    if (
      (options.firstLines === 0 && (paths.length < 2 || !this.canBatchStats())) ||
      (options.firstLines === undefined && (!options.lastLines || paths.length < 2))
    )
      return null
    return sqlReadMany(this.accessor, paths, options)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return sqlStat(this.accessor, path, handed?.metadataFields)
  }

  override exists(path: PathSpec): Promise<boolean> {
    return sqlExists(this.accessor, path)
  }

  override write(
    path: PathSpec,
    data: ByteSource,
    _signal?: AbortSignal,
    _handed?: Handed,
    atomic = false,
  ): Promise<void> {
    return this.land(path, data, false, atomic)
  }

  override append(path: PathSpec, data: ByteSource): Promise<void> {
    return this.land(path, data, true, false)
  }

  override batchWrite(files: readonly (readonly [PathSpec, Uint8Array])[]): Promise<void> {
    return chargeBatch(
      this.usage,
      files.map(
        ([spec, data]) =>
          [this.key(spec), data.byteLength, () => sqlSizeOf(this.accessor, spec)] as const,
      ),
      () => sqlCount(this.accessor),
      () => sqlBatchWrite(this.accessor, files),
    )
  }

  // A capped write walks its path once: the walk that measures the file
  // before the write is the one the write lands through, and the bytes it
  // took say what the file holds after. The write takes that walk only while
  // no entry has gone or moved since it was read.
  private land(path: PathSpec, data: ByteSource, append: boolean, atomic: boolean): Promise<void> {
    let found: Walk | undefined
    let mark = -1
    return this.charge(
      path,
      async (held) => {
        const walked = mark === this.accessor.structure() ? found : undefined
        await sqlWrite(this.accessor, path, held.stream(data, append), append, atomic, walked)
        held.after = (append ? held.before : 0) + held.written
      },
      async () => {
        mark = this.accessor.structure()
        found = await walk(this.accessor, path)
        return sqlSizeOf(this.accessor, path, found)
      },
    )
  }

  // As a capped write does, a capped pwrite walks its path once, and the
  // size it answers is what the file holds after.
  override pwrite(path: PathSpec, data: Uint8Array, offset: number): Promise<void> {
    let found: Walk | undefined
    let mark = -1
    return this.charge(
      path,
      async (held) => {
        if (data.byteLength > 0) held.growTo(offset + data.byteLength)
        const walked = mark === this.accessor.structure() ? found : undefined
        held.after = await sqlPwrite(this.accessor, path, data, offset, walked)
      },
      async () => {
        mark = this.accessor.structure()
        found = await walk(this.accessor, path)
        return sqlSizeOf(this.accessor, path, found)
      },
    )
  }

  override create(path: PathSpec): Promise<void> {
    return this.charge(path, () => sqlCreate(this.accessor, path))
  }

  override mkdir(path: PathSpec, parents = false): Promise<void> {
    return sqlMkdir(this.accessor, path, parents)
  }

  override unlink(path: PathSpec): Promise<void> {
    return this.charge(path, () => sqlUnlink(this.accessor, path))
  }

  override rmdir(path: PathSpec): Promise<void> {
    return sqlRmdir(this.accessor, path)
  }

  override rmR(path: PathSpec): Promise<void> {
    return this.charge(path, () => sqlRmR(this.accessor, path))
  }

  override rename(src: PathSpec, dst: PathSpec): Promise<void> {
    return this.charge(src, () => this.charge(dst, () => sqlRename(this.accessor, src, dst)))
  }

  override copy(src: PathSpec, dst: PathSpec): Promise<void> {
    return this.charge(dst, async (held) => {
      if (this.usage === null) return sqlCopy(this.accessor, src, dst)
      held.growTo(await sqlSizeOf(this.accessor, src))
      await sqlCopy(this.accessor, src, dst)
      const copied = await sqlSizeOf(this.accessor, dst)
      try {
        held.growTo(copied)
      } catch (err) {
        await sqlTruncate(this.accessor, dst, held.reserved, true)
        throw err
      }
    })
  }

  override truncate(path: PathSpec, length: number, noCreate = false): Promise<void> {
    return this.charge(path, async (held) => {
      if (!noCreate || (await this.exists(path))) held.growTo(length)
      await sqlTruncate(this.accessor, path, length, noCreate)
    })
  }

  override setattr(
    path: PathSpec,
    fields: SetAttrFields,
  ): Promise<Record<string, number | string>> {
    return sqlSetAttrs(this.accessor, path, fields)
  }

  /** The database's quota when capped, counted afresh so a writer in
   * another process shows; else a database that grows (ELASTIC). Mirrors
   * Python's. */
  override async capacity(): Promise<CapacityResult> {
    if (this.usage === null) return { state: CapacityState.ELASTIC }
    this.usage.stale()
    await this.usage.counted(() => sqlCount(this.accessor))
    return this.usage.report()
  }

  override async getState(): Promise<
    SqlSnapshot & { type: string; config: { capacity?: number } }
  > {
    return {
      type: this.name,
      config: this.usage !== null ? { capacity: this.usage.limit } : {},
      ...(await snapshot(this.accessor)),
    }
  }

  override async loadState(state: VFSStateBase & Partial<SqlSnapshot>): Promise<void> {
    await restore(this.accessor, {
      files: state.files ?? {},
      dirs: state.dirs ?? ['/'],
      modified: state.modified ?? {},
    })
    this.usage?.stale()
  }
}
