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

import { DocumentClient } from '../../core/document/client.ts'
import { read } from '../../core/document/fs/read.ts'
import { readdir } from '../../core/document/fs/readdir.ts'
import { stat } from '../../core/document/fs/stat.ts'
import type { FileStat, PathSpec } from '../../types.ts'
import { VFS } from '../base.ts'

export class DocumentVFS extends VFS<DocumentClient> {
  globalView = false
  readonly sessions = new Map<string, number>()
  constructor(
    name: string,
    render: () => string,
    readonly kind: string,
  ) {
    super({
      name: 'document',
      client: new DocumentClient(name, render),
      sizesAlwaysKnown: true,
    })
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    return readdir(this.client, path)
  }

  override async read(path: PathSpec): Promise<Uint8Array> {
    return read(this.client, path)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return stat(this.client, path)
  }
}
