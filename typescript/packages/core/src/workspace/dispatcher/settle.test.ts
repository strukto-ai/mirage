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
import { materialize, type ByteSource } from '../../io/types.ts'
import { record, recordingScope, startOp } from '../../observe/context.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { MountMode, PathSpec } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { Tape, TAPE } from '../../../tests/workspace/fixtures/dispatched.ts'

const ENC = new TextEncoder()

const DEC = new TextDecoder()

describe('a rename moves what the node table holds', () => {
  it('carries the node at the source itself', async () => {
    // The subtree below the source was re-anchored and the source's own
    // node was not, so an overlay recorded there stayed at the emptied
    // name: it never reached the landing, and whatever was created at
    // the old name next inherited it.
    const ws = new Workspace({ '/a': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('printf one > /a/f.txt')
      await ws.namespace.setAttrs('/a/f.txt', { mode: 0o400 })
      await ws.dispatch('rename', '/a/f.txt', [PathSpec.fromStrPath('/a/g.txt')])
      expect(ws.namespace.metaFor('/a/f.txt')).toBeNull()
      expect(ws.namespace.metaFor('/a/g.txt')?.mode).toBe(0o400)
    } finally {
      await ws.close()
    }
  })

  it('replaces the node at the landing', async () => {
    // rename(2) replaces the destination, so the overlay it carried
    // goes with it rather than staying to shadow what just landed; what
    // lands there is the moved file's own node, its write time included.
    const ws = new Workspace({ '/a': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('printf one > /a/f.txt && printf two > /a/g.txt')
      await ws.namespace.setAttrs('/a/g.txt', { mode: 0o400 })
      const moved = ws.namespace.metaFor('/a/f.txt')
      await ws.dispatch('rename', '/a/f.txt', [PathSpec.fromStrPath('/a/g.txt')])
      expect(ws.namespace.metaFor('/a/g.txt')).toEqual(moved)
    } finally {
      await ws.close()
    }
  })
})

class LostReply extends Tape {
  // A store whose write lands and whose reply then breaks off.
  override async write(path: PathSpec, data: ByteSource): Promise<void> {
    this.files.set(path.vfsPath.replace(/^\/+/, ''), await materialize(data))
    throw new Error('reply lost')
  }
}

describe('a write and the cached bytes', () => {
  it('a write that throws still drops the cached bytes', async () => {
    // The store may hold the new bytes though the write threw, so the copy
    // cached before it is not served again.
    const tape = new LostReply()
    const ws = new Workspace({ '/tape': tape }, { mode: MountMode.WRITE })
    try {
      await ws.dispatch('read', TAPE)
      await expect(ws.dispatch('write', TAPE, [ENC.encode('new')])).rejects.toThrow('reply lost')
      const got = (await ws.dispatch('read', TAPE)) as Uint8Array
      expect([DEC.decode(got), tape.reads]).toEqual(['new', 2])
    } finally {
      await ws.close()
    }
  })

  it('a path the line retracted is not served from the cache', async () => {
    // A copy still running has recorded that it replaced the path, but the
    // dispatcher evicts only once the copy ends.
    const tape = new Tape()
    const ws = new Workspace({ '/tape': tape }, { mode: MountMode.WRITE })
    try {
      await ws.dispatch('read', TAPE)
      await recordingScope(async () => {
        record('copy', TAPE, 'tape', 0, startOp())
        await ws.dispatch('read', TAPE)
      })
      expect(tape.reads).toBe(2)
    } finally {
      await ws.close()
    }
  })
})
