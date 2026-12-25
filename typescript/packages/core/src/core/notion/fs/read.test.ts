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

import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { NotionAccessor } from '../../../accessor/notion.ts'
import type { IndexCacheStore } from '../../../cache/index/store.ts'
import { materialize } from '../../../io/types.ts'
import type { JsonObject } from '../../../types.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { concat } from '../../../utils/bytes.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { NotionVFS } from '../../../vfs/notion/notion.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import {
  CHILD,
  CHILDREN,
  DATABASE,
  DB,
  DB_DIR,
  DEMO,
  NotionWorkspace,
  QUERY as QUERY_ROUTE,
  ROW,
  ROW_DIR,
  SOURCE,
  SOURCE_DIR,
  TOP,
} from '../../../../tests/core/notion/workspace.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { jsonlBytes } from '../../render/json.ts'
import { NotionAPIError, type NotionTransport } from '../client.ts'
import { normalizeRow } from '../normalize.ts'
import { firstLines, read as rawOperation, readStream } from './read.ts'

class FakeTransport implements NotionTransport {
  public readonly invocations: { name: string; args: Record<string, unknown> }[] = []
  private readonly responses = new Map<string, (Record<string, unknown> | Error)[]>()

  enqueue(toolName: string, response: Record<string, unknown> | Error): void {
    const list = this.responses.get(toolName)
    if (list === undefined) {
      this.responses.set(toolName, [response])
    } else {
      list.push(response)
    }
  }

  callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.invocations.push({ name, args })
    const list = this.responses.get(name) ?? []
    if (list.length === 0) return Promise.reject(new Error(`no canned response for ${name}`))
    const response = list.shift()
    if (response === undefined) return Promise.reject(new Error(`no canned response for ${name}`))
    if (response instanceof Error) return Promise.reject(response)
    return Promise.resolve(response)
  }
}

function makeAccessor(transport: NotionTransport): NotionAccessor {
  return new NotionAccessor(transport)
}

function spec(virtual: string, prefix = ''): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, prefix) })
}

function decodeJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(bytes))
}

let origin = ''
let notion: NotionWorkspace

beforeAll(async () => {
  origin = await serve('notion')
})

describe('notion read', () => {
  beforeEach(async () => {
    notion = new NotionWorkspace(origin)
    await notion.reset()
  })

  afterEach(async () => {
    await notion.close()
  })

  // Since 2025-09-03 the database object is a container: it lists its data
  // sources and carries no schema, so `properties` must be absent here and
  // present on data_source.json instead.
  it('returns JSON bytes containing the database container, not a schema or rows', async () => {
    const bytes = await read(notion.accessor(), spec(`${DB_DIR}/database.json`))
    const decoded = decodeJson(bytes) as Record<string, unknown>
    expect(decoded.database_id).toBe(DB)
    expect(decoded.title).toBe('Tasks')
    expect(decoded.data_sources).toEqual([{ id: SOURCE, name: 'Tasks' }])
    expect(decoded.properties).toBeUndefined()
    expect(decoded.is_inline).toBe(false)
    expect(decoded.rows).toBeUndefined()
    expect(decoded.row_count).toBeUndefined()
    expect(await notion.paths(DATABASE)).toEqual([`/v1/databases/${DB}`])
  })

  it('returns the schema from data_source.json', async () => {
    const bytes = await read(notion.accessor(), spec(`${SOURCE_DIR}/data_source.json`))
    const decoded = decodeJson(bytes) as Record<string, unknown>
    expect(decoded.data_source_id).toBe(SOURCE)
    expect(decoded.database_id).toBe(DB)
    const source = await notion.get('data_sources', SOURCE)
    expect(decoded.properties).toEqual(source.properties)
  })

  it('renders rows.jsonl as one line per row: the page.json fields but the body, and its path', async () => {
    const bytes = await read(notion.accessor(), spec(`${SOURCE_DIR}/rows.jsonl`))
    const lines = new TextDecoder().decode(bytes).split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toBe('')
    const decoded = JSON.parse(lines[0] ?? '') as Record<string, unknown>
    expect(Object.keys(decoded)).toEqual([
      'page_id',
      'title',
      'path',
      'url',
      'created_time',
      'last_edited_time',
      'parent_type',
      'parent_id',
      'archived',
      'created_by',
      'last_edited_by',
      'properties',
    ])
    expect(decoded.path).toBe(`Row-A__${ROW}/page.json`)
    expect(decoded.parent_id).toBe(SOURCE)
    const row = await notion.get('pages', ROW)
    expect(decoded.properties).toEqual(row.properties)
    expect(await notion.paths(QUERY_ROUTE, 'POST')).toEqual([`/v1/data_sources/${SOURCE}/query`])
    expect(await notion.run.bodies('POST', QUERY_ROUTE)).toEqual([{ page_size: 100 }])
  })

  // A data source's query answers its rows, which are pages; this answers it
  // with a page and an object of another kind, the second left out.
  it('leaves out of rows.jsonl what is not a page', async () => {
    const row = await notion.get('pages', ROW)
    await notion.run.answerNext('POST', QUERY_ROUTE, 200, {
      object: 'list',
      results: [row, { object: 'database', id: 'x' }],
      has_more: false,
      next_cursor: null,
    })
    const bytes = await read(notion.accessor(), spec(`${SOURCE_DIR}/rows.jsonl`))
    const ids = new TextDecoder()
      .decode(bytes)
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => (JSON.parse(line) as { page_id: string }).page_id)
    expect(ids).toEqual([ROW])
  })

  it('renders a data source with no rows as an empty rows.jsonl', async () => {
    await notion.trash(ROW)
    const bytes = await read(notion.accessor(), spec(`${SOURCE_DIR}/rows.jsonl`))
    expect(bytes.byteLength).toBe(0)
  })

  it('reads a row page.json as any page', async () => {
    const decoded = decodeJson(
      await read(notion.accessor(), spec(`${ROW_DIR}/page.json`)),
    ) as Record<string, unknown>
    expect(decoded.page_id).toBe(ROW)
    expect(decoded.title).toBe('Row-A')
    // The row holds one child page, which its directory lists, not a block.
    expect(decoded.blocks).toEqual([])
    expect(await notion.paths(CHILDREN)).toEqual([`/v1/blocks/${ROW}/children`])
  })

  it('returns JSON bytes containing the normalized page and its blocks', async () => {
    // Top1 holds a paragraph and one child page.
    const bytes = await read(notion.accessor(), spec(`/pages/Top1__${TOP}/page.json`))
    expect(bytes).toBeInstanceOf(Uint8Array)
    const decoded = decodeJson(bytes) as Record<string, unknown>
    expect(decoded.page_id).toBe(TOP)
    expect(decoded.title).toBe('Top1')
    expect(decoded.last_edited_time).toBe('2026-01-02T00:00:00.000Z')
    expect(decoded.created_time).toBe('2026-01-01T00:00:00.000Z')
    expect(decoded.archived).toBe(false)
    expect(decoded.parent_type).toBe('workspace')
    expect(decoded.parent_id).toBe('')
    expect(typeof decoded.markdown).toBe('string')
    expect(Array.isArray(decoded.blocks)).toBe(true)
    const blocks = decoded.blocks as { id: string }[]
    expect(blocks.map((block) => block.id)).toEqual(['b-top1'])
    expect((await notion.run.requests()).sort()).toEqual([
      `GET /v1/blocks/${TOP}/children`,
      `GET /v1/pages/${TOP}`,
    ])
    expect((await notion.run.params('GET', CHILDREN)).map((p) => p.page_size)).toEqual(['100'])
  })

  it('honors a path prefix', async () => {
    const virtual = `/notion/pages/Demo_page__${DEMO}/page.json`
    const bytes = await read(
      notion.accessor(),
      new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '/notion') }),
    )
    const decoded = decodeJson(bytes) as Record<string, unknown>
    expect(decoded.page_id).toBe(DEMO)
    expect(decoded.title).toBe('Demo page')
    expect(decoded.blocks).toEqual([])
  })

  it('throws ENOENT when the path does not end in page.json', async () => {
    // A probed directory shape is no proof the node exists, so a page
    // dir read reports absence; only the roots, which exist by
    // construction, answer EISDIR.
    await expect(read(notion.accessor(), spec('/pages'))).rejects.toMatchObject({
      code: 'EISDIR',
    })
    const cases = [
      `/pages/Top1__${TOP}/`,
      `/pages/Top1__${TOP}/Child__${CHILD}/`,
      `/pages/Top1__${TOP}/foo.txt`,
    ]
    for (const original of cases) {
      let captured: unknown = null
      try {
        await read(notion.accessor(), spec(original))
      } catch (err) {
        captured = err
      }
      expect(captured).toBeInstanceOf(Error)
      expect((captured as { code?: string }).code).toBe('ENOENT')
    }
    expect(await notion.run.requests()).toEqual([])
  })

  it('throws ENOENT when reading /page.json with no parent segment', async () => {
    let captured: unknown = null
    try {
      await read(notion.accessor(), spec('/page.json'))
    } catch (err) {
      captured = err
    }
    expect(captured).toBeInstanceOf(Error)
    expect((captured as { code?: string }).code).toBe('ENOENT')
    expect(await notion.run.requests()).toEqual([])
  })

  it('throws ENOENT when the parent segment is not a valid notion segment', async () => {
    let captured: unknown = null
    try {
      await read(notion.accessor(), spec('/pages/no-id/page.json'))
    } catch (err) {
      captured = err
    }
    expect(captured).toBeInstanceOf(Error)
    expect((captured as { code?: string }).code).toBe('ENOENT')
    expect(await notion.run.requests()).toEqual([])
  })

  // How rows.jsonl spells a number as Notion sent it: JSON spells -0 as 0, so
  // the fake cannot send it, and the query answers these parsed rows in its
  // place. Every other call reaches the fake.
  it.each([
    [100000000000000000000, '100000000000000000000'],
    [1e-5, '0.00001'],
    [1e-7, '1e-7'],
    [1.0, '1'],
    [-0.0, '0'],
  ] as const)('spells numeric cells as %s -> %s', async (number, spelling) => {
    const row = await notion.get('pages', ROW)
    const properties = row.properties as Record<string, Record<string, unknown>>
    properties.Priority = { ...properties.Priority, number }
    const real = notion.transport()
    const answering: NotionTransport = {
      callTool: (name, args) =>
        name === 'API-post-data-source-query'
          ? Promise.resolve({ object: 'list', results: [row], has_more: false, next_cursor: null })
          : real.callTool(name, args),
    }
    const data = await read(makeAccessor(answering), spec(`${SOURCE_DIR}/rows.jsonl`))
    const decoded = JSON.parse(new TextDecoder().decode(data)) as {
      properties: { Priority: { number: number } }
    }
    expect(decoded.properties.Priority.number === number).toBe(true)
    expect(new TextDecoder().decode(data)).toContain(`"number":${spelling}}`)
  })
})

function parentFor(path: PathSpec): FileStat | null {
  const folder = path.virtual.split('/').at(-2) ?? ''
  return folder.includes('__') ? new FileStat({ name: folder, type: FileType.DIRECTORY }) : null
}

async function read(accessor: NotionAccessor, path: PathSpec) {
  return rawOperation(accessor, path, null, parentFor(path))
}

async function indexFor(path: PathSpec, cache: IndexCacheStore) {
  const pieces = path.virtual.split('/')
  const count = pieces.length - 1
  for (let i = 1; i < count; i++) {
    const key = pieces.slice(0, i + 1).join('/')
    const name = pieces[i] ?? ''
    if (name.includes('__') && (await cache.get(key)).entry == null)
      await cache.setPartialDir(key.slice(0, key.lastIndexOf('/')) || '/', [
        [name, new FileStat({ name, type: FileType.DIRECTORY })],
      ])
  }
  await cache.setDir(path.virtual.slice(0, path.virtual.lastIndexOf('/')), [
    ['rows.jsonl', new FileStat({ name: 'rows.jsonl', type: FileType.FILE })],
  ])
  return cache
}
interface StreamFixture {
  responses: JsonObject[]
  prefixes: { n: number; requests: number; rows: number }[]
}
interface PaginationCase {
  name: string
  responses: JsonObject[]
  cursors: (string | null)[]
  error?: { message: string }
}

const FIXTURE = new URL('../../../../../../../integ/fixtures/notion/', import.meta.url)
const STREAM = JSON.parse(readFileSync(new URL('streaming.json', FIXTURE), 'utf8')) as StreamFixture
const PAGINATION = JSON.parse(
  readFileSync(new URL('pagination.json', FIXTURE), 'utf8'),
) as PaginationCase[]
const VIRTUAL = '/notion/databases/DB__db/DS__ds/rows.jsonl'
const ROWS = STREAM.responses.flatMap((reply) =>
  (reply.results as JsonObject[]).filter((row) => row.object === 'page'),
)
const EXPECTED = jsonlBytes(ROWS.map(normalizeRow))
const QUERY = 'API-post-data-source-query'

function streamTransport(responses: JsonObject[] = STREAM.responses): FakeTransport {
  const transport = new FakeTransport()
  for (const response of responses) {
    const error = response.raise as { message: string; status: number; code: string } | undefined
    transport.enqueue(
      QUERY,
      error === undefined
        ? {
            ...response,
            ...(Array.isArray(response.results)
              ? {
                  results: (response.results as JsonObject[]).map((row) => ({
                    object: 'page',
                    ...row,
                  })),
                }
              : {}),
          }
        : new NotionAPIError(error.message, error.status, error.code),
    )
  }
  return transport
}

class StreamingVFS extends NotionVFS {
  override readonly name = 'notion'
  override readonly cachesReads = true
  override readonly accessor: NotionAccessor
  constructor(transport: NotionTransport) {
    super()
    this.accessor = new NotionAccessor(transport)
  }
}

describe('Notion streaming rows', () => {
  it('preserves the full rendered bytes and skips empty query pages', async () => {
    const transport = streamTransport()
    const path = spec(VIRTUAL, '/notion')
    const parent = parentFor(path)
    const parts: Uint8Array[] = []
    for await (const chunk of readStream(makeAccessor(transport), path, parent)) parts.push(chunk)
    expect(concat(parts)).toEqual(EXPECTED)
    expect(parts).toHaveLength(2)
    expect(transport.invocations).toHaveLength(3)
    for (const { args } of transport.invocations) expect(args.page_size).toBe(100)
    expect(await read(makeAccessor(streamTransport()), path)).toEqual(EXPECTED)
  })

  it.each(STREAM.prefixes)('first $n lines fetch $requests pages', async (prefix) => {
    const transport = streamTransport()
    const path = spec(VIRTUAL, '/notion')
    const result = await firstLines(makeAccessor(transport), path, prefix.n, parentFor(path))
    expect(result).toEqual(jsonlBytes(ROWS.slice(0, prefix.n).map(normalizeRow)))
    expect(transport.invocations).toHaveLength(prefix.requests)
    for (const { args } of transport.invocations) {
      expect(args.page_size).toBe(Math.min(100, prefix.n))
    }
  })

  it('closes before requesting another page', async () => {
    const transport = streamTransport()
    const path = spec(VIRTUAL, '/notion')
    const stream = readStream(makeAccessor(transport), path, parentFor(path))
    try {
      expect((await stream.next()).value).toEqual(jsonlBytes(ROWS.slice(0, 2).map(normalizeRow)))
    } finally {
      await stream.return()
    }
    expect(transport.invocations).toHaveLength(1)
  })

  it.each(PAGINATION.filter((testCase) => testCase.error !== undefined))(
    'propagates $name',
    async (testCase) => {
      const transport = streamTransport(testCase.responses)
      const path = spec(VIRTUAL, '/notion')
      await expect(
        materialize(readStream(makeAccessor(transport), path, parentFor(path))),
      ).rejects.toThrow(testCase.error?.message)
      expect(transport.invocations).toHaveLength(testCase.cursors.length)
      const prefixTransport = streamTransport(testCase.responses)
      await expect(
        firstLines(makeAccessor(prefixTransport), path, 100, parentFor(path)),
      ).rejects.toThrow(testCase.error?.message)
      expect(prefixTransport.invocations).toHaveLength(testCase.cursors.length)
    },
  )

  it('streams an empty data source without bytes', async () => {
    const transport = streamTransport([{ results: [], has_more: false }])
    const path = spec(VIRTUAL, '/notion')
    expect(await materialize(readStream(makeAccessor(transport), path, parentFor(path)))).toEqual(
      new Uint8Array(),
    )
    expect(transport.invocations).toHaveLength(1)
  })

  it('reads metadata whole and declines the first-lines optimization', async () => {
    const transport = new FakeTransport()
    const response = { id: 'ds', title: [], properties: {} }
    transport.enqueue('API-retrieve-a-data-source', response)
    transport.enqueue('API-retrieve-a-data-source', response)
    const path = spec(VIRTUAL.replace('rows.jsonl', 'data_source.json'), '/notion')
    const parent = parentFor(path)
    const accessor = makeAccessor(transport)
    expect(await firstLines(accessor, path, 1, parent)).toBeNull()
    expect(await materialize(readStream(accessor, path, parent))).toEqual(
      await rawOperation(accessor, path, null, parent),
    )
    expect(transport.invocations).toHaveLength(2)
  })

  it.each([`head -n 1 ${VIRTUAL}`, `grep -l EARLY_MATCH ${VIRTUAL}`])(
    'does not cache an early shell read: %s',
    async (command) => {
      const transport = streamTransport([STREAM.responses[0] ?? {}, ...STREAM.responses])
      const vfs = new StreamingVFS(transport)
      const ws = new Workspace({ '/notion': vfs }, { cache: {} })
      const mount = ws.mounts().find((mount) => mount.vfs === vfs)
      if (mount === undefined) throw new Error('missing Notion mount')
      await indexFor(spec(VIRTUAL, '/notion'), mount.index)
      try {
        const result = await ws.shell(command, { cwd: '/' })
        expect(result.exitCode).toBe(0)
        expect(transport.invocations).toHaveLength(1)
        expect(await ws.cache.get(VIRTUAL)).toBeNull()
        const full = await ws.shell(`cat ${VIRTUAL}`, { cwd: '/' })
        expect(full.stdout).toEqual(EXPECTED)
        expect(full.exitCode).toBe(0)
        expect(transport.invocations).toHaveLength(4)
        expect(await ws.cache.get(VIRTUAL)).toEqual(EXPECTED)
      } finally {
        await ws.close()
      }
    },
  )

  it('does not cache a failed stream', async () => {
    const transport = streamTransport([
      STREAM.responses[0] ?? {},
      { raise: { message: 'access revoked', status: 403, code: 'restricted_resource' } },
    ])
    const vfs = new StreamingVFS(transport)
    const ws = new Workspace({ '/notion': vfs })
    const mount = ws.mounts().find((mount) => mount.vfs === vfs)
    if (mount === undefined) throw new Error('missing Notion mount')
    await indexFor(spec(VIRTUAL, '/notion'), mount.index)
    try {
      const result = await ws.shell(`cat ${VIRTUAL}`, { cwd: '/' })
      expect(result.exitCode).not.toBe(0)
      expect(await ws.cache.get(VIRTUAL)).toBeNull()
    } finally {
      await ws.close()
    }
  })

  it('refuses an unlisted parent before fetching rows', async () => {
    const transport = streamTransport()
    const path = spec(VIRTUAL, '/notion')
    await expect(materialize(readStream(makeAccessor(transport), path))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(firstLines(makeAccessor(transport), path, 1)).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(transport.invocations).toHaveLength(0)
  })
})
