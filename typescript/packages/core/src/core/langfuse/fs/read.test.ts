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

import { describe, expect, it } from 'vitest'
import { LangfuseAccessor } from '../../../accessor/langfuse.ts'
import { PathSpec } from '../../../types.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { LangfuseApiError, type LangfuseTransport } from '../client.ts'
import { read, readStream, firstLines } from './read.ts'

const DEC = new TextDecoder()

class RecordingTransport implements LangfuseTransport {
  readonly paths: string[] = []
  readonly queries: Record<string, string | number | undefined>[] = []

  constructor(private readonly bodies: Record<string, unknown>) {}

  request(path: string, query: Record<string, string | number | undefined> = {}): Promise<unknown> {
    this.paths.push(path)
    this.queries.push(query)
    const body = this.bodies[path]
    if (body === undefined) return Promise.resolve({ data: [] })
    return Promise.resolve(body)
  }
}

class ThrowingTransport implements LangfuseTransport {
  constructor(private readonly status: number) {}

  request(): Promise<unknown> {
    return Promise.reject(new LangfuseApiError('boom', [], this.status))
  }
}

function accessor(transport: LangfuseTransport) {
  return new LangfuseAccessor(transport)
}

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: stripSlash(virtual) })
}

const DATASET = { '/api/public/v2/datasets/eval-basic': { id: 'ds-1', name: 'eval-basic' } }

describe('langfuse read dataset run', () => {
  it('stops after the first exact name', async () => {
    const limits: number[] = []
    const over = accessor({
      request(path, { cursor, limit } = {}) {
        if (path !== '/api/public/experiments') return Promise.resolve({ id: 'd' })
        limits.push(Number(limit))
        const name = cursor === undefined ? 'other' : 'run-a'
        return Promise.resolve({ data: [{ name }], meta: { cursor: cursor ? 'unused' : 'next' } })
      },
    })
    const bytes = await read(over, spec('/datasets/qa/runs/run-a.jsonl'))
    expect(DEC.decode(bytes)).toBe('{"name":"run-a"}\n')
    expect(limits).toEqual([1, 1])
  })

  it('renders a .jsonl run as one line, not an indented document', async () => {
    const transport = new RecordingTransport({
      ...DATASET,
      '/api/public/experiments': { data: [{ name: 'run-alpha', datasetId: 'ds-1' }] },
    })
    const bytes = await read(accessor(transport), spec('/datasets/eval-basic/runs/run-alpha.jsonl'))
    const text = DEC.decode(bytes)
    expect(text.trimEnd().split('\n')).toHaveLength(1)
    expect(JSON.parse(text.trimEnd())).toMatchObject({ name: 'run-alpha' })
  })

  it("lists the experiments by the dataset's id", async () => {
    const transport = new RecordingTransport({
      ...DATASET,
      '/api/public/experiments': { data: [{ name: 'run-alpha' }] },
    })
    await read(accessor(transport), spec('/datasets/eval-basic/runs/run-alpha.jsonl'))
    expect(transport.paths).toEqual([
      '/api/public/v2/datasets/eval-basic',
      '/api/public/experiments',
    ])
    expect(transport.queries[1]).toMatchObject({ datasetId: 'ds-1' })
    // A whole-name filter: the name parameter would split a name on commas.
    expect(JSON.parse(String(transport.queries[1]?.filter))).toEqual([
      { type: 'string', column: 'name', operator: '=', value: 'run-alpha' },
    ])
  })

  it('raises ENOENT when the named run is absent', async () => {
    const transport = new RecordingTransport({
      ...DATASET,
      '/api/public/experiments': { data: [{ name: 'other' }] },
    })
    await expect(
      read(accessor(transport), spec('/datasets/eval-basic/runs/run-alpha.jsonl')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('langfuse read trace', () => {
  it('renders the root observation with the rest and the scores', async () => {
    const transport = new RecordingTransport({
      '/api/public/v2/observations': {
        data: [
          { id: 'child', traceId: 't1', startTime: '2026-01-01T00:00:01.000Z' },
          {
            id: 'root',
            traceId: 't1',
            startTime: '2026-01-01T00:00:00.000Z',
            isRootObservation: true,
          },
        ],
        meta: {},
      },
      '/api/public/v3/scores': { data: [{ id: 'score-1' }], meta: {} },
    })
    const doc = JSON.parse(
      DEC.decode(await read(accessor(transport), spec('/traces/t1.json'))),
    ) as {
      id: string
      observations: { id: string }[]
      scores: { id: string }[]
    }
    expect(doc.id).toBe('root')
    expect(doc.observations.map((o) => o.id)).toEqual(['child'])
    expect(doc.scores.map((o) => o.id)).toEqual(['score-1'])
    expect(transport.queries[0]).toMatchObject({ traceId: 't1' })
  })

  it('follows the cursor to the last page', async () => {
    const pages = [
      { data: [{ id: 'root', isRootObservation: true }], meta: { cursor: 'next' } },
      { data: [{ id: 'leaf' }], meta: {} },
    ]
    const transport: LangfuseTransport = {
      request: (path) =>
        Promise.resolve(path === '/api/public/v2/observations' ? pages.shift() : { data: [] }),
    }
    const doc = JSON.parse(
      DEC.decode(await read(accessor(transport), spec('/traces/t1.json'))),
    ) as {
      observations: { id: string }[]
    }
    expect(doc.observations.map((o) => o.id)).toEqual(['leaf'])
  })

  it('raises ENOENT for a trace with no observations', async () => {
    const transport = new RecordingTransport({})
    await expect(read(accessor(transport), spec('/traces/absent.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})

describe('langfuse read error mapping', () => {
  it('translates a 404 into ENOENT', async () => {
    await expect(
      read(accessor(new ThrowingTransport(404)), spec('/traces/absent.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('lets a 500 propagate instead of disguising it as a missing file', async () => {
    // A server fault must not read as "this trace does not exist".
    await expect(
      read(accessor(new ThrowingTransport(500)), spec('/traces/whatever.json')),
    ).rejects.toBeInstanceOf(LangfuseApiError)
  })
})

describe('langfuse read dataset items', () => {
  const items = spec('/datasets/qa/items.jsonl')

  it('closes before the next page and reopens from page one', async () => {
    const pages: number[] = []
    const over = accessor({
      request(_path, { page } = {}) {
        pages.push(Number(page))
        const ids = page === 1 ? ['one', 'two'] : ['three']
        return Promise.resolve({ meta: { page, totalPages: 2 }, data: ids.map((id) => ({ id })) })
      },
    })
    const stream = readStream(over, items)
    expect(DEC.decode((await stream.next()).value as Uint8Array)).toBe(
      '{"id":"one"}\n{"id":"two"}\n',
    )
    await stream.return(undefined)
    expect(pages).toEqual([1])
    expect(DEC.decode(await read(over, items))).toBe('{"id":"one"}\n{"id":"two"}\n{"id":"three"}\n')
    expect(pages).toEqual([1, 1, 2])
  })

  it('requests only the first item for head', async () => {
    const transport = new RecordingTransport({
      '/api/public/dataset-items': { meta: { page: 1, totalPages: 101 }, data: [{ id: 'one' }] },
    })
    expect(DEC.decode((await firstLines(accessor(transport), items, 1)) ?? undefined)).toBe(
      '{"id":"one"}\n',
    )
    expect(await firstLines(accessor(transport), items, 101)).toBeNull()
    expect(transport.queries).toEqual([{ datasetName: 'qa', limit: 1, page: 1 }])
  })

  it.each([
    { meta: { page: 1, totalPages: 2 }, data: [{ id: 'one' }] },
    { meta: { page: 2, totalPages: 2 }, data: [] },
    new LangfuseApiError('unavailable', [], 503),
  ])('propagates invalid and failed second pages', async (second) => {
    const over = accessor({
      request(_path, { page } = {}) {
        if (page === 1)
          return Promise.resolve({ meta: { page: 1, totalPages: 2 }, data: [{ id: 'one' }] })
        return second instanceof Error ? Promise.reject(second) : Promise.resolve(second)
      },
    })
    await expect(read(over, items)).rejects.toBeInstanceOf(LangfuseApiError)
  })

  it('reports a missing dataset', async () => {
    await expect(read(accessor(new ThrowingTransport(404)), items)).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('renders items as line-delimited JSON', async () => {
    const transport = new RecordingTransport({
      '/api/public/dataset-items': {
        data: [{ id: 'item-one' }, { id: 'item-two' }],
        meta: { page: 1, totalPages: 1 },
      },
    })
    const bytes = await read(accessor(transport), spec('/datasets/eval-basic/items.jsonl'))
    const lines = DEC.decode(bytes).trimEnd().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines.map((l) => (JSON.parse(l) as { id: string }).id)).toEqual(['item-one', 'item-two'])
  })

  it('renders an empty dataset as an empty file', async () => {
    const transport = new RecordingTransport({
      '/api/public/dataset-items': { data: [], meta: { page: 1, totalPages: 0 } },
    })
    const bytes = await read(accessor(transport), spec('/datasets/eval-empty/items.jsonl'))
    expect(DEC.decode(bytes)).toBe('')
  })
})

// Mirrors python's test_read_refuses_another_sessions_trace:
// sessions/<id>/<trace>.json names a trace of that session; the trace id
// alone would fetch any session's trace.
describe('langfuse read of a session trace', () => {
  it("refuses another session's trace and serves its own", async () => {
    const transport = new RecordingTransport({
      '/api/public/v2/observations': {
        data: [{ id: 'root', traceId: 't1', sessionId: 's2', isRootObservation: true }],
      },
    })
    await expect(read(accessor(transport), spec('/sessions/s1/t1.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    const own = await read(accessor(transport), spec('/sessions/s2/t1.json'))
    expect((JSON.parse(new TextDecoder().decode(own)) as { sessionId: string }).sessionId).toBe(
      's2',
    )
  })
})

describe('langfuse read of a trace with roots in two sessions', () => {
  it('opens under every session one of its roots names', async () => {
    const transport = new RecordingTransport({
      '/api/public/v2/observations': {
        data: [
          { id: 'early', traceId: 't1', startTime: 'a', sessionId: 's1', isRootObservation: true },
          { id: 'late', traceId: 't1', startTime: 'b', sessionId: 's2', isRootObservation: true },
          { id: 'leaf', traceId: 't1', startTime: 'c', sessionId: 's3' },
        ],
      },
    })
    for (const session of ['s1', 's2']) {
      const own = await read(accessor(transport), spec(`/sessions/${session}/t1.json`))
      expect((JSON.parse(DEC.decode(own)) as { id: string }).id).toBe('early')
    }
    await expect(read(accessor(transport), spec('/sessions/s3/t1.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
