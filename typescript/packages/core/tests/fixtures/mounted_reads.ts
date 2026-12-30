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

import { VFS } from '../../src/vfs/base.ts'
import { MountMode, type PathSpec, type FileRead, FileStat, FileType } from '../../src/types.ts'
import { MountEntry } from '../../src/workspace/mount/mount.ts'

export class StubVFS extends VFS {
  override readonly name = 'ram'
  override close(): Promise<void> {
    return Promise.resolve()
  }
}

export function makeMount(mode: MountMode = MountMode.WRITE, vfs: VFS = new StubVFS()): MountEntry {
  return new MountEntry({ prefix: '/ram/', vfs, mode })
}

// A store that reads named files together and no batch, each row carrying
// the file's version.
export class ReadsMany extends StubVFS {
  asked = 0

  constructor(private readonly files: Record<string, Uint8Array>) {
    super()
  }

  override readMany(paths: readonly PathSpec[]): Promise<AsyncIterable<FileRead>> {
    this.asked += 1
    return Promise.resolve(this.rows(paths))
  }

  private async *rows(paths: readonly PathSpec[]): AsyncIterable<FileRead> {
    for (const path of paths) {
      await Promise.resolve()
      const data = this.files[path.vfsPath] ?? new Uint8Array(0)
      yield {
        path,
        data,
        stat: new FileStat({
          name: path.vfsPath,
          type: FileType.FILE,
          size: data.length,
          fingerprint: `v-${path.vfsPath}`,
          revision: `r-${path.vfsPath}`,
        }),
      }
    }
  }
}
