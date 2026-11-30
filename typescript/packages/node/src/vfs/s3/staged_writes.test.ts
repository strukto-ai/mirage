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

import type { CacheConfig } from '@struktoai/mirage-core/cache/file/config'
import { MountMode, ReadPolicy, type ReadSpec, WritePolicy } from '@struktoai/mirage-core/types'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { installS3Mock, type S3Mock } from '../../../tests/vfs/s3/mock.ts'
import { s3Vfs } from '../../../tests/test-utils.ts'
import { Workspace } from '../../workspace.ts'

const STALE = 'changed since it was read; read it again before writing'
const ENC = new TextEncoder()
const DEC = new TextDecoder()
const SEED: Record<string, string> = { f: 'one\n', g: 'gee\n' }

async function run(ws: Workspace, line: string): Promise<[number, string, string]> {
  const r = await ws.shell(line)
  return [r.exitCode, DEC.decode(r.stdout), DEC.decode(r.stderr)]
}

describe('staged writes on an S3 mount', () => {
  let mock: S3Mock
  const built: Workspace[] = []

  beforeAll(() => {
    mock = installS3Mock()
  })
  afterAll(() => {
    mock.restore()
  })
  beforeEach(() => {
    for (const b of mock.store.allBuckets()) mock.store.objects(b).clear()
    for (const [k, v] of Object.entries(SEED)) mock.store.set('b', k, ENC.encode(v))
    mock.requests.length = 0
  })
  afterEach(async () => {
    for (const ws of built.splice(0)) await ws.close()
  })

  const workspace = (cache?: CacheConfig, read?: ReadSpec): Workspace => {
    const ws = new Workspace(
      {
        '/s3': new Mount(s3Vfs(), {
          mode: MountMode.WRITE,
          write: WritePolicy.STAGED,
          ...(read === undefined ? {} : { read }),
        }),
      },
      { mode: MountMode.WRITE, ...(cache === undefined ? {} : { cache }) },
    )
    built.push(ws)
    return ws
  }
  const theirs = (key = 'f'): void => {
    mock.store.set('b', key, ENC.encode('theirs\n'))
  }
  const stored = (key: string): string | null => {
    const bytes = mock.store.get('b', key)
    return bytes === undefined ? null : DEC.decode(bytes)
  }

  it.each([
    ['bare', undefined],
    ['cache', {}],
  ] as const)('lands nothing of a write over a change since its read (%s)', async (_, cache) => {
    const ws = workspace(cache)
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'one\n', ''])
    theirs()
    expect(await run(ws, 'echo mine > /s3/f')).toEqual([1, '', `bash: line 1: /s3/f: ${STALE}\n`])
    expect(stored('f')).toBe('theirs\n')
  })

  it('keeps a whole unit from landing over one moved file', async () => {
    const ws = workspace()
    expect((await run(ws, 'cat /s3/f /s3/g'))[0]).toBe(0)
    theirs()
    const [code, , err] = await run(ws, 'echo mine | tee /s3/g /s3/new /s3/f > /dev/null')
    expect([code, err.includes(STALE)]).toEqual([1, true])
    expect([stored('f'), stored('g'), stored('new')]).toEqual(['theirs\n', 'gee\n', null])
  })

  it('overwrites a file the session never read', async () => {
    const ws = workspace()
    theirs()
    expect(await run(ws, 'echo mine > /s3/f')).toEqual([0, '', ''])
    expect(stored('f')).toBe('mine\n')
  })

  it('wants a file the session found missing still missing', async () => {
    const ws = workspace()
    expect((await run(ws, 'cat /s3/new'))[0]).toBe(1)
    theirs('new')
    const [code, , err] = await run(ws, 'echo mine > /s3/new')
    expect([code, err.includes(STALE)]).toEqual([1, true])
    expect(stored('new')).toBe('theirs\n')
  })

  it('lands the write once the file is read again', async () => {
    const ws = workspace()
    expect((await run(ws, 'cat /s3/f'))[0]).toBe(0)
    theirs()
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'theirs\n', ''])
    expect(await run(ws, 'sed -i s/theirs/mine/ /s3/f')).toEqual([0, '', ''])
    expect(stored('f')).toBe('mine\n')
  })

  it('drops the cached copy when a landing is refused', async () => {
    // The cache serves without revalidating here, so only the refusal's own
    // drop lets the next read see the newer file; the refusal keeps the
    // version it lost on, so a retry without a read is refused again.
    const ws = workspace({}, { policy: ReadPolicy.BOUNDED, ttl: 600 })
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'one\n', ''])
    theirs()
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'one\n', ''])
    expect((await run(ws, 'echo mine > /s3/f'))[0]).toBe(1)
    expect((await run(ws, 'echo mine > /s3/f'))[0]).toBe(1)
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'theirs\n', ''])
    expect(await run(ws, 'echo mine > /s3/f')).toEqual([0, '', ''])
    expect(stored('f')).toBe('mine\n')
  })

  it('lands an append after what the store has by then', async () => {
    // An append depends on no version: the bytes it adds land after what the
    // store holds when the unit ends.
    const ws = workspace()
    expect((await run(ws, 'cat /s3/f'))[0]).toBe(0)
    theirs()
    expect(await run(ws, 'echo more >> /s3/f')).toEqual([0, '', ''])
    expect(stored('f')).toBe('theirs\nmore\n')
  })

  it('lands a batchWrite call whole or not at all', async () => {
    // One call is one unit: a file that moved since the session read it fails
    // every file of the call, and none lands.
    const ws = workspace()
    expect(DEC.decode(await ws.vfs.read('/s3/f'))).toBe('one\n')
    theirs()
    const outcomes = await ws.vfs.batchWrite([
      ['/s3/g', ENC.encode('mine\n')],
      ['/s3/f', ENC.encode('mine\n')],
    ])
    expect(outcomes.map((outcome) => (outcome as { code?: string } | null)?.code)).toEqual([
      'STALE_WRITE',
      'STALE_WRITE',
    ])
    expect([stored('g'), stored('f')]).toEqual(['gee\n', 'theirs\n'])
    expect(DEC.decode(await ws.vfs.read('/s3/f'))).toBe('theirs\n')
    expect(await ws.vfs.batchWrite([['/s3/f', ENC.encode('mine\n')]])).toEqual([null])
    expect(stored('f')).toBe('mine\n')
  })

  it('refuses a write past the staged limit with EDQUOT', async () => {
    // Writes up to the limit are held and land; the one past it fails as a
    // write past a quota does.
    const ws = workspace({ limit: 0, stagedLimit: 8 })
    const [code, , err] = await run(
      ws,
      'printf 1234 | tee /s3/a > /dev/null; printf 123456789 > /s3/b',
    )
    expect([code, err]).toEqual([1, 'bash: line 1: /s3/b: Disk quota exceeded\n'])
    expect([stored('a'), stored('b')]).toEqual(['1234', null])
  })
})
