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
