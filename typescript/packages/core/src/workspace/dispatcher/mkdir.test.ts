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

import { describe, expect, it } from 'vitest'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { erofs } from '../../errors/fs.ts'
import type { Policy } from '../../policy/base.ts'
import type { VfsContext, VfsResultContext } from '../../policy/types.ts'
import { MountMode } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'

const ENC = new TextEncoder()

describe('the turf mode gates the node table', () => {
  it.each([
    ['/ro/d', false, 'EEXIST'],
    ['/ro/d', true, null],
    ['/ro/f', false, 'EEXIST'],
    ['/ro/f/x', false, 'ENOTDIR'],
    ['/ro/gone/x', false, 'ENOENT'],
    ['/ro/gone/x', true, 'EROFS'],
    ['/ro/new', false, 'EROFS'],
  ] as const)('a read-only mkdir of %s (parents %s) answers %s', async (path, parents, code) => {
    // mkdir(2) on a read-only filesystem refuses only a create it would
    // really make: a taken name is EEXIST, a file in the chain ENOTDIR, and
    // `mkdir -p` of a directory already there succeeds.
    const ram = new RAMVFS()
    ram.store.files.set('/f', ENC.encode('x'))
    ram.store.dirs.add('/d')
    const ws = new Workspace({ '/ro': [ram, MountMode.READ] })
    try {
      const call = ws.dispatch('mkdir', path, [], { parents })
      if (code === null) await call
      else await expect(call).rejects.toMatchObject({ code })
    } finally {
      await ws.close()
    }
  })

  it('a policy refusal stands on a read-only mkdir', async () => {
    // The lookup answers for the mount's mode, never for a policy: a
    // policy's own read-only refusal stands where the directory exists.
    const refuse: Policy = {
      preVfs: (ctx: VfsContext) =>
        ctx.call.name === 'mkdir'
          ? { kind: 'deny', reason: 'no dirs', error: erofs(ctx.path.virtual) }
          : null,
    }
    const ram = new RAMVFS()
    ram.store.dirs.add('/d')
    const ws = new Workspace({ '/ro': [ram, MountMode.READ] }, { policies: [refuse] })
    try {
      await expect(ws.dispatch('mkdir', '/ro/d', [], { parents: true })).rejects.toMatchObject({
        code: 'EROFS',
      })
    } finally {
      await ws.close()
    }
  })

  it('a read-only mkdir the lookup answers completes', async () => {
    // `mkdir -p` of a directory already there succeeds, through postVfs
    // like any op that succeeds.
    const done: string[] = []
    const seen: Policy = {
      postVfs: (ctx: VfsResultContext) => {
        if (ctx.call.name === 'mkdir') done.push(ctx.path.virtual)
        return null
      },
    }
    const ram = new RAMVFS()
    ram.store.dirs.add('/d')
    const ws = new Workspace({ '/ro': [ram, MountMode.READ] }, { policies: [seen] })
    try {
      await ws.dispatch('mkdir', '/ro/d', [], { parents: true })
      expect(done).toEqual(['/ro/d'])
    } finally {
      await ws.close()
    }
  })
})
