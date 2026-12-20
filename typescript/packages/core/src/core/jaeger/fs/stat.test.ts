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
import { JaegerAccessor } from '../../../accessor/jaeger.ts'
import { ContentType, type FileStat, FileType, PathSpec } from '../../../types.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { JaegerVFS } from '../../../vfs/jaeger/jaeger.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { JaegerTransport } from '../client.ts'
import type { JaegerConfig } from '../../../vfs/jaeger/config.ts'
import { stat } from './stat.ts'

const TRACE_A = 'a'.repeat(32)
const TRACE_B = 'b'.repeat(32)

interface Call {
  path: string
  query?: Record<string, string | number | undefined>
}

class RecordingTransport implements JaegerTransport {
  readonly calls: Call[] = []

  constructor(private readonly bodies: Record<string, unknown>) {}

  request(path: string, query?: Record<string, string | number | undefined>): Promise<unknown> {
    this.calls.push(query === undefined ? { path } : { path, query })
    const body = this.bodies[path]
    if (body === undefined) return Promise.resolve({ operations: [] })
    return Promise.resolve(body)
  }
}

function accessor(transport: JaegerTransport, config: JaegerConfig = {}) {
  return new JaegerAccessor(transport, config)
}

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: stripSlash(virtual) })
}

const SERVICES = { '/api/v3/services': { services: ['checkout'] } }
const LISTED = {
  ...SERVICES,
  '/api/v3/traces': {
    result: { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: TRACE_A }] }] }] },
  },
}

async function mountedStat(transport: JaegerTransport, path: string): Promise<FileStat> {
  const ws = new Workspace({ '/j/': new JaegerVFS({ accessor: accessor(transport) }) })
  return (await ws.dispatch('stat', path)) as FileStat
}

describe('jaeger stat', () => {
  it('stats the mount root', async () => {
    const s = await stat(accessor(new RecordingTransport({})), spec('/'))
    expect(s.type).toBe(FileType.DIRECTORY)
  })

  it('stats the services directory without an api call', async () => {
    const transport = new RecordingTransport({})
    const s = await stat(accessor(transport), spec('/services'))
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(transport.calls).toHaveLength(0)
  })

  it('stats a known service', async () => {
    const s = await stat(accessor(new RecordingTransport(SERVICES)), spec('/services/checkout'))
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(s.extra.service).toBe('checkout')
  })

  it('raises ENOENT for an unknown service', async () => {
    await expect(
      stat(accessor(new RecordingTransport(SERVICES)), spec('/services/nope')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('stats the operations file', async () => {
    const s = await mountedStat(
      new RecordingTransport(SERVICES),
      '/j/services/checkout/operations.json',
    )
    expect(s.content).toBe(ContentType.JSON)
  })

  it('stats a listed trace', async () => {
    const s = await mountedStat(
      new RecordingTransport(LISTED),
      `/j/services/checkout/traces/${TRACE_A}.json`,
    )
    expect(s.content).toBe(ContentType.JSON)
    expect(s.extra.trace_id).toBe(TRACE_A)
  })

  it('raises ENOENT for a well-formed id that is not listed', async () => {
    // A well-formed id is not evidence the trace exists.
    await expect(
      mountedStat(new RecordingTransport(LISTED), `/j/services/checkout/traces/${TRACE_B}.json`),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('raises ENOENT for a malformed id and a dotfile', async () => {
    const t = new RecordingTransport(LISTED)
    await expect(
      stat(accessor(t), spec('/services/checkout/traces/zzz.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(accessor(t), spec('/services/.hidden'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
