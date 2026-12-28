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

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RAMVFS, type RAMVFSState } from '@struktoai/mirage-core/vfs/ram/ram'
import type { VFSStateBase } from '@struktoai/mirage-core/vfs/types'
import { MountMode } from '@struktoai/mirage-core/types'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import { toStateDict } from '@struktoai/mirage-core/workspace/snapshot/state'
import { installFakeNavigator, makeMockRoot } from '../tests/test-utils.ts'
import { buildVfs, registerVfs } from './vfs/registry.ts'
import { Workspace } from './workspace.ts'

let restoreNav: () => void

beforeEach(() => {
  restoreNav = installFakeNavigator(() => makeMockRoot())
})
afterEach(() => {
  restoreNav()
})

describe('@struktoai/mirage-browser Workspace', () => {
  it('runs `echo hi` end-to-end', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    const res = await ws.shell('echo hi')
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toBe('hi\n')
    await ws.close()
  })

  it('assigns a unique sessionId per Workspace by default', async () => {
    const a = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    const b = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    expect(a.sessionManager.defaultId).not.toBe('default')
    expect(b.sessionManager.defaultId).not.toBe('default')
    expect(a.sessionManager.defaultId).not.toBe(b.sessionManager.defaultId)
    await a.close()
    await b.close()
  })

  it('honors an explicit sessionId option', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, sessionId: 'pinned' },
    )
    expect(ws.sessionManager.defaultId).toBe('pinned')
    await ws.close()
  })
})

/** Keeps its content under a key of its own. */
class PagesVFS extends RAMVFS {
  override getState(): RAMVFSState {
    return { type: 'pages', pages: super.getState() } as unknown as RAMVFSState
  }

  override loadState(state: VFSStateBase): void {
    super.loadState((state as unknown as { pages: RAMVFSState }).pages)
  }
}

it('restores a backend registered as disk through its own factory', async () => {
  registerVfs('disk', () => Promise.resolve(new PagesVFS()))
  const pages = new Mount(await buildVfs('disk'), { vfsRef: 'disk' })
  const ws = new Workspace({ '/p': pages }, { mode: MountMode.WRITE })
  await ws.shell('echo one > /p/a')
  const state = await toStateDict(ws)
  await ws.close()
  expect(state.mounts[0]).toMatchObject({ vfs_ref: 'disk', vfs_state: { type: 'pages' } })
  const restored = await Workspace.fromState(state)
  expect((await restored.shell('cat /p/a')).stdoutText).toBe('one\n')
  await restored.close()
})

it('refuses to deny an address in any network setting, as a page never sees one', async () => {
  const network = { denied_domains: ['10.0.0.0/8'] }
  const unseen = /never sees the address/
  expect(() => new Workspace({}, { network })).toThrow(unseen)
  expect(() => new Workspace({}, { profiles: { guest: { network } } })).toThrow(unseen)
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    expect(() => {
      ws.setProfile('guest', { network })
    }).toThrow(unseen)
    expect(() => ws.createSession('guest', { profile: { network } })).toThrow(unseen)
    ws.createSession('guest')
    await expect(ws.setSessionProfile('guest', { network })).rejects.toThrow(unseen)
    await ws.setSessionProfile('guest', { network: { denied_domains: ['evil.test'] } })
  } finally {
    await ws.close()
  }
})

it('handles binary grep through the browser workspace', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell("printf 'needle\\000tail\\n' > /data/report.pdf")
    const normal = await ws.shell('grep needle /data/report.pdf')
    expect(normal.exitCode).toBe(0)
    expect(normal.stdout.length).toBe(0)
    expect(new TextDecoder().decode(normal.stderr)).toContain('binary file matches')
    const skipped = await ws.shell('grep -I needle /data/report.pdf')
    expect(skipped.exitCode).toBe(1)
    expect(skipped.stdout.length).toBe(0)
    const text = await ws.shell('grep -a needle /data/report.pdf')
    expect(text.stdout).toEqual(new TextEncoder().encode('needle\0tail\n'))
  } finally {
    await ws.close()
  }
})
