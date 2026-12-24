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

import { expect, it, vi } from 'vitest'

import { type FileEntry, FileStat, FileType, MountMode, type PathSpec } from '../../types.ts'
import type * as asyncContextModule from '../../utils/async_context.ts'
import { mountedPath } from '../../utils/key_prefix.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Mount } from '../../workspace/mount/spec.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'

// A runtime that cannot tell which task is calling, as in a browser.
vi.mock('../../utils/async_context.ts', async (importOriginal) => {
  const real = await importOriginal<typeof asyncContextModule>()
  return {
    ...real,
    asyncContextIsolatesTasks: false,
    createAsyncContext<T>() {
      return new real.FallbackStorage<T>()
    },
  }
})

const ENC = new TextEncoder()

/** A store with an index, one file, and a folder whose listing never ends. */
class StalledStore extends RAMVFS {
  override readonly local: boolean = false
  override readonly concurrentReads: number = 8
  readonly calls: string[] = []

  constructor(text: string) {
    super()
    this.store.files.set('/a', ENC.encode(text))
    this.store.dirs.add('/b')
  }

  override supports(name: string): boolean {
    return name !== 'read_tree' && super.supports(name)
  }

  override searchFiles(scope: PathSpec): Promise<AsyncIterable<FileEntry> | null> {
    return Promise.resolve(this.hits(scope))
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  private async *hits(scope: PathSpec): AsyncIterable<FileEntry> {
    const size = this.store.files.get('/a')?.byteLength ?? null
    yield {
      path: mountedPath(scope, '/a'),
      stat: new FileStat({ name: 'a', type: FileType.FILE, size }),
    }
  }

  override async readdir(...args: Parameters<RAMVFS['readdir']>): Promise<FileStat[]> {
    this.calls.push(`list ${args[0].vfsPath}`)
    if (args[0].vfsPath === 'b') await new Promise(() => undefined)
    return super.readdir(...args)
  }

  override read(...args: Parameters<RAMVFS['read']>): ReturnType<RAMVFS['read']> {
    this.calls.push(`read ${args[0].vfsPath}`)
    return super.read(...args)
  }
}

it('a walk whose calls could not be cancelled does not go ahead of its command', async () => {
  const store = new StalledStore('needle\n'.repeat(3000))
  const ws = new Workspace({ '/m': new Mount(store, { mode: MountMode.WRITE }) })
  // The output is cut in the first file.
  await ws.shell('grep -rn needle /m')
  expect(store.calls).toEqual(['list ', 'read a'])
  await ws.close()
})
