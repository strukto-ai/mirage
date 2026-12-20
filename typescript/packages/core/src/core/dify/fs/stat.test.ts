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

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { ContentType, FileType, MountMode, type FileStat } from '../../../types.ts'
import { DifyVFS } from '../../../vfs/dify/dify.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { CREATED, DifyDataset } from '../../../../tests/core/dify/dataset.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'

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

// The stat a mount at /knowledge answers, listing its way to `virtual`.
async function statAt(virtual: string): Promise<FileStat> {
  const ws = new Workspace(
    { '/knowledge/': new DifyVFS(dataset.config()) },
    { mode: MountMode.READ },
  )
  try {
    return (await ws.dispatch('stat', virtual)) as FileStat
  } finally {
    await ws.close()
  }
}

// Mirrors test_stat.py.
describe('dify stat', () => {
  it('answers from the listing', async () => {
    const item = await statAt('/knowledge/guides/quickstart')

    expect(item.name).toBe('quickstart')
    expect(item.content).toBe(ContentType.TEXT)
    expect(item.size).toBeNull()
    expect(item.extra.document_id).toBe('doc-1')
    expect(item.extra.source_size).toBe(333)
    expect(item.modified).toBe(CREATED)
    expect(item.birthtime).toBe(CREATED)
    expect(item.extra.slug).toBe('guides/quickstart')
  })

  it('answers a directory', async () => {
    const item = await statAt('/knowledge/guides')

    expect(item.name).toBe('guides')
    expect(item.type).toBe(FileType.DIRECTORY)
    expect(item.extra).toEqual({ children_count: 0 })
  })
})
