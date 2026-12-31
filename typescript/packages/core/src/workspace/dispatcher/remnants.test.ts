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

import { currentCaller } from '../../context/session_context.ts'
import { describe, expect, it, vi } from 'vitest'
import { setCurrentSession } from '../../context/session_context.ts'
import { revisionFor } from '../../observe/context.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { MountMode } from '../../types.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from '../workspace/workspace.ts'

const DEC = new TextDecoder()

describe('the fenced remnant cascade rides the mount frame', () => {
  it('a fenced backend op reads the pinned revision and names its mount', async () => {
    // fencedCall reruns backend ops outside `dispatch`, and Python's
    // twin routes them through `Mount.call`, which binds the
    // mount prefix AND the revision pins. A fenced readdir/stat that
    // reads unpinned answers from the wrong version of a
    // revision-pinned mount, so the binding is pinned here through the
    // one public trigger: an rmdir whose only remnants the session
    // cannot see.
    const ram = new RAMVFS()
    const ws = new Workspace({ '/ram': ram }, { mode: MountMode.WRITE })
    try {
      await ws.shell('mkdir /ram/d && echo x > /ram/d/h.txt')
      const original = ram.readdir.bind(ram)
      let seen: string | null | undefined
      const mounts = new Set<string | null>()
      ram.readdir = (path) => {
        seen = revisionFor('/ram/d/h.txt')
        mounts.add(currentCaller().write?.prefix ?? null)
        return original(path)
      }
      const internals = ws as unknown as {
        registry: { mountFor(path: string): { revisions: Map<string, string> } }
      }
      internals.registry.mountFor('/ram/d').revisions.set('/ram/d/h.txt', 'r1')
      const sess = new SessionState({
        sessionId: 'agent',
        visibility: { paths: { paths: ['/ram/d/h.txt'] } },
      })
      await setCurrentSession(sess, () => ws.dispatch('rmdir', '/ram/d'))
      expect(seen).toBe('r1')
      expect([...mounts]).toEqual(['/ram/'])
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('a stream an op hands back pulls under the mount frame', async () => {
    // The backend's body runs on each pull, after dispatch returns, so the
    // stream keeps the frame the op ran in: the mount's pins and write context.
    const seen: [string | null | undefined, string | undefined][] = []
    class Lazy extends RAMVFS {
      override follow(): Promise<AsyncIterable<Uint8Array> | null> {
        return Promise.resolve(
          (async function* () {
            await Promise.resolve()
            seen.push([revisionFor('/ram/f'), currentCaller().write?.prefix])
            yield new Uint8Array([10])
          })(),
        )
      }
    }
    const ws = new Workspace({ '/ram': new Lazy() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('echo x > /ram/f')
      ws.namespace.mountFor('/ram/f').revisions.set('/ram/f', 'r1')
      const stream = (await ws.dispatch('follow', '/ram/f', [1, 1])) as AsyncIterable<Uint8Array>
      for await (const chunk of stream) expect(chunk).toEqual(new Uint8Array([10]))
      expect(seen).toEqual([['r1', '/ram/']])
    } finally {
      await ws.close()
    }
  })
})

describe('rmdir namespace entries', () => {
  it.each([false, true])(
    'accounts for a directory containing only a link (hidden=%s)',
    async (hidden) => {
      const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
      try {
        await ws.shell('mkdir /data/d; ln -s nowhere /data/d/link')
        const session = ws.createSession('remover', {
          profile: { paths: { hide: hidden ? ['/data/d/link'] : [] } },
        })
        await setCurrentSession(session, async () => {
          if (hidden) await ws.vfs.rmdir('/data/d')
          else await expect(ws.vfs.rmdir('/data/d')).rejects.toMatchObject({ code: 'ENOTEMPTY' })
        })
        expect(ws.namespace.isLink('/data/d/link')).toBe(!hidden)
      } finally {
        await ws.close()
      }
    },
  )

  it('takes a link into hidden space with the directory', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell(
        'mkdir -p /data/secret /data/d; echo s > /data/secret/f; ln -s /data/secret/f /data/d/l',
      )
      const session = ws.createSession('remover', {
        profile: { paths: { hide: ['/data/secret'] } },
      })
      await setCurrentSession(session, () => ws.vfs.rmdir('/data/d'))
      expect(ws.namespace.isLink('/data/d/l')).toBe(false)
      expect(DEC.decode((await ws.shell('ls /data')).stdout)).toBe('secret\n')
    } finally {
      await ws.close()
    }
  })

  it('keeps a link created while the backend removes the directory', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('mkdir /data/d; ln -s nowhere /data/d/old')
      const mount = ws.mount('/data')
      const call = mount.callKeyed.bind(mount)
      vi.spyOn(mount, 'callKeyed').mockImplementation(async (name, ...rest) => {
        if (name === 'rmdir')
          await ws.dispatch('symlink', '/data/d/late', [], { target: 'nowhere' })
        return call(name, ...rest)
      })
      const session = ws.createSession('remover', {
        profile: { paths: { hide: ['/data/d/old'] } },
      })
      await setCurrentSession(session, () => ws.vfs.rmdir('/data/d'))
      expect(ws.namespace.isLink('/data/d/old')).toBe(false)
      expect(ws.namespace.readlink('/data/d/late')).toBe('nowhere')
    } finally {
      await ws.close()
    }
  })
})
