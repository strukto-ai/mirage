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

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fileDriver } from '../../../tests/workspace/fixtures/sqlite_driver.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { SqlVFS } from '../../vfs/sql/sql.ts'
import { Mount } from '../../workspace/mount/spec.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import { DirtyOnMachineError } from './errors.ts'
import { MachineChanges, lowerReader, overlaps, runLowerOnly } from './upper.ts'

describe('MachineChanges', () => {
  it('counts a marker as overlapping itself, what is under it and what is above it', () => {
    expect(overlaps('/notes/a', '/notes/a')).toBe(true)
    expect(overlaps('/notes/a/b', '/notes/a')).toBe(true)
    expect(overlaps('/notes', '/notes/a')).toBe(true)
    expect(overlaps('/', '/notes/a')).toBe(true)
    expect(overlaps('/notes/ab', '/notes/a')).toBe(false)
    expect(overlaps('/notes/b', '/notes/a')).toBe(false)
  })

  it('refuses the host a dirty path until a new layer is bound', () => {
    const changes = new MachineChanges('/notes/', () => MountMode.WRITE)
    const [epoch, covered] = changes.bind('box', 'layer-1', false)
    expect(covered).toEqual([])
    expect(changes.dirty('box', epoch, ['/notes/a'])).toEqual(['/notes/a'])
    expect(changes.holder('/notes/a/b')).toBe('box')
    expect(changes.holder('/notes/b')).toBeNull()
    expect(() => {
      changes.check('/notes')
    }).toThrow(DirtyOnMachineError)
    expect(() => {
      changes.check('/notes')
    }).toThrow(expect.objectContaining({ code: 'EBUSY', machine: 'box' }))
    changes.check('/notes/b')
    const [again, kept] = changes.bind('box', 'layer-1', true)
    expect([again > epoch, kept]).toEqual([true, ['/notes/a']])
    expect(() => changes.dirty('box', epoch, ['/notes/b'])).toThrow(
      expect.objectContaining({ code: 'ESTALE' }),
    )
    const [fresh, none] = changes.bind('box', 'layer-2', false)
    expect([fresh !== epoch, none]).toEqual([true, []])
    expect(changes.holder('/notes/a')).toBeNull()
  })

  it('covers the mount root for a layer the host never saw that holds changes', () => {
    const changes = new MachineChanges('/notes/', () => MountMode.WRITE)
    expect(changes.bind('box', 'layer-1', true)[1]).toEqual(['/notes'])
    expect(changes.holder('/notes/anything')).toBe('box')
  })

  it('lets one machine hold the mount while it has changes', () => {
    const changes = new MachineChanges('/notes/', () => MountMode.WRITE)
    const [first] = changes.bind('box', 'layer-1', false)
    const [second] = changes.bind('other', 'layer-9', false)
    expect(() => changes.dirty('box', first, ['/notes/a'])).toThrow(
      expect.objectContaining({ code: 'ESTALE' }),
    )
    changes.dirty('other', second, ['/notes/a'])
    expect(() => changes.bind('box', 'layer-1', false)).toThrow(
      expect.objectContaining({ code: 'EBUSY' }),
    )
    expect(changes.holder('/notes/a')).toBe('other')
  })

  it('refuses a stale epoch and a path outside the mount', () => {
    const changes = new MachineChanges('/notes/', () => MountMode.WRITE)
    const [epoch] = changes.bind('box', 'layer-1', false)
    expect(() => changes.dirty('box', epoch + 1, ['/notes/a'])).toThrow(
      expect.objectContaining({ code: 'ESTALE' }),
    )
    expect(() => changes.dirty('box', epoch, ['/other/a'])).toThrow(
      expect.objectContaining({ code: 'EINVAL' }),
    )
  })

  it("lets only the changing machine's own reads of the store pass", async () => {
    const changes = new MachineChanges('/notes/', () => MountMode.WRITE)
    const [epoch] = changes.bind('box', 'layer-1', false)
    changes.dirty('box', epoch, ['/notes/a'])
    const inside = await runLowerOnly('box', () => {
      changes.check('/notes/a')
      return Promise.resolve(lowerReader())
    })
    expect(inside).toBe('box')
    expect(lowerReader()).toBeNull()
    await expect(
      runLowerOnly('other', () =>
        Promise.resolve().then(() => {
          changes.check('/notes/a')
        }),
      ),
    ).rejects.toBeInstanceOf(DirtyOnMachineError)
  })
})

describe('the host gate behind the bin view', () => {
  it('refuses a changed path the view hands to its mount, and still shows its own', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-upper-'))
    const ws = new Workspace(
      {
        '/usr': new Mount(new SqlVFS(fileDriver(join(dir, 'usr.db')), { ownsDriver: true }), {
          sync: 'never',
        }),
      },
      { mode: MountMode.WRITE },
    )
    try {
      const changes = ws.machineChanges('/usr')
      if (changes === null) throw new Error('Expected machine changes for /usr')
      const [epoch] = changes.bind('box', 'layer-1', false)
      changes.dirty('box', epoch, ['/usr/bin/customtool'])
      await expect(ws.vfs.read('/usr/bin/customtool')).rejects.toBeInstanceOf(DirtyOnMachineError)
      expect((await ws.vfs.read('/usr/bin/cat')).length).toBeGreaterThan(0)
    } finally {
      await ws.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the host gate behind a link', () => {
  it.each([
    'cat /other/alias',
    'echo new > /other/alias',
    'echo new >> /other/alias',
    'cp /other/x /other/alias',
    'cat /other/dir/a',
    'echo new > /other/dir/a',
  ])('refuses %s as the path it reaches', async (line) => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-upper-'))
    const ws = new Workspace(
      {
        '/notes': new Mount(new SqlVFS(fileDriver(join(dir, 'n.db')), { ownsDriver: true }), {
          sync: 'never',
        }),
        '/other': new RAMVFS(),
      },
      { mode: MountMode.WRITE },
    )
    try {
      await ws.vfs.write('/notes/a', 'old')
      await ws.vfs.write('/other/x', 'x')
      const changes = ws.machineChanges('/notes')
      if (changes === null) throw new Error('Expected machine changes for /notes')
      const [epoch] = changes.bind('box', 'layer-1', false)
      changes.dirty('box', epoch, ['/notes/a'])
      for (const link of ['ln -s /notes/a /other/alias', 'ln -s /notes /other/dir']) {
        expect((await ws.shell(link)).exitCode).toBe(0)
      }
      const result = await ws.shell(line)
      expect(result.exitCode).not.toBe(0)
      expect(new TextDecoder().decode(result.stderr).toLowerCase()).toContain('busy')
      const lower = await runLowerOnly('box', () => ws.vfs.read('/notes/a'))
      expect(new TextDecoder().decode(lower)).toBe('old')
    } finally {
      await ws.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('snapshots under sync: never', () => {
  it('waits until the machine holds no changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-upper-'))
    const ws = new Workspace(
      {
        '/notes': new Mount(new SqlVFS(fileDriver(join(dir, 'n.db')), { ownsDriver: true }), {
          sync: 'never',
        }),
      },
      { mode: MountMode.WRITE },
    )
    try {
      await ws.vfs.write('/notes/a', 'old')
      const changes = ws.machineChanges('/notes')
      if (changes === null) throw new Error('Expected machine changes for /notes')
      const [epoch] = changes.bind('box', 'layer-1', false)
      changes.dirty('box', epoch, ['/notes/a'])
      await expect(ws.copy()).rejects.toBeInstanceOf(DirtyOnMachineError)
      changes.bind('box', 'layer-2', false)
      await (await ws.copy()).close()
    } finally {
      await ws.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
