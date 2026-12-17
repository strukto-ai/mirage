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

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MemoryRecords,
  MemorySealer,
  memoryResourceStore,
} from '@struktoai/mirage-core/resources/memory'
import { RecordResourceStore } from '@struktoai/mirage-core/resources/store'
import { describe, expect, it, vi } from 'vitest'
import { filesResourceStore } from './files.ts'
import { openConnections, openEntries, withEntries } from './strukto.ts'

describe('withEntries', () => {
  it('keeps a plain field its type and reads a sealed one from the source', async () => {
    const store = memoryResourceStore()
    await store.createEntry('vfs', {
      name: 'db',
      type: 'postgres',
      fields: { schemas: ['public', 'analytics'] },
      sealed: { password: 'pw' },
    })
    const password = { from: 'strukto', ref: 'db', key: 'password' }
    const written = {
      mounts: {
        '/db': {
          vfs: 'postgres',
          config: { schemas: { from: 'strukto', ref: 'db', key: 'schemas' }, password },
        },
      },
    }
    const cfg = await withEntries(store, written, ['db'])
    const mount = (cfg.mounts as Record<string, { config: Record<string, unknown> }>)['/db']
    expect(mount?.config.schemas).toEqual(['public', 'analytics'])
    expect(mount?.config.password).toEqual(password)
    expect(cfg.secrets?.strukto).toEqual({
      source: 'strukto',
      config: { entries: { db: { schemas: '["public","analytics"]', password: 'pw' } } },
    })
  })
})

it('live tools only resolve exact saved names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mirage-saved-tools-'))
  try {
    const store = filesResourceStore(root)
    const url = 'https://example.org/mcp'
    await store.createEntry('tool', { name: 'wiki', type: 'mcp', fields: { url }, sealed: {} })
    const ref = { from: 'strukto', key: 'url', ref: 'wiki' }
    const written = { tools: { docs: { source: { mcp: ref } } } }
    const { inlined } = await openEntries(store, written, ['wiki'])
    expect(inlined).toEqual({ tools: { docs: { source: { mcp: url } } } })
    ref.ref = './wiki'
    await expect(openEntries(store, written, [ref.ref])).rejects.toThrow('is not saved')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('opens only the requested saved tool credentials', async () => {
  const sealer = new MemorySealer()
  const store = new RecordResourceStore('t', new MemoryRecords(), sealer)
  await store.createEntry('tool', {
    name: 'release',
    type: 'gh',
    fields: {},
    sealed: { token: 'tool-secret' },
  })
  await store.createEntry('connection', {
    name: 'work',
    type: 'github',
    fields: {},
    sealed: { token: 'account-secret' },
  })
  await store.createEntry('vfs', {
    name: 'repo',
    type: 'github',
    fields: {},
    sealed: { token: 'repo-secret' },
  })
  const read = vi.spyOn(sealer, 'read')
  const { sources } = await openEntries(store, {}, ['release'])
  expect(sources.strukto?.config.entries).toEqual({ release: { token: 'tool-secret' } })
  await expect(openEntries(store, {}, ['work'])).rejects.toThrow('is not saved')
  await expect(openConnections(store, ['release'], new Map())).rejects.toThrow('unknown connection')
  expect(read).toHaveBeenCalledExactlyOnceWith('tool', 'release')
})

it('only lets the requested record block a field lookup', async () => {
  const records = new MemoryRecords()
  const store = new RecordResourceStore('t', records, new MemorySealer())
  await records.write('vfs', 'bad', { type: 'github' })
  await store.createEntry('tool', { name: 'valid', type: 'gh', fields: {} })
  await openEntries(store, {}, ['valid'])
  await expect(openEntries(store, {}, ['bad'])).rejects.toThrow('has no fields')
})
