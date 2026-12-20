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
import { ContentType, FileType, PathSpec, type FileStat } from '../../../types.ts'
import { stripSlash } from '../../../utils/slash.ts'
import type { LangfuseTransport } from '../client.ts'
import { jsonBytes } from '../../render/json.ts'
import { LangfuseVFS } from '../../../vfs/langfuse/langfuse.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { stat } from './stat.ts'

// A trace's observations are keyed by its id, the way the service answers
// one trace; anything the table does not hold lists nothing, which is how the
// service answers a trace id it does not have.
class StaticTransport implements LangfuseTransport {
  readonly paths: string[] = []

  constructor(private readonly bodies: Record<string, unknown>) {}

  request(path: string, query: Record<string, string | number | undefined> = {}): Promise<unknown> {
    const key = query.traceId !== undefined ? `${path}?traceId=${String(query.traceId)}` : path
    this.paths.push(key)
    const body = this.bodies[key]
    if (body !== undefined) return Promise.resolve(body)
    return Promise.resolve({ data: [] })
  }
}

function accessor(transport: LangfuseTransport) {
  return new LangfuseAccessor(transport)
}

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: stripSlash(virtual) })
}

// `path`'s stat through a mount, which lists its parent to hand the backend
// the row there.
async function mountedStat(over: LangfuseAccessor, path: string): Promise<FileStat> {
  const vfs = Object.assign(new LangfuseVFS({ publicKey: 'pk', secretKey: 'sk' }), {
    accessor: over,
  })
  const ws = new Workspace({ '/lf/': vfs })
  try {
    return (await ws.dispatch('stat', `/lf${path}`)) as FileStat
  } finally {
    await ws.close()
  }
}

const TRACES = {
  '/api/public/v2/observations': { data: [{ traceId: 'present', isRootObservation: true }] },
}
const PROMPTS = {
  '/api/public/v2/prompts': {
    meta: { page: 1, totalPages: 1 },
    data: [{ name: 'greeting', versions: [1], type: 'text' }],
  },
}

describe('langfuse stat existence', () => {
  it('stats a trace that appears in its parent listing', async () => {
    const s = await mountedStat(accessor(new StaticTransport(TRACES)), '/traces/present.json')
    expect(s.content).toBe(ContentType.JSON)
    expect(s.name).toBe('present.json')
  })

  it('raises ENOENT for a trace absent from the listing', async () => {
    // A recognizable path shape is not evidence the trace exists: an id
    // absent from the parent listing is asked of the API (the listing is
    // bounded), and the API's 404 is ENOENT, not a confident stat.
    await expect(
      mountedStat(accessor(new StaticTransport(TRACES)), '/traces/absent.json'),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('raises ENOENT for a prompt version that was never published', async () => {
    await expect(
      mountedStat(accessor(new StaticTransport(PROMPTS)), '/prompts/greeting/9.json'),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('stats a published prompt version', async () => {
    const s = await mountedStat(accessor(new StaticTransport(PROMPTS)), '/prompts/greeting/1.json')
    expect(s.content).toBe(ContentType.JSON)
  })

  it('stats the mount root without consulting the api', async () => {
    const s = await stat(accessor(new StaticTransport({})), spec('/'))
    expect(s.type).toBe(FileType.DIRECTORY)
  })

  it('stats a top-level directory without consulting the api', async () => {
    const s = await stat(accessor(new StaticTransport({})), spec('/traces'))
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(s.name).toBe('traces')
  })
})

// Mirrors python's test_stat_finds_a_trace_the_bounded_listing_left_out and
// test_stat_refuses_another_sessions_trace.
describe('langfuse stat of a trace the bounded listing left out', () => {
  it('probes the trace by id and sizes it from the fetch', async () => {
    const root = { id: 'root', traceId: 't_old', name: 'chat', isRootObservation: true }
    const transport = new StaticTransport({
      '/api/public/v2/observations': { data: [{ traceId: 't_new', isRootObservation: true }] },
      '/api/public/v2/observations?traceId=t_old': { data: [root] },
    })
    const bounded = new LangfuseAccessor(transport, { defaultTraceLimit: 1 })
    const listed = await mountedStat(bounded, '/traces/t_new.json')
    expect(transport.paths).toEqual(['/api/public/v2/observations'])
    const older = await mountedStat(bounded, '/traces/t_old.json')
    expect(listed.type).toBe(FileType.FILE)
    expect(listed.size).toBeNull()
    expect(older.type).toBe(FileType.FILE)
    expect(older.content).toBe(ContentType.JSON)
    expect(older.size).toBe(jsonBytes({ ...root, observations: [], scores: [] }).byteLength)
  })

  it('dates a trace by its latest root, listed or fetched', async () => {
    const root = {
      id: 'root',
      traceId: 'old',
      isRootObservation: true,
      startTime: '2026-12-01T09:00:00Z',
    }
    const later = { ...root, id: 'later', startTime: '2026-12-01T09:30:00Z' }
    const child = { id: 'child', traceId: 'old', startTime: '2026-12-01T09:40:00Z' }
    const transport = new StaticTransport({
      '/api/public/v2/observations': {
        data: [{ traceId: 'new', isRootObservation: true, startTime: '2026-12-16T11:08:30Z' }],
      },
      '/api/public/v2/observations?traceId=old': { data: [root, later, child] },
    })
    const bounded = new LangfuseAccessor(transport, { defaultTraceLimit: 1 })
    expect((await mountedStat(bounded, '/traces/new.json')).modified).toBe('2026-12-16T11:08:30Z')
    expect((await mountedStat(bounded, '/traces/old.json')).modified).toBe('2026-12-01T09:30:00Z')
  })

  it("refuses another session's trace", async () => {
    const transport = new StaticTransport({
      '/api/public/v2/observations?traceId=t1': {
        data: [{ id: 'root', traceId: 't1', sessionId: 's2', isRootObservation: true }],
      },
    })
    await expect(mountedStat(accessor(transport), '/sessions/s1/t1.json')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('dates a session trace by its latest root in that session', async () => {
    // A trace with roots in two sessions is dated, under each session, by its
    // latest root there: the roots that session's listing holds.
    const transport = new StaticTransport({
      '/api/public/v2/observations?traceId=t1': {
        data: [
          {
            id: 'first',
            traceId: 't1',
            sessionId: 's1',
            isRootObservation: true,
            startTime: '2026-12-01T09:00:00Z',
          },
          {
            id: 'second',
            traceId: 't1',
            sessionId: 's2',
            isRootObservation: true,
            startTime: '2026-12-01T10:00:00Z',
          },
        ],
      },
    })
    const mounted = accessor(transport)
    expect((await mountedStat(mounted, '/sessions/s1/t1.json')).modified).toBe(
      '2026-12-01T09:00:00Z',
    )
    expect((await mountedStat(mounted, '/sessions/s2/t1.json')).modified).toBe(
      '2026-12-01T10:00:00Z',
    )
    expect((await mountedStat(mounted, '/traces/t1.json')).modified).toBe('2026-12-01T10:00:00Z')
  })
})
