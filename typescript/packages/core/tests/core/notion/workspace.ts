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

import { NotionAccessor } from '../../../src/accessor/notion.ts'
import { HttpNotionTransport } from '../../../src/core/notion/client.ts'
import { NotionConfig } from '../../../src/core/notion/config.ts'
import { KitRun, type JsonValue } from '../../fixtures/kit_fake.ts'

export const TOKEN = 'ntn_unit'
const FIXTURE = 'unit'
export const PAGE = '/v1/pages/:id'
export const DATABASE = '/v1/databases/:id'
export const DATA_SOURCE = '/v1/data_sources/:id'
export const CHILDREN = '/v1/blocks/:id/children'
export const QUERY = '/v1/data_sources/:id/query'
export const SEARCH = '/v1/search'
// The unit world's ids (integ/fixtures/notion/unit.json).
export const TOP = 'aaaa1111-2222-3333-4444-555566667777'
export const LONG = 'bbbb2222-3333-4444-5555-666677778888'
export const LONG_TITLE = '会議'.repeat(100)
export const DEMO = 'dddd0001-0000-4000-8000-000000000001'
export const DB = 'db000000-0000-4000-8000-000000000123'
export const SOURCE = 'd5000000-0000-4000-8000-000000000123'
export const OTHER_DB = 'db000000-0000-4000-8000-000000000999'
export const ROW = 'a0000000-0000-4000-8000-000000000456'
export const OTHER_ROW = 'a0000000-0000-4000-8000-000000000999'
export const CHILD = 'c0000000-0000-4000-8000-000000000789'
export const DB_DIR = `/databases/Tasks__${DB}`
export const SOURCE_DIR = `${DB_DIR}/Tasks__${SOURCE}`
export const ROW_DIR = `${SOURCE_DIR}/Row-A__${ROW}`

type Row = Record<string, JsonValue>

interface Listed {
  requests: { method: string; path: string; route: string }[]
}

/**
 * One Notion workspace on the integ Notion fake, in the world a fixture seeds,
 * and the reads a test checks it by.
 *
 * The unit world (integ/fixtures/notion/unit.json): top pages Top1 (with a
 * paragraph and a child page whose title runs 200 characters), Demo page and
 * Roadmap; database Tasks (its one data source holding row Row-A, Priority 2,
 * with child page Child) and database Other (holding another Row-A). The
 * events world (events.json): page Plans with child page Q4 and, inside a
 * toggle, Aside; database Tasks with row Fix bug.
 */
export class NotionWorkspace {
  readonly run: KitRun

  constructor(origin: string) {
    this.run = new KitRun(origin, { Authorization: `Bearer ${TOKEN}` })
  }

  /** Seed the run afresh with a fixture's world, under the token, and record. */
  async reset(fixture = FIXTURE): Promise<void> {
    await this.run.call('POST', '/reset', { json: { fixture, tenants: [TOKEN] } })
    await this.run.recordRequests()
  }

  /** A mount config on the workspace. */
  config(): NotionConfig {
    return NotionConfig.parse({ apiKey: TOKEN, baseUrl: `${this.run.url}/v1` }) as NotionConfig
  }

  /** The REST transport onto the workspace. */
  transport(): HttpNotionTransport {
    return new HttpNotionTransport(this.config())
  }

  /** A Mirage accessor on the workspace. */
  accessor(): NotionAccessor<HttpNotionTransport> {
    return new NotionAccessor(this.transport(), this.config())
  }

  /** An object as Notion answers it: `pages`, `databases` or `data_sources`. */
  async get(kind: string, objectId: string): Promise<Row> {
    return this.run.call<Row>('GET', `/v1/${kind}/${objectId}`)
  }

  /** Move a page to the trash. The run reloads, which restarts the recording. */
  async trash(pageId: string): Promise<void> {
    await this.run.execute('UPDATE NotionPage SET inTrash = 1 WHERE id = ?', pageId)
    await this.run.recordRequests()
  }

  /** The path of each request to `route` since recording started. */
  async paths(route: string, method = 'GET'): Promise<string[]> {
    const listed = await this.run.call<Listed>('GET', '/_kit/requests')
    return listed.requests
      .filter((r) => r.method === method && r.route === route)
      .map((r) => r.path)
  }

  /** How many requests went to `route` since recording started. */
  async count(route: string, method = 'GET'): Promise<number> {
    return (await this.paths(route, method)).length
  }

  /** Drop the run. */
  async close(): Promise<void> {
    await this.run.close()
  }
}
