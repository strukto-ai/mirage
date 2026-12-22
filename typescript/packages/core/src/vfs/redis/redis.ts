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

import { RedisAccessor } from '../../accessor/redis.ts'
import {
  capacity as redisCapacity,
  count as redisCount,
  sizeOf as redisSizeOf,
} from '../../core/redis/fs/capacity.ts'
import { copy as redisCopy } from '../../core/redis/fs/copy.ts'
import { create as redisCreate } from '../../core/redis/fs/create.ts'
import { exists as redisExists } from '../../core/redis/fs/exists.ts'
import { serverLocation } from '../../core/redis/location.ts'
import { mkdir as redisMkdir } from '../../core/redis/fs/mkdir.ts'
import {
  read as redisRead,
  batchRead as redisBatchRead,
  readMany as redisReadMany,
} from '../../core/redis/fs/read.ts'
import { readdir as redisReaddir, readTree as redisReadTree } from '../../core/redis/fs/readdir.ts'
import { rename as redisRename } from '../../core/redis/fs/rename.ts'
import { rmR as redisRmR } from '../../core/redis/fs/rm.ts'
import { rmdir as redisRmdir } from '../../core/redis/fs/rmdir.ts'
import { setAttrs as redisSetAttrs } from '../../core/redis/fs/set_attrs.ts'
import { stat as redisStat } from '../../core/redis/fs/stat.ts'
import { readStream as redisStream } from '../../core/redis/fs/stream.ts'
import { truncate as redisTruncate } from '../../core/redis/fs/truncate.ts'
import { unlink as redisUnlink } from '../../core/redis/fs/unlink.ts'
import { batchWrite as redisBatchWrite, write as redisWrite } from '../../core/redis/fs/write.ts'
import type { ByteSource } from '../../io/types.ts'
import type { CapacityResult, FileRead, FileStat, PathSpec, SetAttrFields } from '../../types.ts'
import { FileType, VFSName } from '../../types.ts'
import { norm } from '../../utils/path.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { BaseVFS } from '../base.ts'
import { charge, chargeBatch, storageUsage, type Charge, type StorageUsage } from '../capacity.ts'
import { REDACTED_SECRET } from '../secrets.ts'
import type { BatchStream, Handed } from '../types.ts'
import { type VFSStateBase } from '../types.ts'
import type { RedisStoreLike } from './store.ts'

export interface RedisVFSState {
  type: string
  config: {
    url: typeof REDACTED_SECRET
    keyPrefix: string
    capacity?: number
  }
  keyPrefix: string
  files: Record<string, Uint8Array>
  dirs: string[]
  attrs?: Record<string, Record<string, string>>
  modified?: Record<string, string>
}

/**
 * A redis keyspace mounted as a filesystem, over whatever store it is given.
 *
 * The runtime packages subclass this as `RedisVFS`, only to build the store: node opens a
 * RESP client from a redis URL, the browser speaks Upstash's REST shape over
 * fetch. Everything a mount does, ops table and commands included, lives here
 * once, because none of it depends on the transport.
 */
export class RedisVFS extends BaseVFS {
  override readonly name: string = VFSName.REDIS
  override readonly cachesReads: boolean = false
  // byte store: stat() sizes every file from metadata
  override readonly sizesAlwaysKnown: boolean = true
  override readonly indexTtl: number = 0
  readonly store: RedisStoreLike
  override readonly accessor: RedisAccessor
  override readonly usage: StorageUsage | null

  /**
   * `capacity` is the most bytes the mount's files may hold, a size like
   * `100MB` or a count of bytes; null for no limit. Counted at the first
   * write or `df`; a writer in another process is counted at the next `df`.
   *
   * @throws VFSConfigError when `capacity` is not a size.
   */
  constructor(store: RedisStoreLike, capacity: number | string | null = null) {
    super()
    this.store = store
    this.accessor = new RedisAccessor(store)
    this.usage = storageUsage(this.name, capacity)
  }

  private charge<T>(path: PathSpec, write: (held: Charge) => Promise<T>): Promise<T> {
    return charge(
      this.usage,
      path,
      (p) => redisSizeOf(this.accessor, p),
      () => redisCount(this.accessor),
      write,
    )
  }

  get url(): string {
    return this.store.url
  }

  get keyPrefix(): string {
    return this.store.keyPrefix
  }

  // Keys are {prefix}file:{path}, so only an identical prefix shares them:
  // it is escaped whole so a "/" in it never meets the path.
  override storageLocation(): string {
    return `${this.name}:${serverLocation(this.url)}:${encodeURIComponent(this.keyPrefix)}`
  }
  override async close(): Promise<void> {
    await this.store.close()
    await super.close()
  }

  override readonly readsRanges: boolean = true

  override readonly local: boolean = true

  override readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    return redisReadTree(this.accessor, path, handed?.limit)
  }

  override reusesListingStats(): boolean {
    return this.stat === RedisVFS.prototype.stat
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    return redisReaddir(this.accessor, path)
  }

  override async confirmListingStats(path: PathSpec, rows: readonly FileStat[]): Promise<boolean> {
    if (!this.store.confirmFiles || !(await super.confirmListingStats(path, rows))) return false
    // STRLEN cannot tell an empty file from a key lost after SCAN.
    // Check the same membership and existence grants as statAt.
    const base = rstripSlash(norm(path.mountPath))
    try {
      return await this.store.confirmFiles(rows.map((row) => `${base}/${row.name}`))
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error
      // Point stats report errors against the affected child.
      return false
    }
  }

  override listedStat(row: FileStat): FileStat | null {
    // A descendant key alone can imply a directory in readdir.
    if (row.type === FileType.DIRECTORY) return null
    return super.listedStat(row)
  }

  override read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (offset === 0 && size === null) return redisStream(this.accessor, path)
    return redisRead(this.accessor, path, size === null ? { offset } : { offset, size })
  }

  override batchRead(
    paths: PathSpec[],
    limit: number,
    _handed?: readonly Handed[],
    room: number | null = null,
  ): Promise<Map<string, Uint8Array>> {
    return redisBatchRead(this.accessor, paths, limit, room)
  }

  override readMany(
    paths: readonly PathSpec[],
    options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
  ): BatchStream<FileRead> {
    const whole = options.firstLines === undefined && options.lastLines === undefined
    // A single whole file reads as fast alone, and a file too big for the
    // batch then costs no stat round trip.
    if (whole && paths.length < 2) return null
    // A custom store without getWindows cannot batch line windows.
    if (!whole && options.firstLines !== 0 && this.store.getWindows === undefined) return null
    return redisReadMany(this.accessor, paths, options)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return redisStat(this.accessor, path)
  }

  override exists(path: PathSpec): Promise<boolean> {
    return redisExists(this.accessor, path)
  }

  override write(
    path: PathSpec,
    data: ByteSource,
    _signal?: AbortSignal,
    _handed?: Handed,
    atomic = false,
  ): Promise<void> {
    return this.charge(path, (held) =>
      redisWrite(this.accessor, path, held.stream(data), false, atomic),
    )
  }

  override batchWrite(files: readonly (readonly [PathSpec, Uint8Array])[]): Promise<void> {
    return chargeBatch(
      this.usage,
      files.map(
        ([spec, data]) => [spec, data.byteLength, () => redisSizeOf(this.accessor, spec)] as const,
      ),
      () => redisCount(this.accessor),
      () => redisBatchWrite(this.accessor, files),
    )
  }

  override append(path: PathSpec, data: ByteSource): Promise<void> {
    return this.charge(path, (held) =>
      redisWrite(this.accessor, path, held.stream(data, true), true),
    )
  }

  override create(path: PathSpec): Promise<void> {
    return this.charge(path, () => redisCreate(this.accessor, path))
  }

  override mkdir(path: PathSpec, parents = false): Promise<void> {
    return redisMkdir(this.accessor, path, parents)
  }

  override unlink(path: PathSpec): Promise<void> {
    return this.charge(path, () => redisUnlink(this.accessor, path))
  }

  override rmdir(path: PathSpec): Promise<void> {
    return redisRmdir(this.accessor, path)
  }

  override rmR(path: PathSpec): Promise<void> {
    return this.charge(path, () => redisRmR(this.accessor, path))
  }

  override rename(src: PathSpec, dst: PathSpec): Promise<void> {
    return this.charge(src, () => this.charge(dst, () => redisRename(this.accessor, src, dst)))
  }

  override copy(src: PathSpec, dst: PathSpec): Promise<void> {
    return this.charge(dst, async (held) => {
      if (this.usage === null) return redisCopy(this.accessor, src, dst)
      held.growTo(await redisSizeOf(this.accessor, src))
      await redisCopy(this.accessor, src, dst)
      const copied = await redisSizeOf(this.accessor, dst)
      try {
        held.growTo(copied)
      } catch (err) {
        await redisTruncate(this.accessor, dst, held.reserved, true)
        throw err
      }
    })
  }

  override truncate(path: PathSpec, length: number, noCreate = false): Promise<void> {
    return this.charge(path, async (held) => {
      if (!noCreate || (await this.exists(path))) held.growTo(length)
      await redisTruncate(this.accessor, path, length, noCreate)
    })
  }

  /** The mount's own quota when capped, counted afresh so a writer in
   * another process shows; else the server's memory. Mirrors Python's. */
  override async capacity(): Promise<CapacityResult> {
    if (this.usage === null) return redisCapacity(this.accessor)
    this.usage.stale()
    await this.usage.counted(() => redisCount(this.accessor))
    return this.usage.report()
  }

  override setattr(
    path: PathSpec,
    fields: SetAttrFields,
  ): Promise<Record<string, number | string>> {
    return redisSetAttrs(this.accessor, path, fields)
  }

  override async getState(): Promise<RedisVFSState> {
    const files: Record<string, Uint8Array> = {}
    for (const key of await this.store.listFiles()) {
      const data = await this.store.getFile(key)
      if (data !== null) files[key] = data
    }
    const dirs = [...(await this.store.listDirs())].sort(compareCodePoints)
    return {
      type: this.name,
      config: {
        url: REDACTED_SECRET,
        keyPrefix: this.keyPrefix,
        ...(this.usage !== null ? { capacity: this.usage.limit } : {}),
      },
      keyPrefix: this.keyPrefix,
      files,
      dirs,
      attrs: await this.store.listAttrs(),
      modified: await this.store.listModified(),
    }
  }

  override async loadState(state: VFSStateBase & Partial<RedisVFSState>): Promise<void> {
    await this.store.restore({
      files: state.files ?? {},
      dirs: state.dirs ?? ['/'],
      attrs: state.attrs ?? {},
      modified: state.modified ?? {},
    })
    this.usage?.stale()
  }
}
