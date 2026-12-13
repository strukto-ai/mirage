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

import { FileChangeKind, PathSpec, type JsonValue } from '../../types.ts'
import {
  DATA_SOURCE,
  DATABASE,
  NotionWorkspace,
  PAGE,
} from '../../../tests/core/notion/workspace.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { NotionEventHook } from './events.ts'

const { CREATE: C, UPDATE: U, DELETE: D, UNKNOWN: X } = FileChangeKind
// The events world's ids (integ/fixtures/notion/events/).
const P1 = 'e1000000-0000-4000-8000-000000000001'
const P2 = 'e2000000-0000-4000-8000-000000000002'
const P3 = 'e3000000-0000-4000-8000-000000000003'
const R1 = 'e5000000-0000-4000-8000-000000000005'
const DB1 = 'db100000-0000-4000-8000-000000000001'
const DS1 = 'd5000000-0000-4000-8000-000000000001'
const GONE = 'e9000000-0000-4000-8000-000000000009'
const PLANS = `/n/pages/Plans__${P1}`
const Q4 = `${PLANS}/Q4__${P2}`
const DB_DIR = `/n/databases/Tasks__${DB1}`
const TASKS = `${DB_DIR}/Tasks__${DS1}`
const ROW = `${TASKS}/Fix_bug__${R1}`
const ROOT = new PathSpec({ virtual: '/n', directory: '/n', vfsPath: '' })

let origin = ''
// The events world: page Plans with child page Q4 and, inside a toggle,
// Aside; database Tasks with row Fix bug.
let notion: NotionWorkspace

beforeAll(async () => {
  origin = await serve('notion')
})

beforeEach(async () => {
  notion = new NotionWorkspace(origin)
  await notion.reset('events')
})

afterEach(async () => {
  await notion.close()
})

function hookOf(): NotionEventHook {
  return new NotionEventHook(notion.accessor())
}

// The id of each page, database and data source the hook looked up.
async function lookups(): Promise<string[]> {
  const routes = [PAGE, DATABASE, DATA_SOURCE]
  const listed = await notion.run.call<{
    requests: { method: string; path: string; route: string }[]
  }>('GET', '/_world/requests')
  return listed.requests
    .filter((r) => r.method === 'GET' && routes.includes(r.route))
    .map((r) => r.path.split('/').at(-1) ?? '')
}

async function retitle(pageId: string, title: string): Promise<void> {
  await notion.run.call('PATCH', `/v1/pages/${pageId}`, {
    json: { properties: { title: { title: [{ text: { content: title } }] } } },
  })
}

function event(
  eventType: string,
  entityId: string,
  data: Record<string, JsonValue> = {},
): Record<string, JsonValue> {
  return {
    type: eventType,
    entity: { id: entityId, type: eventType.split('.')[0] ?? '' },
    data,
  }
}

async function map(
  hook: NotionEventHook,
  body: Record<string, JsonValue>,
): Promise<[FileChangeKind, string][]> {
  const events = await hook.toEvents(ROOT, body.type as string, body)
  return events.map((e) => [e.kind, e.path.virtual])
}

describe('NotionEventHook', () => {
  it('updates page.json through the parents of a page edit', async () => {
    const hook = hookOf()
    expect(await map(hook, event('page.content_updated', P2))).toEqual([[U, `${Q4}/page.json`]])
    await map(hook, event('page.content_updated', P2))
    expect(await lookups()).toEqual([P2, P1])
  })

  it("also updates a row's data source rows", async () => {
    const hook = hookOf()
    expect(
      await map(hook, event('page.properties_updated', R1, { updated_properties: ['a'] })),
    ).toEqual([
      [U, `${ROW}/page.json`],
      [U, `${TASKS}/rows.jsonl`],
    ])
    expect(await map(hook, event('page.created', R1))).toEqual([
      [C, `${ROW}/page.json`],
      [U, `${TASKS}/rows.jsonl`],
    ])
  })

  it('moves the directory on a retitle', async () => {
    const hook = hookOf()
    await map(hook, event('page.content_updated', P2))
    await retitle(P1, 'Ideas')
    expect(
      await map(hook, event('page.properties_updated', P1, { updated_properties: ['title'] })),
    ).toEqual([
      [X, PLANS],
      [X, `/n/pages/Ideas__${P1}`],
    ])
    expect(await map(hook, event('page.content_updated', P2))).toEqual([
      [U, `/n/pages/Ideas__${P1}/Q4__${P2}/page.json`],
    ])
  })

  it('is UNKNOWN on the parent of an unseen retitled page', async () => {
    const hook = hookOf()
    expect(
      await map(hook, event('page.properties_updated', P2, { updated_properties: ['title'] })),
    ).toEqual([[X, PLANS]])
  })

  it('is UNKNOWN where a moved page was and where it is', async () => {
    const hook = hookOf()
    await map(hook, event('page.content_updated', P2))
    // A user moved it to the top of the workspace, which an integration
    // cannot ask Notion to do.
    await notion.run.execute(
      "UPDATE NotionPage SET parentType = 'workspace', parentId = NULL WHERE id = ?",
      P2,
    )
    expect(await map(hook, event('page.moved', P2))).toEqual([
      [X, Q4],
      [X, `/n/pages/Q4__${P2}`],
    ])
  })

  it('removes a deleted page and maps an unlisted one to nothing', async () => {
    const hook = hookOf()
    expect(await map(hook, event('page.deleted', P2))).toEqual([[D, Q4]])
    expect(await map(hook, event('page.content_updated', P3))).toEqual([])
    expect(await map(hook, event('page.content_updated', GONE))).toEqual([])
    expect(await map(hook, event('comment.created', P1))).toEqual([])
  })

  it('maps data sources and databases', async () => {
    const hook = hookOf()
    expect(await map(hook, event('data_source.content_updated', DS1))).toEqual([
      [U, `${TASKS}/rows.jsonl`],
    ])
    expect(await map(hook, event('data_source.created', DS1))).toEqual([
      [C, `${TASKS}/data_source.json`],
      [C, `${TASKS}/rows.jsonl`],
      [U, `${DB_DIR}/database.json`],
    ])
    expect(await map(hook, event('data_source.schema_updated', DS1))).toEqual([
      [X, TASKS],
      [U, `${DB_DIR}/database.json`],
    ])
    expect(await map(hook, event('database.moved', DB1))).toEqual([[U, `${DB_DIR}/database.json`]])
    expect(await map(hook, event('database.deleted', DB1))).toEqual([[D, DB_DIR]])
  })

  it('is UNKNOWN on the mount for a move of an unseen page', async () => {
    const hook = hookOf()
    expect(await map(hook, event('page.moved', P2))).toEqual([
      [X, '/n'],
      [X, Q4],
    ])
    expect(await map(hook, event('page.moved', R1))).toEqual([
      [X, '/n'],
      [X, ROW],
      [U, `${TASKS}/rows.jsonl`],
    ])
  })
})
