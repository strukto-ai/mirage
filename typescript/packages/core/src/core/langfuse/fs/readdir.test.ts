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
import { LangfuseVFS } from '../../../vfs/langfuse/langfuse.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { DirListing } from '../../../types.ts'
import { PathSpec, type FileStat } from '../../../types.ts'
import { rowsOf } from '../../hierarchy/probe.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { fetchTrace, type LangfuseTransport } from '../client.ts'
import { PaginationStalledError } from '../../api/errors.ts'
import type { LangfuseConfig } from '../../../vfs/langfuse/config.ts'
import { latestStart, readdir } from './readdir.ts'
import { jsonlBytes } from '../../render/json.ts'

function names(listed: readonly FileStat[] | DirListing): string[] {
  return rowsOf(listed).map((row) => row.name)
}

interface Call {
  path: string
  query?: Record<string, string | number | undefined>
}

class RecordingTransport implements LangfuseTransport {
  readonly calls: Call[] = []

  constructor(private readonly bodies: Record<string, unknown>) {}

  request(path: string, query?: Record<string, string | number | undefined>): Promise<unknown> {
    this.calls.push(query === undefined ? { path } : { path, query })
    const body = this.bodies[path]
    if (body === undefined) return Promise.resolve({ data: [] })
    return Promise.resolve(body)
  }
}

function accessor(transport: LangfuseTransport, config: Partial<LangfuseConfig> = {}) {
  return new LangfuseAccessor(transport, config)
}

// A LangfuseVFS over `over`, so a mount lists through the test's transport.
function mountedVfs(over: LangfuseAccessor): LangfuseVFS {
  return Object.assign(new LangfuseVFS({ publicKey: 'pk', secretKey: 'sk' }), { accessor: over })
}

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: stripSlash(virtual) })
}

describe('langfuse readdir prompt versions', () => {
  it('lists one file per version from the versions array', async () => {
    // The list endpoint returns PromptMeta rows carrying every version in a
    // `versions` array; reading a scalar `version` yielded a single 0.json.
    const transport = new RecordingTransport({
      '/api/public/v2/prompts': {
        meta: { page: 1, totalPages: 1 },
        data: [
          { name: 'greeting', versions: [1, 2], type: 'text' },
          { name: 'qa-template', versions: [1], type: 'chat' },
        ],
      },
    })
    const entries = await readdir(accessor(transport), spec('/prompts/greeting'))
    expect(names(entries)).toEqual(['1.json', '2.json'])
  })

  it('lists prompt names once regardless of version count', async () => {
    const transport = new RecordingTransport({
      '/api/public/v2/prompts': {
        meta: { page: 1, totalPages: 1 },
        data: [
          { name: 'greeting', versions: [1, 2, 3], type: 'text' },
          { name: 'qa-template', versions: [1], type: 'chat' },
        ],
      },
    })
    const entries = await readdir(accessor(transport), spec('/prompts'))
    expect(names(entries)).toEqual(['greeting', 'qa-template'])
  })
})

describe('langfuse readdir trace window', () => {
  it('applies no fromTimestamp when the config leaves it unset', async () => {
    // A rolling default window hid traces that read() happily serves, so an
    // unset config must not narrow the listing.
    const transport = new RecordingTransport({
      '/api/public/v2/observations': { data: [{ traceId: 'trace-old' }] },
    })
    const entries = await readdir(accessor(transport), spec('/traces'))
    expect(names(entries)).toEqual(['trace-old.json'])
    expect(transport.calls[0]?.query).not.toHaveProperty('fromStartTime')
  })

  it('passes an explicit fromTimestamp through', async () => {
    const transport = new RecordingTransport({
      '/api/public/v2/observations': { data: [{ traceId: 'trace-new' }] },
    })
    await readdir(
      accessor(transport, { defaultFromTimestamp: '2026-01-01T00:00:00Z' }),
      spec('/traces'),
    )
    expect(transport.calls[0]?.query?.fromStartTime).toBe('2026-01-01T00:00:00Z')
  })

  it('defaults the trace limit to python default_trace_limit', async () => {
    const transport = new RecordingTransport({
      '/api/public/v2/observations': { data: [] },
    })
    await readdir(accessor(transport), spec('/traces'))
    expect(transport.calls[0]?.query?.limit).toBe(100)
  })

  it('lists root observations once per trace', async () => {
    const transport = new RecordingTransport({
      '/api/public/v2/observations': {
        data: [{ traceId: 't1' }, { traceId: 't1' }, { traceId: 't2' }],
      },
    })
    const entries = await readdir(accessor(transport), spec('/traces'))
    expect(names(entries)).toEqual(['t1.json', 't2.json'])
    expect(transport.calls[0]?.query?.isRootObservation).toBe('true')
  })

  it('dates a trace by the start of its latest root', async () => {
    // `ls -lt` and `find -newermt` read a trace's time from the listing,
    // which carries each root observation's start; the latest root dates it,
    // the one a listing holds whenever it holds the trace.
    const transport = new RecordingTransport({
      '/api/public/v2/observations': {
        data: [
          { traceId: 'abc123', startTime: '2026-12-16T11:09:00Z' },
          { traceId: 'abc123', startTime: '2026-12-16T11:08:30Z' },
          { traceId: 'abc123' },
          { traceId: 'def456' },
        ],
      },
    })
    const listing = await readdir(accessor(transport), spec('/traces'))
    const rows = Array.isArray(listing) ? listing : listing.entries
    expect(rows.map((row) => [row.name, row.modified])).toEqual([
      ['abc123.json', '2026-12-16T11:09:00Z'],
      ['def456.json', null],
    ])
  })
})

describe('langfuse readdir sessions', () => {
  it('lists the distinct sessions of the root observations', async () => {
    const transport = new RecordingTransport({
      '/api/public/v2/observations': {
        data: [
          { traceId: 't1', sessionId: 's1' },
          { traceId: 't2', sessionId: '' },
          { traceId: 't3', sessionId: 's1' },
          { traceId: 't4', sessionId: 's2' },
        ],
      },
    })
    expect(names(await readdir(accessor(transport), spec('/sessions')))).toEqual(['s1', 's2'])
  })

  it("asks for one session's root observations", async () => {
    const transport = new RecordingTransport({
      '/api/public/v2/observations': { data: [{ traceId: 't1', sessionId: 's1' }] },
    })
    expect(names(await readdir(accessor(transport), spec('/sessions/s1')))).toEqual(['t1.json'])
    expect(transport.calls[0]?.query?.sessionId).toBe('s1')
  })
})

describe('langfuse readdir dataset sizes', () => {
  it('lists the dataset without reading its items', async () => {
    const transport = new RecordingTransport({ '/api/public/v2/datasets/qa-eval': { id: 'ds-1' } })
    const entries = rowsOf(await readdir(accessor(transport), spec('/datasets/qa-eval')))
    expect(entries.map((row) => row.name)).toEqual(['items.jsonl', 'runs'])
    expect(entries[0]?.size).toBeNull()
    expect(transport.calls.map((c) => c.path)).toEqual(['/api/public/v2/datasets/qa-eval'])
  })

  it('stores the rendered run size on each run listing entry', async () => {
    const runs = [{ name: 'run-a', metadata: { k: 'v' } }, { name: 'run-b' }]
    const transport = new RecordingTransport({
      '/api/public/v2/datasets/qa-eval': { id: 'ds-1' },
      '/api/public/experiments': { data: runs },
    })
    const listed = rowsOf(await readdir(accessor(transport), spec('/datasets/qa-eval/runs')))
    expect(listed[0]?.name).toBe('run-a.jsonl')
    expect(listed[0]?.size).toBe(jsonlBytes([runs[0] as Record<string, unknown>]).byteLength)
  })
})

// Mirrors python's test_a_bounded_trace_listing_is_not_cached_as_the_directory
// and test_a_trace_listing_short_of_the_limit_is_the_directory.
describe('langfuse bounded trace listing', () => {
  const TRACES = {
    '/api/public/v2/observations': { data: [{ traceId: 't1' }, { traceId: 't2' }] },
  }
  it('fetches a full page once through the workspace index view', async () => {
    const transport = new RecordingTransport(TRACES)
    const vfs = mountedVfs(accessor(transport, { defaultTraceLimit: 2 }))
    const ws = new Workspace({ '/nested/lf/': vfs })
    try {
      const result = await ws.shell('ls -l /nested/lf/traces')
      expect(result.exitCode).toBe(0)
      expect(result.stdoutText).toContain('t1.json')
      expect(result.stdoutText).toContain('t2.json')
      expect(transport.calls).toHaveLength(1)
    } finally {
      await ws.close()
    }
  })
  const cases: [string, Partial<LangfuseConfig>][] = [
    ['full page', { defaultTraceLimit: 2 }],
    ['time window', { defaultFromTimestamp: '2026-01-01T00:00:00Z' }],
  ]
  for (const [label, config] of cases) {
    it(`serves child stats without refetching a partial page (${label})`, async () => {
      const transport = new RecordingTransport(TRACES)
      const ws = new Workspace({ '/lf/': mountedVfs(accessor(transport, config)) })
      try {
        const paths = (await ws.dispatch('readdir', '/lf/traces')) as string[]
        for (const path of paths) await ws.dispatch('stat', path)
        expect(transport.calls).toHaveLength(1)
        await ws.dispatch('readdir', '/lf/traces')
        expect(transport.calls).toHaveLength(2)
      } finally {
        await ws.close()
      }
    })

    it(`is not cached as the directory (${label})`, async () => {
      const out = await readdir(accessor(new RecordingTransport(TRACES), config), spec('/traces'))
      expect(names(out)).toEqual(['t1.json', 't2.json'])
      expect((out as DirListing).partial).toBe(true)
    })
  }

  it('short of the limit is still not the directory', async () => {
    // A trace whose root observation never arrived is absent from any page.
    const out = await readdir(
      accessor(new RecordingTransport(TRACES), { defaultTraceLimit: 3 }),
      spec('/traces'),
    )
    expect((out as DirListing).partial).toBe(true)
  })
})

describe('langfuse single-page listings', () => {
  it.each([
    ['/sessions', { '/api/public/v2/observations': { data: [{ sessionId: 'session-1' }] } }],
    [
      '/datasets/qa-eval/runs',
      {
        '/api/public/v2/datasets/qa-eval': { id: 'ds-1' },
        '/api/public/experiments': { data: [{ name: 'run-a' }] },
      },
    ],
  ])('writes %s as a window', async (path, bodies) => {
    // Each of these is one page of the newest entries: an older one that
    // drops off the page has not been deleted.
    const out = await readdir(accessor(new RecordingTransport(bodies)), spec(path))
    expect(rowsOf(out)).toHaveLength(1)
    expect((out as DirListing).window).toBe(true)
  })
})

it('refuses a repeated observations cursor', async () => {
  const transport = new RecordingTransport({
    '/api/public/v2/observations': { data: [{ id: 'trace' }], meta: { cursor: 'same' } },
  })
  await expect(fetchTrace(transport, 'trace')).rejects.toBeInstanceOf(PaginationStalledError)
  expect(transport.calls).toHaveLength(2)
})

it('compares trace starts as instants, not text', () => {
  // A serializer writes one start with a fraction and one without; compared
  // as text, `Z` sorts after `.` and picks the earlier.
  expect(
    latestStart([
      { startTime: '2026-12-16T00:00:00Z' },
      { startTime: '2026-12-16T00:00:00.100000Z' },
    ]),
  ).toBe('2026-12-16T00:00:00.100000Z')
  expect(
    latestStart([
      { startTime: '2026-12-16T01:00:00+01:00' },
      { startTime: '2026-12-16T00:00:00.000Z' },
      { startTime: 'not a time' },
      {},
    ]),
  ).toBe('2026-12-16T01:00:00+01:00')
  expect(latestStart([{}])).toBeNull()
})

it.each(['datasets', 'prompts'])('paginates %s within the walk budget', async (kind) => {
  const pages: number[] = []
  const sizes: number[] = []
  const over = accessor({
    request(_path, { page, limit } = {}) {
      pages.push(Number(page))
      sizes.push(Number(limit))
      return Promise.resolve({
        meta: { page, totalPages: 2 },
        data: [{ name: page === 1 ? 'one' : 'two' }],
      })
    },
  })
  const path = spec('/' + kind)
  const limited = await readdir(over, path, null, null, 1)
  expect((limited as DirListing).partial).toBe(true)
  expect(names(limited)).toEqual(['one'])
  expect(sizes).toEqual([1])
  const complete = await readdir(over, path)
  expect(names(complete)).toEqual(['one', 'two'])
  expect((complete as DirListing).partial).toBe(false)
  expect((complete as DirListing).window).toBe(false)
  expect(pages).toEqual([1, 1, 2])
})

it.each([false, true])(
  'counts visible runs and leaves later pages available (hidden=%s)',
  async (hidden) => {
    const runs = hidden ? ['.hidden', 'one', 'two'] : ['one', 'two']
    const calls: [string | number | undefined, number][] = []
    const transport: LangfuseTransport = {
      request(path, { cursor, limit } = {}) {
        if (path === '/api/public/v2/datasets/qa') return Promise.resolve({ id: 'd' })
        calls.push([cursor, Number(limit)])
        const index = Number(cursor ?? 0)
        const following = index + 1 < runs.length ? String(index + 1) : null
        return Promise.resolve({ data: [{ name: runs[index] }], meta: { cursor: following } })
      },
    }
    const ws = new Workspace({ '/lf/': mountedVfs(accessor(transport)) })
    try {
      const root = '/lf/datasets/qa/runs'
      const limited = await ws.dispatch('readdir', root, [], { limit: 1 })
      expect(limited).toEqual([root + '/one.jsonl'])
      expect(calls).toEqual(
        hidden
          ? [
              [undefined, 1],
              ['1', 1],
            ]
          : [[undefined, 1]],
      )
      calls.length = 0
      const complete = await ws.dispatch('readdir', root)
      expect(complete).toEqual([root + '/one.jsonl', root + '/two.jsonl'])
      expect(calls.map(([cursor]) => cursor)).toEqual(
        hidden ? [undefined, '1', '2'] : [undefined, '1'],
      )
    } finally {
      await ws.close()
    }
  },
)

it('reads a one-row prefix without caching an incomplete file', async () => {
  const requests: [number, number][] = []
  const transport: LangfuseTransport = {
    request(path, { page, limit } = {}) {
      if (path === '/api/public/v2/datasets/qa') return Promise.resolve({ id: 'd' })
      requests.push([Number(page), Number(limit)])
      return Promise.resolve({ data: [{ id: page }], meta: { page, totalPages: 2 } })
    },
  }
  const vfs = mountedVfs(accessor(transport))
  const ws = new Workspace({ '/lf/': vfs })
  try {
    const file = '/lf/datasets/qa/items.jsonl'
    const prefix = await ws.shell('head -n 1 ' + file)
    expect(prefix.stdoutText).toBe('{"id":1}\n')
    expect(requests).toEqual([[1, 1]])
    const result = await ws.shell('cat ' + file)
    expect(result.stdoutText).toBe('{"id":1}\n{"id":2}\n')
    expect(requests).toEqual([
      [1, 1],
      [1, 100],
      [2, 100],
    ])
  } finally {
    await ws.close()
  }
})

it.each([
  ['traces', 'traceId', '.json'],
  ['sessions/s', 'traceId', '.json'],
  ['sessions', 'sessionId', ''],
] as const)('counts distinct visible names walking %s', async (folder, field, suffix) => {
  const names = ['one', 'one', '.hidden', 'two', 'three', 'past']
  const requests: [string | number | undefined, number][] = []
  const transport: LangfuseTransport = {
    request(_path, { cursor, limit } = {}) {
      requests.push([cursor, Number(limit)])
      const start = Number(cursor ?? 0)
      const end = start + Number(limit)
      return Promise.resolve({
        meta: { cursor: String(end) },
        data: names.slice(start, end).map((name) => ({ [field]: name })),
      })
    },
  }
  const ws = new Workspace({ '/lf/': mountedVfs(accessor(transport, { defaultTraceLimit: 5 })) })
  try {
    const root = '/lf/' + folder
    const rows = ['one', 'two', 'three'].map((name) => root + '/' + name + suffix)
    expect(await ws.dispatch('readdir', root, [], { limit: 2 })).toEqual(rows.slice(0, 2))
    expect(requests).toEqual([
      [undefined, 2],
      ['2', 3],
    ])
    requests.length = 0
    expect(await ws.dispatch('readdir', root)).toEqual(rows)
    expect(requests).toEqual([[undefined, 5]])
  } finally {
    await ws.close()
  }
})
