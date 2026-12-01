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

import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DiskRecordClient } from '../../record/disk.ts'
import { Workspace } from '../../../workspace.ts'
import { DiskNamespaceStore } from './disk.ts'

describe('DiskNamespaceStore', () => {
  let root: string
  let store: DiskNamespaceStore
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mir-diskns-'))
    store = new DiskNamespaceStore(root)
  })
  afterEach(async () => {
    await store.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('round-trips nodes with quoted paths, matching Python', async () => {
    await store.set('/link.txt', { target: '/m/a.txt' })
    await store.set('/sub/deep.txt', { mtime: 123 })
    const entries = await store.load()
    expect(entries.get('/link.txt')).toEqual({ target: '/m/a.txt' })
    expect(entries.get('/sub/deep.txt')).toEqual({ mtime: 123 })
    expect(readdirSync(root)).toEqual(['namespace.json'])
  })

  it('deletes and replaces all', async () => {
    await store.set('/a', { mode: 1 })
    await store.set('/b', { mode: 2 })
    await store.delete(['/a', '/missing'])
    expect([...(await store.load()).keys()]).toEqual(['/b'])
    await store.replaceAll(new Map([['/c', { mode: 3 }]]))
    expect([...(await store.load()).keys()]).toEqual(['/c'])
  })

  it('writes the rename destinations under one lock before deleting the sources', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { namespaceStore: store })
    const lock = vi.spyOn(DiskRecordClient.prototype, 'lock')
    const put = vi.spyOn(DiskRecordClient.prototype, 'put')
    try {
      await ws.namespace.symlink('/data/old/a', '/a', 1)
      await ws.namespace.symlink('/data/old/b', '/b', 1)
      lock.mockClear()
      put.mockClear()
      expect(await ws.namespace.renameUnder('/data/old', '/data/new')).toBe(2)
      expect(lock).toHaveBeenCalledTimes(2)
      expect(put.mock.calls.map(([, fields]) => new Set(Object.keys(fields.nodes ?? {})))).toEqual([
        new Set(['/data/old/a', '/data/old/b', '/data/new/a', '/data/new/b']),
        new Set(['/data/new/a', '/data/new/b']),
      ])
      expect(new Set((await store.load()).keys())).toEqual(new Set(['/data/new/a', '/data/new/b']))
    } finally {
      lock.mockRestore()
      put.mockRestore()
      await ws.close()
    }
  })

  it('clears everything', async () => {
    await store.set('/a', { mode: 1 })
    await store.clear()
    expect((await store.load()).size).toBe(0)
  })

  it('casSet checks the record generation', async () => {
    await store.set('/legacy', { mode: 1 })
    expect(await store.casSet('/legacy', { mode: 2, generation: 1 }, 0)).toBe(true)
    expect(await store.casSet('/legacy', { mode: 3, generation: 1 }, 0)).toBe(false)
    expect(await store.casSet('/legacy', { mode: 3, generation: 2 }, 1)).toBe(true)
    expect((await store.load()).get('/legacy')).toEqual({ mode: 3, generation: 2 })
    expect(readdirSync(root)).toEqual(['namespace.json'])
  })

  it('stores a __proto__ key like any other, across a restart', async () => {
    expect(await store.casSet('__proto__', { session_id: '__proto__', generation: 1 }, 0)).toBe(
      true,
    )
    await store.set('constructor', { session_id: 'constructor' })
    const reborn = new DiskNamespaceStore(root)
    const entries = await reborn.load()
    expect(entries.get('__proto__')).toEqual({ session_id: '__proto__', generation: 1 })
    expect(entries.get('constructor')).toEqual({ session_id: 'constructor' })
    expect(await reborn.casSet('__proto__', { session_id: '__proto__', generation: 2 }, 1)).toBe(
      true,
    )
    await reborn.delete(['__proto__'])
    expect([...(await reborn.load()).keys()]).toEqual(['constructor'])
    await reborn.close()
  })
})
