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
import type * as LookAhead from '../../src/commands/builtin/look_ahead.ts'
import { type FileEntry, FileStat, FileType, MountMode, type PathSpec } from '../../src/types.ts'
import { mountedPath } from '../../src/utils/key_prefix.ts'
import { RAMVFS } from '../../src/vfs/ram/ram.ts'
import { Workspace } from '../../src/workspace/workspace/workspace.ts'
import { simulate } from './driver.ts'

const known = vi.hoisted(() => ({ readsAhead: true }))
vi.mock('../../src/commands/builtin/look_ahead.ts', async (load) => {
  const { lookAhead } = await load<typeof LookAhead>()
  return {
    lookAhead: ((walk, next, ...rest) =>
      lookAhead(walk, known.readsAhead ? next : null, ...rest)) as typeof lookAhead,
  }
})

const ENC = new TextEncoder()
// How many files a walk names ahead of the one being read.
const NAMED_AHEAD = 96

/**
 * Folders of one file each, listed one by one, and all of them before a file is
 * read. The first file has more lines than a command prints.
 */
class FileAFolderStore extends RAMVFS {
  override readonly local: boolean = false
  override readonly concurrentReads: number = 8
  listed = 0

  constructor() {
    super()
    for (let i = 0; i < 150; i++) {
      const folder = `/d${String(i).padStart(3, '0')}`
      this.store.dirs.add(folder)
      this.store.files.set(`${folder}/f`, ENC.encode('needle\n'.repeat(i === 0 ? 3000 : 1)))
    }
  }

  override supports(name: string): boolean {
    return name !== 'read_tree' && super.supports(name)
  }

  override async readdir(...args: Parameters<RAMVFS['readdir']>): Promise<FileStat[]> {
    this.listed += 1
    await new Promise((resolve) => setTimeout(resolve, 1))
    return super.readdir(...args)
  }

  override async read(...args: Parameters<RAMVFS['read']>): Promise<Uint8Array> {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    return (await super.read(...args)) as Uint8Array
  }

  override searchFiles(scope: PathSpec): Promise<AsyncIterable<FileEntry> | null> {
    return Promise.resolve(this.hits(scope))
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  private async *hits(scope: PathSpec): AsyncIterable<FileEntry> {
    for (const [key, data] of this.store.files) {
      const stat = new FileStat({ name: 'f', type: FileType.FILE, size: data.byteLength })
      yield { path: mountedPath(scope, key), stat }
    }
  }
}

async function listed(line: string, readsAhead: boolean): Promise<number> {
  known.readsAhead = readsAhead
  const store = new FileAFolderStore()
  await simulate(0, async (_, afterwards) => {
    const ws = new Workspace({ '/m': store }, { mode: MountMode.WRITE })
    afterwards(() => ws.close())
    await ws.shell(line)
  })
  return store.listed
}

it.each(['grep -rn needle /m', 'rg -n needle /m', 'head -1 <(grep -rn needle /m)'])(
  'the walk lists no further than the files it names: %s',
  async (line) => {
    const alone = await listed(line, false)
    const ahead = await listed(line, true)
    expect(ahead).toBeGreaterThan(alone)
    expect(ahead).toBeLessThanOrEqual(alone + NAMED_AHEAD)
  },
)
