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

import { expect, it } from 'vitest'
import { walkKey } from '../../../../core/object_store/readdir.ts'
import { FileStat, FileType, type PathSpec } from '../../../../types.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { BaseVFS } from '../../../../vfs/base.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import type { Handed } from '../../../../vfs/types.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

// A RAM mount held to two files, with no tree read, noting the limit each
// listing is handed. Twin of Python's AskedRAM.
class AskedRAM extends RAMVFS {
  readonly asked: (number | undefined)[] = []
  override walkLimit = 2

  constructor() {
    super()
    this.store.dirs.add('/d')
    for (const name of ['a', 'b', 'c']) this.store.files.set(`/d/${name}`, new Uint8Array())
  }

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[]> {
    this.asked.push(handed?.limit)
    return super.readdir(path)
  }
}
Object.defineProperty(AskedRAM.prototype, 'readTree', {
  value: (BaseVFS.prototype as unknown as Record<string, unknown>).readTree,
})

// Twin of test_a_walk_hands_its_listing_the_limit.
it.each(['find /ram/d -maxdepth 1', 'tree /ram/d'])(
  '%s hands its listing the limit',
  async (line) => {
    const vfs = new AskedRAM()
    const ws = new Workspace({ '/ram': vfs })
    try {
      await ws.shell(line)
      expect(vfs.asked).toEqual([3])
    } finally {
      await ws.close()
    }
  },
)

// A RAM mount that streams its subtree a row at a time, noting each row a
// walk pulls, with no walk limit unless a test sets one. Twin of Python's
// WalkedRAM.
class WalkedRAM extends RAMVFS {
  override walkLimit = -1
  readonly pulled: string[] = []

  constructor() {
    super()
    for (const dir of ['/d', '/d/a']) this.store.dirs.add(dir)
    for (const name of ['/d/a/x', '/d/b', '/d/c']) this.store.files.set(name, ENC.encode('x'))
  }

  override walkTree(path: PathSpec): AsyncIterable<[string, FileStat][]> {
    return this.rows(`${path.mountPath.replace(/\/+$/, '')}/`)
  }

  private async *rows(below: string): AsyncGenerator<[string, FileStat][]> {
    const rows: [string, FileStat][] = [
      ...[...this.store.dirs]
        .filter((key) => key.startsWith(below))
        .map((key): [string, FileStat] => [
          key.slice(below.length),
          new FileStat({ name: key.slice(key.lastIndexOf('/') + 1), type: FileType.DIRECTORY }),
        ]),
      ...[...this.store.files]
        .filter(([key]) => key.startsWith(below))
        .map(([key, data]): [string, FileStat] => [
          key.slice(below.length),
          new FileStat({
            name: key.slice(key.lastIndexOf('/') + 1),
            type: FileType.FILE,
            size: data.byteLength,
          }),
        ]),
    ]
    rows.sort(([a], [b]) => compareCodePoints(walkKey(a), walkKey(b)))
    for (const [rel, row] of rows) {
      this.pulled.push(rel)
      yield await Promise.resolve([[rel, row]])
    }
  }
}

// Twin of test_find_takes_a_streamed_walk_no_further_than_it_reads.
it('takes a streamed walk no further than it reads', async () => {
  const vfs = new WalkedRAM()
  const ws = new Workspace({ '/ram': vfs })
  try {
    const quit = await ws.shell('find /ram/d -name b -print -quit')
    expect(DEC.decode(quit.stdout)).toBe('/ram/d/b\n')
    expect(vfs.pulled).toEqual(['a', 'a/x', 'b'])
    const files = await ws.shell('find /ram/d -type f')
    expect(DEC.decode(files.stdout)).toBe('/ram/d/a/x\n/ram/d/b\n/ram/d/c\n')
  } finally {
    await ws.close()
  }
})

// A stream would hand every row under a pruned folder before the names past
// it; a walk that prunes lists folder by folder, never opening the folder it
// prunes. Twin of test_find_lists_a_pruning_walk_folder_by_folder.
it('lists a pruning walk folder by folder', async () => {
  const vfs = new WalkedRAM()
  const ws = new Workspace({ '/ram': vfs })
  try {
    const pruned = await ws.shell('find /ram/d -name a -prune -o -print')
    expect(DEC.decode(pruned.stdout)).toBe('/ram/d\n/ram/d/b\n/ram/d/c\n')
    expect(vfs.pulled).toEqual([])
    await ws.shell('find /ram/d -depth -name a -prune -o -print')
    expect(vfs.pulled).toEqual(['a', 'a/x', 'b', 'c'])
  } finally {
    await ws.close()
  }
})

// A stream read in the walk's order would read all of a skipped folder to
// reach the next name, so a walk the limit caps lists each folder instead, as
// far as the limit lets it. Twin of
// test_find_lists_a_capped_walk_folder_by_folder.
it('lists a capped walk folder by folder', async () => {
  const vfs = new WalkedRAM()
  vfs.walkLimit = 2
  const ws = new Workspace({ '/ram': vfs })
  try {
    const quit = await ws.shell('find /ram/d -name b -print -quit')
    expect(DEC.decode(quit.stdout)).toBe('/ram/d/b\n')
    expect(vfs.pulled).toEqual([])
  } finally {
    await ws.close()
  }
})
