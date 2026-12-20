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
import { RedisAccessor } from '../../../accessor/redis.ts'
import { PathSpec } from '../../../types.ts'
import type { RedisStoreLike } from '../../../vfs/redis/store.ts'
import { LINE_WINDOW } from '../../generic/constants.ts'
import { read, readMany } from './read.ts'
import { readStream } from './stream.ts'

// A miss is all these paths need: the store holds no file at either key, and
// only the directory set tells EISDIR from ENOENT. The ops that read a file
// run against a live server in node/src/core/redis/core.test.ts.
function mkAccessor(): RedisAccessor {
  const dirs = new Set(['/', '/sub'])
  return new RedisAccessor({
    getFile: () => Promise.resolve(null),
    getFileRange: () => Promise.resolve(null),
    hasFile: () => Promise.resolve(false),
    hasDir: (path: string) => Promise.resolve(dirs.has(path)),
  } as unknown as RedisStoreLike)
}

async function drain(source: AsyncIterable<Uint8Array>): Promise<void> {
  for await (const _ of source) void _
}

describe('reading a directory (redis)', () => {
  it.each([
    ['/sub', 'EISDIR'],
    ['/nope', 'ENOENT'],
  ])('read and readStream answer %s with %s', async (key, code) => {
    const accessor = mkAccessor()
    const path = PathSpec.fromStrPath(key)
    await expect(read(accessor, path)).rejects.toMatchObject({ code })
    await expect(read(accessor, path, { offset: 1, size: 2 })).rejects.toMatchObject({
      code,
    })
    await expect(drain(readStream(accessor, path))).rejects.toMatchObject({ code })
  })
})

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const FILES: Record<string, string> = {
  '/a.txt': 'a1\na2\na3\n',
  '/b.txt': 'b1\nb2',
  '/empty.txt': '',
  '/big.log': 'x'.repeat(2 * LINE_WINDOW),
}

/**
 * An in-memory store answering the batch's calls as the real scripts do, and
 * recording each call. `grown` lengthens a value between its stat and its
 * window; `windows: false` builds a store without `getWindows`.
 */
function batchStore(
  options: { grown?: string; windows?: boolean } = {},
): [RedisAccessor, string[]] {
  const calls: string[] = []
  const bytes = (path: string): Uint8Array => ENC.encode(FILES[path] ?? '')
  const store: Partial<RedisStoreLike> = {
    statMany: (paths) => {
      calls.push('statMany')
      return Promise.resolve(paths.map(([p]) => [{}, bytes(p).byteLength, null]))
    },
    getFiles: (paths, limit, room) => {
      calls.push('getFiles')
      let left = room
      return Promise.resolve(
        paths.map((p) => {
          const data = bytes(p)
          if (data.byteLength === 0 || data.byteLength > limit) return null
          if (left !== null && data.byteLength > left) return null
          if (left !== null) left -= data.byteLength
          return data
        }),
      )
    },
  }
  if (options.windows !== false) {
    store.getWindows = (paths, offset, size, lengths) => {
      calls.push('getWindows')
      return Promise.resolve(
        paths.map((p, i): [number, Uint8Array] => {
          const data = p === options.grown ? ENC.encode(`${FILES[p] ?? ''}more\n`) : bytes(p)
          if (data.byteLength !== lengths[i]) return [data.byteLength, new Uint8Array(0)]
          const start = offset < 0 ? Math.max(0, data.byteLength + offset) : offset
          return [data.byteLength, data.slice(start, start + size)]
        }),
      )
    }
  }
  return [new RedisAccessor(store as RedisStoreLike), calls]
}

async function batch(
  accessor: RedisAccessor,
  keys: string[],
  options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  const paths = keys.map((key) => PathSpec.fromStrPath(key))
  for await (const row of readMany(accessor, paths, options)) {
    found.set(row.path.virtual, DEC.decode(row.data))
  }
  return found
}

describe('redis batch reads (core)', () => {
  it('answers stats from one call and leaves out empty and missing files', async () => {
    const [accessor, calls] = batchStore()
    const found = await batch(accessor, ['/a.txt', '/empty.txt', '/gone', '/a.txt'], {
      firstLines: 0,
    })
    expect([...found.entries()]).toEqual([['/a.txt', '']])
    expect(calls).toEqual(['statMany'])
  })

  it('reads whole files that fit the budget in two calls', async () => {
    const [accessor, calls] = batchStore()
    const found = await batch(accessor, ['/a.txt', '/big.log', '/b.txt'], { inlineBytes: 15 })
    expect(found).toEqual(
      new Map([
        ['/a.txt', FILES['/a.txt']],
        ['/b.txt', FILES['/b.txt']],
      ]),
    )
    expect(calls).toEqual(['statMany', 'getFiles'])
  })

  it('sends no second call when nothing fits', async () => {
    const [accessor, calls] = batchStore()
    expect((await batch(accessor, ['/big.log'], { inlineBytes: 4 })).size).toBe(0)
    expect(calls).toEqual(['statMany'])
  })

  it('reads line windows from slices of each value', async () => {
    const [accessor] = batchStore()
    const head = await batch(accessor, ['/a.txt', '/b.txt', '/big.log'], { firstLines: 1 })
    expect(head).toEqual(
      new Map([
        ['/a.txt', 'a1\n'],
        ['/b.txt', 'b1\n'],
      ]),
    )
    const tail = await batch(accessor, ['/a.txt', '/b.txt'], { lastLines: 1 })
    expect(tail).toEqual(
      new Map([
        ['/a.txt', 'a3\n'],
        ['/b.txt', 'b2'],
      ]),
    )
  })

  it('leaves out a window whose value changed since its stat', async () => {
    const [accessor] = batchStore({ grown: '/a.txt' })
    const tail = await batch(accessor, ['/a.txt', '/b.txt'], { lastLines: 1 })
    expect([...tail.keys()]).toEqual(['/b.txt'])
  })

  it.each([
    ['statMany', {}],
    ['getFiles', {}],
    ['getWindows', { lastLines: 1 }],
  ] as const)(
    'leaves every file of a failed %s call to the ordinary read',
    async (call, options) => {
      const [accessor] = batchStore()
      const store = accessor.store as unknown as Record<string, unknown>
      store[call] = () => Promise.reject(new Error('redis://user:secret@host refused EVAL'))
      expect((await batch(accessor, ['/a.txt', '/b.txt'], options)).size).toBe(0)
    },
  )

  it('reads no windows from a store without getWindows', async () => {
    const [accessor, calls] = batchStore({ windows: false })
    expect((await batch(accessor, ['/a.txt', '/b.txt'], { lastLines: 1 })).size).toBe(0)
    expect(calls).toEqual(['statMany'])
  })
})
