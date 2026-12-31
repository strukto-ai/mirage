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
  type FileEntry,
  type FileSearchQuery,
  FileStat,
  FileType,
  PathSpec,
} from '../../../src/types.ts'
import { RAMVFS } from '../../../src/vfs/ram/ram.ts'
import type { FileSearchControls } from '../../../src/vfs/types.ts'
import type { Workspace } from '../../../src/workspace/workspace/workspace.ts'
import { FileBatch } from '../../../src/workspace/dispatcher/search_batch.ts'

export class IndexedRAM extends RAMVFS {
  override readonly searchCoversTree = true

  constructor(private readonly hits: FileEntry[]) {
    super()
  }

  beforeYield?: () => Promise<void>
  searches = 0

  override searchFiles(
    _scope: PathSpec,
    _query: FileSearchQuery,
    _controls: FileSearchControls,
  ): Promise<AsyncIterable<FileEntry> | null> {
    this.searches++
    return Promise.resolve(this.candidates())
  }

  private async *candidates(): AsyncIterable<FileEntry> {
    await this.beforeYield?.()
    for (const entry of this.hits) yield entry
  }
}

export const encode = (data: string): Uint8Array => new TextEncoder().encode(data)

export const APPLE_QUERY: FileSearchQuery = Object.freeze({
  patterns: null,
  syntax: null,
  modes: null,
  texts: ['apple'],
  wholeWord: false,
  ignoreCase: false,
  shouldSearchFile: () => true,
  shouldEnterDirectory: () => true,
})

export function hit(
  virtual: string,
  key: string,
  data = 'apple',
  revision: string | null = null,
): FileEntry {
  const content = encode(data)
  return {
    path: PathSpec.fromStrPath(virtual, key),
    stat: new FileStat({
      name: key.split('/').at(-1) ?? '',
      type: FileType.FILE,
      size: content.byteLength,
      revision,
    }),
    content,
  }
}

export async function search(ws: Workspace, scope: string): Promise<FileBatch> {
  const batch = await ws.dispatch('search_files', scope, [APPLE_QUERY], {
    inline_bytes: 1024,
    prune: true,
  })
  if (!(batch instanceof FileBatch)) throw new Error('expected a search batch')
  return batch
}
