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

import type { SQLInputValue } from 'node:sqlite'

import { DifyAccessor } from '../../../src/accessor/dify.ts'
import { DifyConfig } from '../../../src/vfs/dify/config.ts'
import { KitRun, type JsonValue } from '../../fixtures/kit_fake.ts'

export const KEY = 'unit-key'
export const DATASET = 'dataset-1'
const FIXTURE = 'unit'
export const DOCUMENTS = '/datasets/:datasetId/documents'
export const SEGMENTS = '/datasets/:datasetId/documents/:docId/segments'
export const RETRIEVE = '/datasets/:datasetId/retrieve'
// The listing time every unit document carries, as Mirage spells it.
export const CREATED = '2024-05-21T09:00:00Z'
const COLUMNS =
  'tenant, id, name, slug, metadataName, size, createdAt, enabled, archived, ' +
  'indexingStatus, seq'

export type DifyOptions = Partial<Parameters<typeof DifyConfig.parse>[0]>

/** One live document's row, for `DifyDataset.documents`. */
export interface DocumentRow {
  id: string
  name: string
  /** Its slug metadata; none when left out. */
  slug?: string
  /** The metadata field the slug is stored under, `slug` when left out. */
  metadataName?: string
  /** Its uploaded source size; 123 when left out, none when null. */
  size?: number | null
}

/**
 * One Dify knowledge base on the integ Dify fake, in the world the unit
 * fixture seeds, and the reads a test checks it by.
 *
 * The world (integ/fixtures/dify/unit.json): Quickstart (doc-1, slug
 * guides/quickstart, 333 bytes, segments first and second), Auth (doc-7,
 * guides/auth), README.md (doc-6, no slug, no upload size), and four documents
 * Dify lists but Mirage hides: an archived API (doc-2), Draft still indexing
 * (doc-3), Disabled (doc-4) and Archived (doc-5). A query containing `login`
 * retrieves Quickstart's first segment at 0.92 and Auth's at 0.81; one
 * containing `anything` retrieves README.md at 0.77; any other retrieves
 * nothing.
 */
export class DifyDataset {
  readonly run: KitRun

  constructor(origin: string) {
    this.run = new KitRun(origin, { Authorization: `Bearer ${KEY}` })
  }

  /** Seed the run afresh with a fixture's world and record its requests. */
  async reset(fixture = FIXTURE): Promise<void> {
    await this.run.call('POST', '/reset', { json: { fixture } })
    await this.run.recordRequests()
  }

  /** A mount config on the dataset. */
  config(options: DifyOptions = {}): ReturnType<typeof DifyConfig.parse> {
    return DifyConfig.parse({ apiKey: KEY, baseUrl: this.run.url, datasetId: DATASET, ...options })
  }

  /** A Mirage accessor on the dataset. */
  accessor(options: DifyOptions = {}): DifyAccessor {
    return new DifyAccessor(this.config(options))
  }

  /**
   * Make the dataset hold only `rows`, in that order. The run reloads, which
   * restarts the recording.
   */
  async documents(...rows: DocumentRow[]): Promise<void> {
    await this.run.execute('DELETE FROM DifyDocument')
    if (rows.length > 0) {
      const values = rows
        .map(() => "('default', ?, ?, ?, ?, ?, 1716282000, 1, 0, 'completed', ?)")
        .join(', ')
      const params: SQLInputValue[] = rows.flatMap((row, seq) => [
        row.id,
        row.name,
        row.slug ?? null,
        row.metadataName ?? 'slug',
        row.size === undefined ? 123 : row.size,
        seq,
      ])
      await this.run.execute(`INSERT INTO DifyDocument (${COLUMNS}) VALUES ${values}`, ...params)
    }
    await this.run.recordRequests()
  }

  /**
   * Make a document's segments `contents`, in that order. The run reloads,
   * which restarts the recording.
   */
  async segments(documentId: string, contents: string[]): Promise<void> {
    await this.run.execute('DELETE FROM DifySegment WHERE documentId = ?', documentId)
    if (contents.length > 0) {
      const values = contents.map(() => "('default', ?, ?, ?)").join(', ')
      const params: SQLInputValue[] = contents.flatMap((content, seq) => [documentId, content, seq])
      await this.run.execute(
        `INSERT INTO DifySegment (tenant, documentId, content, seq) VALUES ${values}`,
        ...params,
      )
    }
    await this.run.recordRequests()
  }

  /** The body of each retrieval asked since recording started. */
  async retrievals(): Promise<JsonValue[]> {
    return this.run.bodies('POST', RETRIEVE)
  }

  /** How many requests went to `route` since recording started. */
  async count(route: string, method = 'GET'): Promise<number> {
    return (await this.run.params(method, route)).length
  }

  /** Drop the run. */
  async close(): Promise<void> {
    await this.run.close()
  }
}
