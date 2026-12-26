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

import type { TiDBFilesystemClient } from '../../core/tidb_filesystem/client.ts'
import { append as tfsAppend } from '../../core/tidb_filesystem/fs/append.ts'
import { create as tfsCreate } from '../../core/tidb_filesystem/fs/create.ts'
import { exists as tfsExists } from '../../core/tidb_filesystem/fs/exists.ts'
import { mkdir as tfsMkdir } from '../../core/tidb_filesystem/fs/mkdir.ts'
import { read as tfsRead } from '../../core/tidb_filesystem/fs/read.ts'
import { readdir as tfsReaddir } from '../../core/tidb_filesystem/fs/readdir.ts'
import { rename as tfsRename } from '../../core/tidb_filesystem/fs/rename.ts'
import { rmRecursive as tfsRmR } from '../../core/tidb_filesystem/fs/rm.ts'
import { rmdir as tfsRmdir } from '../../core/tidb_filesystem/fs/rmdir.ts'
import { stat as tfsStat } from '../../core/tidb_filesystem/fs/stat.ts'
import { readStream as tfsStream } from '../../core/tidb_filesystem/fs/stream.ts'
import { truncate as tfsTruncate } from '../../core/tidb_filesystem/fs/truncate.ts'
import { unlink as tfsUnlink } from '../../core/tidb_filesystem/fs/unlink.ts'
import { write as tfsWrite } from '../../core/tidb_filesystem/fs/write.ts'
import type { ByteSource } from '../../io/types.ts'
import type { FileStat, PathSpec } from '../../types.ts'
import { VFS } from '../base.ts'
import type { Handed } from '../types.ts'

/**
 * TiDBFilesystem's functions over its client, which a host package builds
 * over its own transport.
 */
export class TiDBFilesystemVFS extends VFS<TiDBFilesystemClient> {
  override readonly readsRanges: boolean = true

  override readdir(path: PathSpec): Promise<FileStat[]> {
    return tfsReaddir(this.client, path)
  }

  override read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (offset === 0 && size === null) return tfsStream(this.client, path)
    return tfsRead(this.client, path, offset, size)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return tfsStat(this.client, path)
  }

  override exists(path: PathSpec): Promise<boolean> {
    return tfsExists(this.client, path)
  }

  override write(path: PathSpec, data: ByteSource): Promise<void> {
    return tfsWrite(this.client, path, data)
  }

  override append(path: PathSpec, data: ByteSource): Promise<void> {
    return tfsAppend(this.client, path, data)
  }

  override truncate(path: PathSpec, length: number, noCreate = false): Promise<void> {
    return tfsTruncate(this.client, path, length, noCreate)
  }

  override create(path: PathSpec): Promise<void> {
    return tfsCreate(this.client, path)
  }

  override mkdir(path: PathSpec, parents = false): Promise<void> {
    return tfsMkdir(this.client, path, parents)
  }

  override unlink(path: PathSpec): Promise<void> {
    return tfsUnlink(this.client, path)
  }

  override rmdir(path: PathSpec): Promise<void> {
    return tfsRmdir(this.client, path)
  }

  override rmR(path: PathSpec): Promise<void> {
    return tfsRmR(this.client, path)
  }

  override rename(src: PathSpec, dst: PathSpec): Promise<void> {
    return tfsRename(this.client, src, dst)
  }
}
