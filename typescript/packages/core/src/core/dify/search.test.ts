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

import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

import { PathSpec } from '../../types.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { DifyDataset } from '../../../tests/core/dify/dataset.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { searchSegments } from './search.ts'

interface Retrieval {
  retrieval_model: Record<string, unknown>
}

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

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '/knowledge') })
}

// The one retrieval the search asked.
async function asked(): Promise<Record<string, unknown>> {
  const [body] = (await dataset.retrievals()) as unknown as Retrieval[]
  if (body === undefined) throw new Error('the search asked no retrieval')
  return body.retrieval_model
}

// Mirrors test_search.py's searches, on the Dify fake.
it('scopes a folder to every document under it', async () => {
  const result = await searchSegments(
    dataset.accessor(),
    'login docs',
    [spec('/knowledge/guides')],
    {
      method: 'hybrid',
      topK: 2,
      threshold: 0.4,
    },
  )

  expect(result).toEqual([
    ['/knowledge/guides/quickstart', '/knowledge/guides/quickstart:0.92\nfirst'],
    ['/knowledge/guides/auth', '/knowledge/guides/auth:0.81\nauth segment'],
  ])
  const retrieval = await asked()
  expect(retrieval.search_method).toBe('hybrid_search')
  expect(retrieval.top_k).toBe(2)
  expect(retrieval.score_threshold_enabled).toBe(true)
  expect(retrieval.score_threshold).toBe(0.4)
  expect(retrieval.metadata_filtering_conditions).toEqual({
    logical_operator: 'or',
    conditions: [
      { name: 'slug', comparison_operator: 'in', value: ['guides/auth', 'guides/quickstart'] },
    ],
  })
})

it('unions slug and name based paths', async () => {
  const result = await searchSegments(dataset.accessor(), 'setup', [
    spec('/knowledge/guides/quickstart'),
    spec('/knowledge/README.md'),
  ])

  expect(result).toEqual([])
  expect((await asked()).metadata_filtering_conditions).toEqual({
    logical_operator: 'or',
    conditions: [
      { name: 'slug', comparison_operator: 'in', value: ['guides/quickstart'] },
      { name: 'document_name', comparison_operator: 'in', value: ['README.md'] },
    ],
  })
})

it('filters on the configured slug metadata name', async () => {
  await dataset.documents({ id: 'doc-1', name: 'API', slug: 'guides/api', metadataName: 'path' })

  await searchSegments(dataset.accessor({ slugMetadataName: 'path' }), 'setup', [
    spec('/knowledge/guides/api'),
  ])

  expect((await asked()).metadata_filtering_conditions).toEqual({
    logical_operator: 'or',
    conditions: [{ name: 'path', comparison_operator: 'in', value: ['guides/api'] }],
  })
})

it('searches the whole dataset for no paths', async () => {
  const result = await searchSegments(dataset.accessor(), 'anything', [], {
    mountPrefix: '/knowledge/',
  })

  expect(result).toEqual([['/knowledge/README.md', '/knowledge/README.md:0.77\nreadme']])
  expect(await asked()).not.toHaveProperty('metadata_filtering_conditions')
})

it('caps top-k at the Dify limit', async () => {
  await searchSegments(dataset.accessor(), 'anything', [], { topK: 150 })

  expect((await asked()).top_k).toBe(100)
})
