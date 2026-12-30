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

import { searched, secretHidden } from '../../../tests/fixtures/dispatched_ops.ts'
import { describe, expect, it, vi } from 'vitest'
import { setCurrentSession } from '../../context/session_context.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { type FileStat, FileType, MountMode, type PathSpec } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'

const ENC = new TextEncoder()

class UnsizedRAM extends RAMVFS {
  override readonly cachesReads = true

  override async stat(path: PathSpec): Promise<FileStat> {
    return (await super.stat(path)).with({ size: null })
  }
}

describe('a stat with no size', () => {
  it('does not probe cached bytes for a directory', async () => {
    const vfs = new UnsizedRAM()
    vfs.store.dirs.add('/')
    vfs.store.dirs.add('/d')
    const ws = new Workspace({ '/api': vfs })
    try {
      await ws.cache.set('/api/d', ENC.encode('not a file'))
      const get = vi.spyOn(ws.cache, 'get')
      const row = await ws.vfs.stat('/api/d')
      expect([row.type, row.size]).toEqual([FileType.DIRECTORY, null])
      expect(get.mock.calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('takes the cached length once a read kept the bytes', async () => {
    // An API mount cannot size a file without fetching it; once a read kept
    // its bytes, every caller of the dispatcher sees their length.
    const vfs = new UnsizedRAM()
    vfs.store.dirs.add('/')
    vfs.store.files.set('/f', new TextEncoder().encode('hello\n'))
    const ws = new Workspace({ '/api': vfs }, { cache: {}, mode: MountMode.WRITE })
    try {
      expect((await ws.vfs.stat('/api/f')).size).toBeNull()
      await ws.vfs.read('/api/f')
      expect((await ws.vfs.stat('/api/f')).size).toBe('hello\n'.length)
    } finally {
      await ws.close()
    }
  })
})

describe('a hide filters a one-call read', () => {
  // Twin of test_a_hide_filters_a_tree_read_instead_of_declining.
  it('answers a tree read without the hidden entries', async () => {
    const ws = new Workspace({ '/ram': searched() })
    try {
      const found = await setCurrentSession(secretHidden(), () =>
        ws.dispatch('read_tree', '/ram/d'),
      )
      expect([...(found as Map<string, FileStat>).keys()]).toEqual(['a.txt'])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_hide_drops_its_files_from_a_search.
  it('drops the hidden files from a search', async () => {
    const ws = new Workspace({ '/ram': searched() })
    try {
      await setCurrentSession(secretHidden(), async () => {
        const hits = (await ws.dispatch('files_containing', '/ram/d', ['a'], {
          whole_word: false,
          ignore_case: false,
        })) as PathSpec[]
        expect(hits.map((hit) => hit.virtual)).toEqual(['/ram/d/a.txt'])
      })
    } finally {
      await ws.close()
    }
  })
})

describe('a link at the final name', () => {
  function linked(mounts: Record<string, RAMVFS>): Workspace {
    return new Workspace(mounts, {
      mode: MountMode.WRITE,
    })
  }

  it('a subtree read names the links on its own mount', async () => {
    // No backend stores a link, so the walk a subtree read stands in for
    // meets them only here; one below a nested mount is that mount's.
    const ws = linked({ '/base/': new RAMVFS(), '/base/inner/': new RAMVFS() })
    try {
      await ws.shell('echo hi > /base/f.txt')
      await ws.shell('ln -s /base/f.txt /base/kept')
      await ws.shell('ln -s /base/f.txt /base/inner/lnk')
      const tree = (await ws.dispatch('read_tree', '/base', [], { nofollow: true })) as Map<
        string,
        FileStat
      >
      expect([...tree.keys()].sort()).toEqual(['f.txt', 'kept'])
      expect(tree.get('kept')?.type).toBe(FileType.SYMLINK)
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_subtree_read_answers_a_link_over_what_the_backend_holds.
  it('a subtree read answers a link over what the backend holds', async () => {
    // A writer past mirage can put a key where a link stands; a stat of the
    // name answers the link, so the subtree read answers it too.
    const ram = new RAMVFS()
    const ws = linked({ '/base/': ram })
    try {
      await ws.shell('echo hi > /base/f.txt')
      await ws.shell('ln -s /base/f.txt /base/d')
      ram.store.dirs.add('/d')
      ram.store.files.set('/d/x', new TextEncoder().encode('x'))
      const tree = (await ws.dispatch('read_tree', '/base', [], { nofollow: true })) as Map<
        string,
        FileStat
      >
      const row = (await ws.dispatch('stat', '/base/d', [], { nofollow: true })) as FileStat
      expect([...tree.keys()].sort()).toEqual(['d', 'f.txt'])
      expect([tree.get('d')?.type, row.type]).toEqual([FileType.SYMLINK, FileType.SYMLINK])
    } finally {
      await ws.close()
    }
  })
})
