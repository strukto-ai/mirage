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

import type { DatabricksVolumeClient } from '../../core/databricks_volume/client.ts'
import { copy as dbxCopy } from '../../core/databricks_volume/fs/copy.ts'
import { create as dbxCreate } from '../../core/databricks_volume/fs/create.ts'
import { exists as dbxExists } from '../../core/databricks_volume/fs/exists.ts'
import { mkdir as dbxMkdir } from '../../core/databricks_volume/fs/mkdir.ts'
import { read as dbxRead } from '../../core/databricks_volume/fs/read.ts'
import { readdir as dbxReaddir } from '../../core/databricks_volume/fs/readdir.ts'
import { rename as dbxRename } from '../../core/databricks_volume/fs/rename.ts'
import { rmRecursive as dbxRmR } from '../../core/databricks_volume/fs/rm.ts'
import { rmdir as dbxRmdir } from '../../core/databricks_volume/fs/rmdir.ts'
import { stat as dbxStat } from '../../core/databricks_volume/fs/stat.ts'
import { readStream as dbxStream } from '../../core/databricks_volume/fs/stream.ts'
import { unlink as dbxUnlink } from '../../core/databricks_volume/fs/unlink.ts'
import { write as dbxWrite } from '../../core/databricks_volume/fs/write.ts'
import type { ByteSource } from '../../io/types.ts'
import type { DirListing, FileStat, PathSpec } from '../../types.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { VFS } from '../base.ts'
import type { Handed } from '../types.ts'

/**
 * DatabricksVolume's functions over its client, which a host package builds
 * over its own transport.
 */
export class DatabricksVolumeVFS extends VFS<DatabricksVolumeClient> {
  override readonly readsRanges: boolean = true

  override storageLocation(): string {
    const cfg = this.client.config
    const volume = `/Volumes/${cfg.catalog}/${cfg.schema}/${cfg.volume}`
    return `${this.name}:${cfg.host}:${volume}${rstripSlash(cfg.rootPath)}`
  }

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[] | DirListing> {
    return dbxReaddir(this.client, path, handed?.limit)
  }

  override read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (offset === 0 && size === null) return dbxStream(this.client, path)
    return dbxRead(this.client, path, size === null ? { offset } : { offset, size })
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return dbxStat(this.client, path)
  }

  override exists(path: PathSpec): Promise<boolean> {
    return dbxExists(this.client, path)
  }

  override write(path: PathSpec, data: ByteSource): Promise<void> {
    return dbxWrite(this.client, path, data)
  }

  override create(path: PathSpec): Promise<void> {
    return dbxCreate(this.client, path)
  }

  override mkdir(path: PathSpec, parents = false): Promise<void> {
    return dbxMkdir(this.client, path, parents)
  }

  override unlink(path: PathSpec): Promise<void> {
    return dbxUnlink(this.client, path)
  }

  override rmdir(path: PathSpec): Promise<void> {
    return dbxRmdir(this.client, path)
  }

  override async rmR(path: PathSpec): Promise<void> {
    await dbxRmR(this.client, path)
  }

  override rename(src: PathSpec, dst: PathSpec): Promise<void> {
    return dbxRename(this.client, src, dst)
  }

  override copy(src: PathSpec, dst: PathSpec): Promise<void> {
    return dbxCopy(this.client, src, dst)
  }
}
