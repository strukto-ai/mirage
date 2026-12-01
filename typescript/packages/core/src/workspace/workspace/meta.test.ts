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
import type { StagedLanding } from '../../cache/staged/types.ts'
import { OwnRead } from '../../cache/types.ts'
import type { MachineOwner, MachineStart } from '../../machine/types.ts'
import { SessionManager } from '../session/manager.ts'
import { RAMWorkspaceStateStore } from '../store/ram.ts'
import { WorkspaceMeta } from './meta.ts'

const NOBODY: MachineOwner = { host: '', pid: 0, started: 0 }

function meta(store = new RAMWorkspaceStateStore()): WorkspaceMeta {
  return new WorkspaceMeta('ws1', store, new SessionManager('default'), false, {
    owner: () => Promise.resolve(NOBODY),
    ownerRuns: () => Promise.resolve(null),
  })
}

function start(tag: string): MachineStart {
  return { tag, owner: { host: 'host:boot', pid: 7, started: 100 }, at: 200 }
}

describe('WorkspaceMeta machine starts', () => {
  it('holds the start kept first and answers a second with it', async () => {
    const store = new RAMWorkspaceStateStore()
    const record = meta(store)
    expect(await record.beginStart('box', start('mine'))).toEqual(start('mine'))
    expect(await record.beginStart('box', start('theirs'))).toEqual(start('mine'))
    expect(await meta(store).startOf('box')).toEqual(start('mine'))
  })

  it('ends a start as the machine it made is kept', async () => {
    const record = meta()
    await record.beginStart('box', start('mine'))
    await record.remember('box', 'sb-1')
    expect([await record.recall('box'), await record.startOf('box')]).toEqual(['sb-1', null])
  })

  it('leaves a start with another tag when ending one', async () => {
    const record = meta()
    await record.beginStart('box', start('theirs'))
    await record.endStart('box', 'mine')
    expect(await record.startOf('box')).toEqual(start('theirs'))
    await record.endStart('box', 'theirs')
    expect(await record.startOf('box')).toBeNull()
  })

  it("drops a machine's start as it is forgotten and spares the others", async () => {
    const record = meta()
    await record.remember('other', 'sb-9')
    await record.beginStart('box', start('mine'))
    await record.forget('box')
    expect(await record.startOf('box')).toBeNull()
    expect(await record.remembered()).toEqual({ other: 'sb-9' })
  })

  it('keeps no start once another build kept its machine', async () => {
    // Another build kept its sandbox after this one found none: a start here
    // would make a second sandbox and overwrite the first.
    const record = meta()
    await record.remember('box', 'sb-theirs')
    expect(await record.beginStart('box', start('mine'))).toBeNull()
    expect(await record.startOf('box')).toBeNull()
  })

  it('keeps a found machine only while its start stands', async () => {
    const record = meta()
    await record.beginStart('box', start('theirs'))
    expect(await record.adopt('box', 'mine', 'sb-mine')).toBe(false)
    expect([await record.recall('box'), await record.startOf('box')]).toEqual([
      null,
      start('theirs'),
    ])
    expect(await record.adopt('box', 'theirs', 'sb-theirs')).toBe(true)
    expect([await record.recall('box'), await record.startOf('box')]).toEqual(['sb-theirs', null])
    expect(await record.adopt('box', 'theirs', 'sb-theirs')).toBe(true)
  })

  it('keeps the tag and time of a released start, but no owner', async () => {
    const record = meta()
    await record.beginStart('box', start('mine'))
    await record.releaseStart('box', 'other')
    expect(await record.startOf('box')).toEqual(start('mine'))
    await record.releaseStart('box', 'mine')
    expect(await record.startOf('box')).toEqual({ tag: 'mine', owner: NOBODY, at: 200 })
  })

  it('lists every start under way by name', async () => {
    const record = meta()
    await record.beginStart('box', start('a'))
    await record.beginStart('vm', start('b'))
    await record.remember('vm', 'sb-1')
    expect(await record.machineStarts()).toEqual({ box: start('a') })
  })

  it('lists the start of a machine named __proto__ as its own key', async () => {
    const record = meta()
    await record.beginStart('__proto__', start('a'))
    const starts = await record.machineStarts()
    expect(Object.keys(starts)).toEqual(['__proto__'])
    expect(Object.getPrototypeOf(starts)).toBe(Object.prototype)
  })
})

const LANDING: StagedLanding = {
  unit: 'u1',
  files: [
    {
      path: '/s3/a',
      prefix: '/s3/',
      before: 'etag-a',
      appended: false,
      location: 's3:aws:b',
      kept: 'staged:u1/0',
    },
    {
      path: '/s3/b',
      prefix: '/s3/',
      before: OwnRead.ABSENT,
      appended: false,
      location: 's3:aws:b',
      kept: 'staged:u1/1',
    },
    {
      path: '/s3/log',
      prefix: '/s3/',
      before: null,
      appended: true,
      location: 's3:aws:b',
      kept: null,
    },
  ],
}

function stopped(store: RAMWorkspaceStateStore, runs: boolean | null): WorkspaceMeta {
  return new WorkspaceMeta('ws1', store, new SessionManager('default'), false, {
    owner: () => Promise.resolve(NOBODY),
    ownerRuns: () => Promise.resolve(runs),
  })
}

class LastingStore extends RAMWorkspaceStateStore {
  override readonly outlivesProcess: boolean = true
}

describe('WorkspaceMeta staged landings', () => {
  it('counts a landing lapsed only once its owner stops', async () => {
    const store = new RAMWorkspaceStateStore()
    await meta(store).beginLanding(LANDING)
    expect(await stopped(store, true).lapsedLandings()).toEqual([])
    expect(await stopped(store, null).lapsedLandings()).toEqual([])
    expect(await stopped(store, false).lapsedLandings()).toEqual([LANDING])
  })

  it('forgets an ended landing and spares the machine starts', async () => {
    const store = new RAMWorkspaceStateStore()
    const record = stopped(store, false)
    await record.beginLanding(LANDING)
    await record.beginStart('box', start('mine'))
    await record.endLanding('u1')
    await record.endLanding('u1')
    expect(await record.lapsedLandings()).toEqual([])
    expect(await record.startOf('box')).toEqual(start('mine'))
  })

  it('lets one start alone claim a lapsed landing', async () => {
    // Two starts find the landing lapsed at once: the record takes one of
    // them as its owner, so only that one finishes it. Once that one stops
    // too, the next start takes it up.
    const store = new RAMWorkspaceStateStore()
    await meta(store).beginLanding(LANDING)
    const running = new Set<number>()
    const restart = (pid: number): WorkspaceMeta =>
      new WorkspaceMeta('ws1', store, new SessionManager('default'), false, {
        owner: () => Promise.resolve({ host: 'host:boot', pid, started: 100 }),
        ownerRuns: async (other) => {
          await Promise.resolve()
          return running.has(other.pid)
        },
      })
    running.add(11).add(12)
    const claims = await Promise.all([
      restart(11).claimLanding('u1'),
      restart(12).claimLanding('u1'),
    ])
    expect([...claims].sort()).toEqual([false, true])
    expect(await restart(13).claimLanding('u1')).toBe(false)
    running.clear()
    expect(await restart(13).claimLanding('u1')).toBe(true)
    expect(await restart(14).claimLanding('u2')).toBe(false)
  })

  it('passes over a malformed landing entry', async () => {
    // Only an entry naming a process and whole files is a landing; any other
    // shape (a damaged or a newer record) is left alone, neither finished nor
    // claimed.
    const owner = { host: 'h', pid: 1, started: 1 }
    const file = {
      path: '/s3/a',
      prefix: '/s3/',
      before: 'etag-a',
      location: 's3:aws:b',
      kept: null,
    }
    const store = new RAMWorkspaceStateStore()
    await store.replaceMeta('ws1', {
      workspace_id: 'ws1',
      default_session_id: 'default',
      staged_landings: {
        'not-a-dict': 'x',
        'no-files': { owner },
        'file-not-a-dict': { owner, files: ['x'] },
        'no-path': { owner, files: [{ ...file, path: 1 }] },
        'no-location': { owner, files: [{ ...file, location: 1 }] },
        'bad-before': { owner, files: [{ ...file, before: 1 }] },
        'bad-kept': { owner, files: [{ ...file, kept: 1 }] },
        'owner-not-a-dict': { owner: 'x', files: [file] },
        'bad-pid': { owner: { ...owner, pid: '1' }, files: [file] },
        'bad-started': { owner: { ...owner, started: '1' }, files: [file] },
        good: { owner, files: [file] },
      },
    })
    const record = stopped(store, false)
    expect((await record.lapsedLandings()).map((each) => each.unit)).toEqual(['good'])
    expect(await record.claimLanding('not-a-dict')).toBe(false)
    expect(await record.claimLanding('bad-pid')).toBe(false)
  })

  it('keeps landings only where the sessions group outlives the process', () => {
    expect([
      meta(new RAMWorkspaceStateStore()).keepsLandings,
      meta(new LastingStore()).keepsLandings,
      meta(new RAMWorkspaceStateStore({ sessions: new LastingStore() })).keepsLandings,
    ]).toEqual([false, true, true])
  })
})
