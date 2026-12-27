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
import { registerSecrets } from '@struktoai/mirage-core/secrets/registry'
import * as z from '@struktoai/mirage-core/zod'
import '@struktoai/mirage-node/secrets/constants'
import { describe, expect, it, vi } from 'vitest'
import { filesResourceStore } from './files.ts'
import { openConnections, openEntries, withEntries } from './strukto.ts'

describe('withEntries', () => {
  it('keeps a plain field its type and reads a sealed one from the source', async () => {
    const store = memoryResourceStore()
    await store.createEntry('vfs', {
      name: 'bases',
      type: 'airtable',
      fields: { base_ids: ['appOne', 'appTwo'] },
      sealed: { token: 'pat' },
    })
    const baseIds = { from: 'strukto', ref: 'bases', key: 'base_ids' }
    const token = { from: 'strukto', ref: 'bases', key: 'token' }
    const written = {
      mounts: {
        '/bases': {
          vfs: 'airtable',
          config: { base_ids: baseIds, token },
        },
      },
    }
    const cfg = await withEntries(store, written, ['bases'])
    const mount = (cfg.mounts as Record<string, { config: Record<string, unknown> }>)['/bases']
    expect(mount?.config.base_ids).toEqual(['appOne', 'appTwo'])
    expect(mount?.config.token).toEqual(token)
    expect(cfg.secrets?.strukto).toEqual({
      source: 'strukto',
      config: { entries: { bases: { base_ids: '["appOne","appTwo"]', token: 'pat' } } },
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
    type: 'hf_datasets',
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

it.each([
  ['aws-sm', 'mirage/github'],
  ['1password', 'op://Engineering/GitHub/token'],
])('resolves a saved %s credential only after admission', async (source, ref) => {
  const fetch = vi.fn().mockResolvedValue({ fields: { token: 'first' } })
  registerSecrets(source, z.strictObject({}), fetch)
  const store = memoryResourceStore()
  const sealed = { token: { from: source, ref, key: 'token' } }
  await store.createEntry('connection', { name: 'work', type: 'github', fields: {}, sealed })
  const changed = new Map([['work', { type: 'slack' }]])
  await expect(openConnections(store, ['work'], changed)).rejects.toThrow('destination changed')
  expect(fetch).not.toHaveBeenCalled()
  const opened = await openConnections(store, ['work'], new Map())
  expect(opened.work?.fields).toEqual({ token: 'first' })
  expect(fetch).toHaveBeenCalledExactlyOnceWith({}, ref)
  fetch.mockResolvedValue({ fields: { token: 'rotated' } })
  const reopened = await openConnections(store, ['work'], new Map())
  expect(reopened.work?.fields).toEqual({ token: 'rotated' })
  expect((await store.revealEntry('connection', 'work')).sealed).toEqual(sealed)
})

it('refuses missing or invalid saved credentials without exposing them', async () => {
  const store = memoryResourceStore()
  const key = 'MIRAGE_TEST_SAVED_TOKEN'
  await store.createEntry('connection', {
    name: 'work',
    type: 'github',
    fields: {},
    sealed: { token: { from: 'env', key } },
  })
  try {
    for (const token of [undefined, 'private-value\n']) {
      vi.stubEnv(key, token)
      await expect(openConnections(store, ['work'], new Map())).rejects.toMatchObject({
        code: 'invalid',
        message: 'cannot resolve saved connection credentials',
      })
    }
  } finally {
    vi.unstubAllEnvs()
  }
})

it('only lets the requested record block a field lookup', async () => {
  const records = new MemoryRecords()
  const store = new RecordResourceStore('t', records, new MemorySealer())
  await records.write('vfs', 'bad', { type: 'hf_datasets' })
  await store.createEntry('tool', { name: 'valid', type: 'gh', fields: {} })
  await openEntries(store, {}, ['valid'])
  await expect(openEntries(store, {}, ['bad'])).rejects.toThrow('has no fields')
})
