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

import { describe, expect, it, vi } from 'vitest'
import { setCurrentSession } from '../../context/session_context.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { FileStat } from '../../types.ts'
import { MountMode, PathSpec } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { SessionState } from '../session/session.ts'
import { type DispatcherView } from './call.ts'
import { PathProbes } from './probes.ts'

const ENC = new TextEncoder()

const DEC = new TextDecoder()

describe('a hide answers a create by what its parent answers', () => {
  it('under a hidden directory a create is ENOENT, at a hidden name under a visible one EACCES', async () => {
    // Every read on a hidden directory answered ENOENT while a create
    // beneath it answered EACCES, so a session could map a profile's
    // hidden prefixes by probing writes. The parent decides, a rename
    // destination is a create, and the shell's redirect renders the
    // same refusal an ordinary missing directory does.
    const ws = new Workspace({ '/ram': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell(
        'mkdir -p /ram/vault /ram/open && echo s > /ram/vault/secret && echo p > /ram/open/pub.txt && echo q > /ram/open/q.txt',
      )
      const sess = ws.createSession('agent', {
        profile: { paths: { hide: ['/ram/vault', '/ram/open/pub.txt'] } },
      })
      await setCurrentSession(sess, async () => {
        await expect(
          ws.dispatch('write', '/ram/vault/new.txt', [ENC.encode('x')]),
        ).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(ws.dispatch('mkdir', '/ram/vault/deeper')).rejects.toMatchObject({
          code: 'ENOENT',
        })
        // truncate creates a missing file at the requested length, so
        // it is a create too.
        await expect(ws.dispatch('truncate', '/ram/vault/new.txt', [0])).rejects.toMatchObject({
          code: 'ENOENT',
        })
        await expect(ws.dispatch('truncate', '/ram/open/pub.txt', [0])).rejects.toMatchObject({
          code: 'EACCES',
        })
        await expect(
          ws.dispatch('rename', '/ram/open/q.txt', [PathSpec.fromStrPath('/ram/vault/moved')]),
        ).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(ws.dispatch('mkdir', '/ram/vault')).rejects.toMatchObject({ code: 'EACCES' })
        await expect(
          ws.dispatch('write', '/ram/open/pub.txt', [ENC.encode('x')]),
        ).rejects.toMatchObject({ code: 'EACCES' })
        await expect(
          ws.dispatch('rename', '/ram/open/q.txt', [PathSpec.fromStrPath('/ram/open/pub.txt')]),
        ).rejects.toMatchObject({ code: 'EACCES' })
      })
      const under = await ws.shell('echo x > /ram/vault/new.txt', { sessionId: 'agent' })
      expect(DEC.decode(under.stderr)).toBe(
        'bash: line 1: /ram/vault/new.txt: No such file or directory\n',
      )
      const control = await ws.shell('echo x > /ram/ghost/new.txt', { sessionId: 'agent' })
      expect(DEC.decode(control.stderr)).toBe(
        'bash: line 1: /ram/ghost/new.txt: No such file or directory\n',
      )
      expect(DEC.decode((await ws.shell('cat /ram/vault/secret')).stdout)).toBe('s\n')
    } finally {
      await ws.close()
    }
  })
})

describe('a failed backend probe is not evidence of absence', () => {
  it('symlink refuses a name whose backend could not answer', async () => {
    class BrokenVFS extends RAMVFS {
      override stat(): Promise<FileStat> {
        return Promise.reject(new Error('401 bad credentials'))
      }
    }
    const broken = new BrokenVFS()
    const ws = new Workspace({ '/r': new RAMVFS(), '/data': broken }, { mode: MountMode.EXEC })
    try {
      // The dispatcher probes the name before linking over it. A backend that
      // cannot answer has not reported the name free, so the link must not
      // be created on the strength of that failure.
      await expect(
        ws.dispatch('symlink', '/data/notes.txt', [], { target: '/r/t' }),
      ).rejects.toThrow('401 bad credentials')
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('a failing parent listing propagates out of the parent-listing probe', async () => {
    const listing = new RAMVFS()
    // The store's key iteration is reached only by the parent readdir, not
    // by the stat probe ahead of it, so this fails exactly the one channel.
    vi.spyOn(listing.store.files, 'keys').mockImplementation(() => {
      throw new Error('backend listing failed')
    })
    const ws = new Workspace({ '/r': new RAMVFS(), '/data': listing }, { mode: MountMode.EXEC })
    try {
      // The stat probe misses on a name RAM does not hold, which is the
      // one route into the parent-listing probe. The parent's readdir is
      // the channel that fails there, and a channel that could not answer
      // is not a name reported free.
      await expect(
        ws.dispatch('symlink', '/data/notes.txt', [], { target: '/r/t' }),
      ).rejects.toThrow('backend listing failed')
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('readlink still answers ENOENT where no mount serves the path', async () => {
    const ws = new Workspace({ '/r': new RAMVFS() }, { mode: MountMode.EXEC })
    try {
      await expect(ws.dispatch('readlink', '/nowhere/x')).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await ws.close()
    }
  }, 30_000)
})

// A probe reads on the caller's behalf: a path the caller cannot see is absent
// to it, as the walk answers, and neither a policy nor the backend hears of it.
it('answers a hidden path as absent before any policy', async () => {
  const asked: string[] = []
  const ram = new RAMVFS()
  const ws = new Workspace(
    { '/data': ram },
    {
      mode: MountMode.WRITE,
      policies: [
        {
          preVfs: (ctx) => {
            asked.push(ctx.path.virtual)
            return null
          },
        },
      ],
    },
  )
  try {
    await ws.shell('mkdir /data/hid && echo k > /data/hid/x')
    const session = new SessionState({
      sessionId: 'agent',
      visibility: { paths: { paths: ['/data/hid'] } },
    })
    const { dispatcher } = ws as unknown as {
      dispatcher: { forSession(session: SessionState): DispatcherView }
    }
    const stat = vi.spyOn(ram, 'stat')
    asked.length = 0
    const probe = new PathProbes(ws.namespace).entryType(
      '/data/hid/x',
      dispatcher.forSession(session),
    )
    await expect(probe).rejects.toMatchObject({ code: 'ENOENT' })
    expect(asked).toEqual([])
    expect(stat).not.toHaveBeenCalled()
  } finally {
    await ws.close()
  }
})
