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

import type { S3Accessor } from '../../accessor/s3.ts'
import type { ConditionSupport, ReplaceRequest } from '../../cache/types.ts'
import { appendByStreamedRewrite } from '../../core/generic/rewrite.ts'
import { checksum as s3Checksum } from '../../core/s3/fs/checksum.ts'
import {
  AWS_DOMAINS,
  CONCURRENT_READS,
  CONDITION_SUPPORT,
  CUSTOM_CONDITION_SUPPORT,
  MD5_ETAG_STORES,
} from '../../core/s3/constants.ts'
import { copy as s3Copy, copyFrom as s3CopyFrom } from '../../core/s3/fs/copy.ts'
import { create as s3Create } from '../../core/s3/fs/create.ts'
import { exists as s3Exists } from '../../core/s3/fs/exists.ts'
import { mkdir as s3Mkdir } from '../../core/s3/fs/mkdir.ts'
import { readMany as s3ReadMany } from '../../core/s3/fs/read.ts'
import {
  readdir as s3Readdir,
  readdirForStat as s3ReaddirForStat,
  readTree as s3ReadTree,
  walkTree as s3WalkTree,
} from '../../core/s3/fs/readdir.ts'
import { rename as s3Rename } from '../../core/s3/fs/rename.ts'
import { rmR as s3RmR } from '../../core/s3/fs/rm.ts'
import { rmdir as s3Rmdir } from '../../core/s3/fs/rmdir.ts'
import { stat as s3Stat } from '../../core/s3/fs/stat.ts'
import { readRange as s3ReadRange, readStream as s3Stream } from '../../core/s3/fs/stream.ts'
import { truncate as s3Truncate } from '../../core/s3/fs/truncate.ts'
import { unlink as s3Unlink } from '../../core/s3/fs/unlink.ts'
import { replace as s3Replace, write as s3Write } from '../../core/s3/fs/write.ts'
import { eisdir, exdev } from '../../errors/fs.ts'
import type { ByteSource } from '../../io/types.ts'
import type { DirListing, FileRead, FileStat, PathSpec } from '../../types.ts'
import { stripSlash } from '../../utils/slash.ts'
import { BaseVFS } from '../base.ts'
import type { S3Config } from './config.ts'
import type { BatchStream, Handed, ReadDirOptions } from '../types.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.vfs.s3.s3')

/**
 * The endpoint a mount declares, for its write-condition row: the config's,
 * else AWS_ENDPOINT_URL_S3 or AWS_ENDPOINT_URL unless
 * AWS_IGNORE_CONFIGURED_ENDPOINT_URLS is true. An endpoint set only in an AWS
 * profile is not read, and a host with no process environment has none.
 */
export function declaredEndpoint(config: S3Config): string | undefined {
  if (config.endpoint !== undefined && config.endpoint !== '') return config.endpoint
  const env: Record<string, string | undefined> =
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  if (env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS?.toLowerCase() === 'true') return undefined
  const endpoint = env.AWS_ENDPOINT_URL_S3 ?? ''
  if (endpoint !== '') return endpoint
  return env.AWS_ENDPOINT_URL !== '' ? env.AWS_ENDPOINT_URL : undefined
}

function awsEndpoint(endpoint: string): boolean {
  let host: string
  try {
    host = new URL(endpoint).hostname
  } catch (error) {
    logger.debug?.(`endpoint not parsed: ${endpoint}: ${String(error)}`)
    return false
  }
  return AWS_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

/**
 * S3's functions over its accessor, which the node and browser
 * packages build over their own transport.
 */
export class S3VFS extends BaseVFS<S3Accessor> {
  override get conditionSupport(): ConditionSupport {
    if (this.presigned) return {}
    if (this.name === 'minio') return CUSTOM_CONDITION_SUPPORT
    const endpoint = this.resolvedEndpoint
    if (this.name === 's3' && endpoint !== undefined && endpoint !== '' && !awsEndpoint(endpoint))
      return CUSTOM_CONDITION_SUPPORT
    return CONDITION_SUPPORT
  }

  override readonly readsRanges: boolean = true
  override readonly individualStatRequests: boolean = true
  override readonly concurrentReads: number = CONCURRENT_READS

  /** @internal Only the built-in, signed GET sends the stat's If-Match. */
  override pinsRanges(): boolean {
    return !this.presigned && this.read === S3VFS.prototype.read
  }

  /** @internal A successful object GET distinguishes an empty key from a prefix. */
  override readProvesFile(): boolean {
    return !this.presigned && this.read === S3VFS.prototype.read
  }

  /** @internal An override may serve whole files, too. */
  override windowedBatchesOnly(): boolean {
    return this.readMany === S3VFS.prototype.readMany
  }

  /**
   * The endpoint this mount's writes go to, for its write-condition row: the
   * config's. The node mount also reads the environment. Mirrors Python's
   * `resolved_endpoint`.
   */
  get resolvedEndpoint(): string | undefined {
    return this.accessor.config.endpoint
  }

  /** Whether requests go through presigned URLs, which carry no condition. */
  get presigned(): boolean {
    return this.accessor.config.presignedUrlProvider !== undefined
  }

  override readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    return s3ReadTree(this.accessor, path, handed?.limit)
  }

  override walkTree(path: PathSpec, handed?: Handed): AsyncIterable<[string, FileStat][]> {
    return s3WalkTree(this.accessor, path, handed?.limit)
  }

  override reusesListingStats(): boolean {
    return this.stat === S3VFS.prototype.stat
  }

  override readdir(path: PathSpec, options?: ReadDirOptions): Promise<FileStat[] | DirListing> {
    const listing = options?.statChildren === true ? s3ReaddirForStat : s3Readdir
    return listing(this.accessor, path, options?.limit)
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    // The root names no object: a GET of the bare bucket answers its listing.
    if (stripSlash(path.mountPath) === '') throw eisdir(path)
    if (offset === 0 && size === null)
      return s3Stream(
        this.accessor,
        path,
        undefined,
        handed?.consumeAll,
        handed?.consumeAll ? undefined : handed?.checkRemaining,
      )
    return s3ReadRange(this.accessor, path, offset, size, handed?.version ?? null)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return s3Stat(this.accessor, path)
  }

  override readMany(
    paths: readonly PathSpec[],
    options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
  ): BatchStream<FileRead> {
    // A presigned GET carries no Range. Whole reads are declined: the size
    // comes only with the GET (or an extra HEAD), so a file too big for the
    // batch would download for nothing.
    if (this.presigned) return null
    if (options.firstLines === undefined && options.lastLines === undefined) return null
    return s3ReadMany(this.accessor, paths, options, this.concurrentReads)
  }

  override copyFrom(source: BaseVFS, src: PathSpec, dst: PathSpec): Promise<void> {
    if (!(source instanceof S3VFS)) return Promise.reject(exdev(dst))
    return s3CopyFrom(this.accessor, source.accessor, src, dst)
  }

  override checksum(path: PathSpec, algorithm: string): Promise<string | null> {
    if (!MD5_ETAG_STORES.has(this.name) || this.presigned) return Promise.resolve(null)
    const aws = this.name === 's3' && this.resolvedEndpoint === undefined
    return s3Checksum(this.accessor, path, algorithm, aws)
  }

  override exists(path: PathSpec): Promise<boolean> {
    return s3Exists(this.accessor, path)
  }

  override write(path: PathSpec, data: ByteSource, signal?: AbortSignal): Promise<FileStat | null> {
    return s3Write(this.accessor, path, data, signal)
  }

  override append(path: PathSpec, data: ByteSource): Promise<FileStat | null | undefined> {
    return appendByStreamedRewrite(
      (p, remember) => s3Stream(this.accessor, p, remember),
      (request) => s3Replace(this.accessor, request),
      (p) => this.stat(p),
      path,
      data,
    )
  }

  override _replace(request: ReplaceRequest, signal?: AbortSignal): Promise<FileStat | null> {
    return s3Replace(this.accessor, request, signal)
  }

  override create(path: PathSpec): Promise<FileStat | null> {
    return s3Create(this.accessor, path)
  }

  override mkdir(path: PathSpec, parents = false): Promise<void> {
    return s3Mkdir(this.accessor, path, parents)
  }

  override unlink(path: PathSpec): Promise<void> {
    return s3Unlink(this.accessor, path)
  }

  override rmdir(path: PathSpec): Promise<void> {
    return s3Rmdir(this.accessor, path)
  }

  override rmR(path: PathSpec): Promise<void> {
    return s3RmR(this.accessor, path)
  }

  override rename(src: PathSpec, dst: PathSpec): Promise<void> {
    return s3Rename(this.accessor, src, dst)
  }

  override copy(src: PathSpec, dst: PathSpec): Promise<void> {
    return s3Copy(this.accessor, src, dst)
  }

  override truncate(path: PathSpec, length: number, noCreate = false): Promise<FileStat | null> {
    return s3Truncate(this.accessor, path, length, noCreate)
  }
}
