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
import { MemoryRecords, MemorySealer } from './memory.ts'
import { RecordResourceStore } from './store.ts'
import type { EntryInput, Fields } from './types.ts'

const DATASET: EntryInput = {
  name: 'hf_datasets',
  type: 'hf_datasets',
  fields: { repo_id: 'x' },
  sealed: { token: 't1' },
}

it('reads public policy endpoints without opening the sealer', async () => {
  const records = new MemoryRecords()
  const sealer = new MemorySealer()
  const store = new RecordResourceStore('t', records, sealer)
  const fields = { spec: 'https://service.example/spec', base_url: 'https://service.example' }
  await store.createEntry('connection', {
    name: 'orders',
    type: 'openapi',
    fields,
    sealed: { token: 'hidden' },
  })
  const read = vi.spyOn(sealer, 'read')
  expect(await store.connectionTarget('orders')).toEqual({ type: 'openapi', ...fields })
  await records.write('connection', 'bad', { type: 'mcp', fields: { url: 'http://unsafe' } })
  await expect(store.connectionTarget('bad')).rejects.toThrow('HTTPS')
  expect(read).not.toHaveBeenCalled()
})

class FailingRecords extends MemoryRecords {
  fail = false

  override write(folder: string, name: string, record: Fields): Promise<void> {
    if (this.fail) return Promise.reject(new Error('disk full'))
    return super.write(folder, name, record)
  }
}

function store(records = new MemoryRecords()): RecordResourceStore {
  return new RecordResourceStore('t', records, new MemorySealer())
}

describe('RecordResourceStore', () => {
  it('keeps, drops and replaces sealed fields on a put', async () => {
    const s = store()
    await s.createEntry('vfs', DATASET)
    expect(
      (await s.updateEntry('vfs', { name: 'hf_datasets', type: 'hf_datasets', fields: {} })).sealed,
    ).toEqual(['token'])
    const pointer = { token: { from: 'aws', ref: 'r', key: 'k' } }
    expect(
      (await s.updateEntry('vfs', { name: 'hf_datasets', type: 'hf_datasets', fields: pointer }))
        .sealed,
    ).toEqual([])
    await s.updateEntry('vfs', {
      name: 'hf_datasets',
      type: 'hf_datasets',
      fields: {},
      sealed: { token: 't2', k: 'v' },
    })
    const dropped = await s.updateEntry('vfs', {
      name: 'hf_datasets',
      type: 'hf_datasets',
      fields: {},
      sealed: { k: null },
    })
    expect(dropped.sealed).toEqual(['token'])
    expect((await s.revealEntry('vfs', 'hf_datasets')).sealed).toEqual({ token: 't2' })
  })

  it('guards connection credentials even without HTTP', async () => {
    const records = new MemoryRecords()
    const sealer = new MemorySealer()
    const s = new RecordResourceStore('t', records, sealer)
    const fields = { url: 'https://mcp.example.com' }
    const sealed = { token: 'secret-x' }
    const work = { name: 'work', type: 'mcp', fields, sealed }
    await expect(
      s.createEntry('connection', {
        name: 'work',
        type: 'mcp',
        fields: { ...fields, ...sealed },
      }),
    ).rejects.toThrow('sealed connection fields')
    await s.createEntry('connection', work)
    await expect(
      s.createEntry('store', { name: 'work', type: 'vault', fields: {} }),
    ).rejects.toThrow('already exists')
    for (const edit of [
      { name: 'work', type: 'github', fields: {} },
      { name: 'work', type: 'mcp', fields: { url: 'https://elsewhere.example.com' } },
      { ...work, sealed: { token: null } },
    ]) {
      await expect(s.updateEntry('connection', edit)).rejects.toMatchObject({ code: 'invalid' })
    }
    expect(await sealer.read('connection', 'work')).toEqual(sealed)
    await s.deleteEntry('connection', 'work')
    expect(await sealer.read('connection', 'work')).toEqual({})
    await records.write('connection', 'work', { type: 'github', fields: sealed })
    await expect(s.listEntries('connection')).rejects.toThrow('sealed connection fields')
  })

  it('allows repair after a failed delete without revealing a broken app', async () => {
    const records = new MemoryRecords()
    const s = store(records)
    const fields = { 'app.app_id': 7, 'app.installation_id': 42 }
    const work = { name: 'work', type: 'github', fields }
    await s.createEntry('connection', { ...work, sealed: { 'app.private_key': 'old' } })
    vi.spyOn(records, 'remove').mockRejectedValueOnce(new Error('disk error'))
    await expect(s.deleteEntry('connection', 'work')).rejects.toThrow('disk error')
    const current = await s.getEntry('connection', 'work')
    expect(current.fields).toEqual(fields)
    expect(current.sealed).toEqual([])
    await expect(s.revealEntry('connection', 'work')).rejects.toThrow('GitHub App credentials')
    await expect(s.updateEntry('connection', work)).rejects.toThrow('GitHub App credentials')
    const sealed = { 'app.private_key': 'new' }
    const repair = { ...work, sealed, expectedRevision: current.revision ?? '' }
    await s.updateEntry('connection', repair)
    await expect(s.updateEntry('connection', repair)).rejects.toThrow('changed during update')
    expect((await s.revealEntry('connection', 'work')).sealed).toEqual(sealed)
  })

  it('brings a deleted entry back without its secret', async () => {
    const s = store()
    await s.createEntry('vfs', DATASET)
    await s.deleteEntry('vfs', 'hf_datasets')
    await expect(s.revealEntry('vfs', 'hf_datasets')).rejects.toMatchObject({ code: 'not_found' })
    expect(
      (await s.createEntry('vfs', { name: 'hf_datasets', type: 'hf_datasets', fields: {} })).sealed,
    ).toEqual([])
  })

  it('keeps the old secret when the record write fails', async () => {
    const records = new FailingRecords()
    const s = store(records)
    await s.createEntry('vfs', DATASET)
    records.fail = true
    await expect(
      s.updateEntry('vfs', {
        name: 'hf_datasets',
        type: 'hf_datasets',
        fields: { token: { from: 'aws' } },
      }),
    ).rejects.toThrow('disk full')
    expect((await s.revealEntry('vfs', 'hf_datasets')).sealed).toEqual({ token: 't1' })
  })

  it('keeps a sealed field of any name', async () => {
    const s = store()
    const sealed = JSON.parse('{"__proto__": "p"}') as Record<string, string>
    const entry = await s.createEntry('vfs', { name: 'odd', type: 't', fields: {}, sealed })
    expect(entry.sealed).toEqual(['__proto__'])
    expect(Object.hasOwn((await s.revealEntry('vfs', 'odd')).sealed, '__proto__')).toBe(true)
  })

  it('holds an entry name once across kinds', async () => {
    const s = store()
    await s.createEntry('vfs', DATASET)
    await expect(
      s.createEntry('tool', { name: 'hf_datasets', type: 'gh', fields: {} }),
    ).rejects.toMatchObject({
      code: 'conflict',
    })
  })

  it.each(['../x', 'Upper', '', 'a'.repeat(64)])(
    'refuses the name %j on every call',
    async (name) => {
      const s = store()
      for (const call of [
        () => s.getEntry('vfs', name),
        () => s.deleteEntry('vfs', name),
        () => s.deletePolicy(name),
        () => s.deleteTemplate(name),
      ]) {
        await expect(call()).rejects.toMatchObject({ code: 'invalid' })
      }
    },
  )

  it('refuses a create of a taken name and an update of a missing one', async () => {
    const s = store()
    await s.createEntry('vfs', DATASET)
    await s.createPolicy({ name: 'guard.py', source: 'pass' })
    await expect(s.createEntry('vfs', DATASET)).rejects.toMatchObject({ code: 'conflict' })
    await expect(s.createPolicy({ name: 'guard.py', source: 'x' })).rejects.toMatchObject({
      code: 'conflict',
    })
    await expect(
      s.updateEntry('vfs', { name: 'nope', type: 'hf_datasets', fields: {} }),
    ).rejects.toMatchObject({ code: 'not_found' })
    await expect(s.updatePolicy({ name: 'nope.py', source: 'x' })).rejects.toMatchObject({
      code: 'not_found',
    })
    expect((await s.getPolicy('guard.py')).source).toBe('pass')
  })

  it('deletes an entry a template names and keeps the template', async () => {
    const s = store()
    await s.createEntry('vfs', DATASET)
    const token = { from: 'strukto', ref: 'hf_datasets', key: 'token' }
    const config = { mounts: { '/data': { vfs: 'hf_datasets', config: { token } } } }
    await s.createTemplate({ name: 'agent', config })
    await s.deleteEntry('vfs', 'hf_datasets')
    expect(await s.listEntries('vfs')).toEqual([])
    expect((await s.getTemplate('agent')).config).toEqual(config)
  })

  it('saves one of two creates of one template', async () => {
    const s = store()
    const results = await Promise.allSettled([
      s.createTemplate({ name: 't', config: { a: 1 } }),
      s.createTemplate({ name: 't', config: { a: 2 } }),
    ])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    expect((await s.getTemplate('t')).config).toEqual({ a: 1 })
  })
})
