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

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { FileType, MountMode, type FileStat } from '../../types.ts'
import { DifyVFS } from '../../vfs/dify/dify.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import { DOCUMENTS, DifyDataset } from '../../../tests/core/dify/dataset.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import type { DirRows } from '../slug_tree/types.ts'
import { buildDirEntries, epochText, extractDocumentSize, extractSlug } from './tree.ts'

function doc(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    enabled: true,
    indexing_status: 'completed',
    archived: false,
    tokens: 8,
    data_source_type: 'upload_file',
    ...overrides,
  }
}

const QUICKSTART = doc({
  id: 'doc-quickstart',
  name: 'Quickstart',
  doc_metadata: [{ name: 'slug', value: 'guides/quickstart' }],
  data_source_detail_dict: { upload_file: { size: 180 } },
  created_at: 1716282000,
})

const CHANGELOG = doc({ id: 'doc-changelog', name: 'CHANGELOG.md', doc_metadata: [] })

function entryFor(entries: DirRows, dir: string, name: string): FileStat | undefined {
  return entries.get(dir)?.find((row) => row.name === name)
}

describe('extractSlug', () => {
  it('reads the slug metadata field when present', () => {
    expect(extractSlug(QUICKSTART, 'slug')).toEqual(['guides/quickstart', true])
  })

  it('falls back to the document name without a slug', () => {
    expect(extractSlug(CHANGELOG, 'slug')).toEqual(['CHANGELOG.md', false])
  })

  it('reads a dict-shaped metadata field', () => {
    const d = doc({ id: 'd', name: 'N', doc_metadata: { slug: 'a/b' } })
    expect(extractSlug(d, 'slug')).toEqual(['a/b', true])
  })
})

describe('extractDocumentSize', () => {
  it('reads the uploaded source file size', () => {
    expect(extractDocumentSize(QUICKSTART)).toBe(180)
  })

  it('returns null when no upload size is present', () => {
    expect(extractDocumentSize(CHANGELOG)).toBeNull()
  })
})

describe('epochText', () => {
  it('spells epoch seconds like every other backend', () => {
    expect(epochText(1716282000)).toBe('2024-05-21T09:00:00Z')
  })

  it('passes strings through and drops everything else', () => {
    expect(epochText('2026-01-01T00:00:00Z')).toBe('2026-01-01T00:00:00Z')
    expect(epochText(null)).toBeNull()
    expect(epochText({})).toBeNull()
  })
})

describe('buildDirEntries', () => {
  it('maps slugs to a directory tree with file entries', () => {
    const entries = buildDirEntries([QUICKSTART, CHANGELOG], 'slug')
    expect([...entries.keys()].sort()).toEqual(['/', '/guides'])

    const guides = entryFor(entries, '/', 'guides')
    expect(guides?.type).toBe(FileType.DIRECTORY)

    const changelog = entryFor(entries, '/', 'CHANGELOG.md')
    expect(changelog?.type).toBe(FileType.FILE)
    expect(changelog?.extra.has_slug).toBe(false)

    const quickstart = entryFor(entries, '/guides', 'quickstart')
    expect(quickstart?.type).toBe(FileType.FILE)
    expect(quickstart?.extra.document_id).toBe('doc-quickstart')
    expect(quickstart?.extra.slug).toBe('guides/quickstart')
    expect(quickstart?.extra.has_slug).toBe(true)
    expect(quickstart?.size).toBeNull()
    expect(quickstart?.extra.source_size).toBe(180)
  })

  it('drops the deeper document whose ancestor is itself a file', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const leaf = doc({ id: 'leaf', name: 'L', doc_metadata: [{ name: 'slug', value: 'guides' }] })
    const entries = buildDirEntries([QUICKSTART, leaf], 'slug')
    // 'guides' is a file, so 'guides/quickstart' is dropped and no '/guides'
    // directory is created (mirrors python skip_path_collisions).
    expect(entryFor(entries, '/', 'guides')?.type).toBe(FileType.FILE)
    expect(entries.has('/guides')).toBe(false)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

// Mirrors test_tree.py's listings, on the Dify fake.
describe('the tree a dataset lists', () => {
  let origin = ''
  let dataset: DifyDataset

  beforeAll(async () => {
    origin = await serve('dify')
  })

  beforeEach(async () => {
    dataset = new DifyDataset(origin)
    await dataset.reset()
  })

  afterEach(async () => {
    await dataset.close()
  })

  async function ls(...lines: string[]): Promise<string[]> {
    const ws = new Workspace(
      { '/knowledge/': new DifyVFS(dataset.config()) },
      { mode: MountMode.READ },
    )
    try {
      const out: string[] = []
      for (const line of lines) out.push((await ws.shell(line)).stdoutText)
      return out
    } finally {
      await ws.close()
    }
  }

  it('keeps only the live documents, from one listing', async () => {
    // The listing names the archived, disabled and still indexing documents
    // too; the tree keeps only the live ones.
    expect(await ls('ls /knowledge', 'ls /knowledge/guides')).toEqual([
      'README.md\nguides\n',
      'auth\nquickstart\n',
    ])
    expect(await dataset.count(DOCUMENTS)).toBe(1)
  })

  it('pages through a large dataset', async () => {
    // Dify answers at most 100 documents a page and says when more follow.
    await dataset.documents(
      ...Array.from({ length: 150 }, (_, n) => ({
        id: `doc-${String(n)}`,
        name: `note-${String(n).padStart(3, '0')}`,
      })),
    )
    const [listed = ''] = await ls('ls /knowledge')
    expect(listed.split('\n').filter(Boolean)).toHaveLength(150)
    expect((await dataset.run.params('GET', DOCUMENTS)).map((p) => p.page)).toEqual(['1', '2'])
  })

  it('lists nothing in an empty dataset', async () => {
    await dataset.documents()
    expect(await ls('ls /knowledge')).toEqual([''])
    expect(await dataset.count(DOCUMENTS)).toBe(1)
  })

  it('skips a duplicate slug', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await dataset.documents(
      { id: 'doc-1', name: 'one', slug: 'same' },
      { id: 'doc-2', name: 'two', slug: 'same' },
    )
    expect(await ls('ls /knowledge')).toEqual(['same\n'])
    const ws = new Workspace(
      { '/knowledge/': new DifyVFS(dataset.config()) },
      { mode: MountMode.READ },
    )
    try {
      const kept = (await ws.dispatch('stat', '/knowledge/same')) as FileStat
      expect(kept.extra.document_id).toBe('doc-1')
    } finally {
      await ws.close()
    }
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('skips a document under another document', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await dataset.documents(
      { id: 'doc-1', name: 'foo', slug: 'foo' },
      { id: 'doc-2', name: 'bar', slug: 'foo/bar' },
    )
    expect(await ls('ls /knowledge')).toEqual(['foo\n'])
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
