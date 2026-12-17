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

import { randomUUID } from 'node:crypto'
import { LINE_WINDOW } from '@struktoai/mirage-core/core/generic/constants'
import { PathSpec } from '@struktoai/mirage-core/types'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../workspace.ts'
import { RedisVFS } from './redis.ts'
import { RedisStore } from './store.ts'

const REDIS_URL = process.env.REDIS_URL
const DEC = new TextDecoder()
const ENC = new TextEncoder()
const FILES: Record<string, Uint8Array> = {
  'a.txt': ENC.encode('a1\na2\na3\n'),
  'b.txt': ENC.encode('b1\nb2'),
  'empty.txt': new Uint8Array(),
  'sub/x.txt': ENC.encode('x1\nx2\n'),
  'big.log': ENC.encode(
    Array.from({ length: 4096 }, (_, i) => `line ${String(i).padStart(6, '0')}\n`).join(''),
  ),
}
const OPERANDS = '/d/a.txt /d/sub /d/gone /d/empty.txt /d/b.txt /d/big.log /d/a.txt'
const COMMANDS = [
  `cat ${OPERANDS}`,
  `head -n 2 ${OPERANDS}`,
  `tail -n 2 ${OPERANDS}`,
  `wc -l ${OPERANDS}`,
  `stat ${OPERANDS}`,
  `ls -l ${OPERANDS}`,
  'cat /d/a.txt /d/b.txt /d/sub/x.txt',
  'head -n 1 /d/*.txt',
  'tail -n 1 /d/big.log',
]

describe.skipIf(REDIS_URL === undefined)('Redis batch reads', () => {
  const keyPrefix = `mirage:test:${randomUUID()}:`
  const store = new RedisStore({ url: REDIS_URL ?? '', keyPrefix })

  async function shell(vfs: RedisVFS, command: string): Promise<[number, string, string]> {
    const ws = new Workspace({ '/d/': vfs })
    try {
      const io = await ws.shell(command)
      return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
    } finally {
      await ws.close()
    }
  }

  beforeAll(async () => {
    await store.clear()
    for (const folder of ['/', '/sub']) await store.addDir(folder)
    for (const [key, data] of Object.entries(FILES)) {
      await store.setFile(`/${key}`, data)
      await store.setModified(`/${key}`, '2026-01-01T00:00:00Z')
    }
  })

  afterAll(async () => {
    await store.clear()
    await store.close()
  })

  it.each(COMMANDS)('%s prints what single reads print', async (command) => {
    const batching = new RedisVFS({ url: REDIS_URL ?? '', keyPrefix })
    const hook = batching.readMany.bind(batching)
    let answered = 0
    batching.readMany = async (paths, options) => {
      const stream = await hook(paths, options)
      if (stream === null) return null
      return (async function* () {
        for await (const row of stream) {
          answered += 1
          yield row
        }
      })()
    }
    const plain = new RedisVFS({ url: REDIS_URL ?? '', keyPrefix })
    plain.readMany = () => null
    expect(await shell(batching, command)).toEqual(await shell(plain, command))
    expect(answered).toBeGreaterThan(0)
  })

  const spec = (key: string): PathSpec =>
    new PathSpec({ virtual: `/${key}`, directory: `/${key}`, vfsPath: key })

  async function read(
    vfs: RedisVFS,
    keys: string[],
    options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
  ): Promise<Map<string, string>> {
    const stream = await vfs.readMany(keys.map(spec), options)
    if (stream === null) throw new Error('the mount declined the batch')
    const found = new Map<string, string>()
    for await (const row of stream) found.set(row.path.virtual, DEC.decode(row.data))
    return found
  }

  it('reads line windows of large values by range', async () => {
    const vfs = new RedisVFS({ url: REDIS_URL ?? '', keyPrefix })
    try {
      const head = await read(vfs, ['a.txt', 'big.log'], {
        firstLines: 1,
        inlineBytes: LINE_WINDOW + (FILES['a.txt']?.byteLength ?? 0),
      })
      expect(head.get('/big.log')).toBe('line 000000\n')
      expect(head.get('/a.txt')).toBe('a1\n')
      const tail = await read(vfs, ['big.log'], { lastLines: 1, inlineBytes: LINE_WINDOW })
      expect(tail.get('/big.log')).toBe('line 004095\n')
    } finally {
      await vfs.close()
    }
  })

  it('leaves out a window whose file changed since its stat', async () => {
    const edge = ENC.encode('x'.repeat(LINE_WINDOW))
    await store.setFile('/edge.log', edge)
    const vfs = new RedisVFS({ url: REDIS_URL ?? '', keyPrefix })
    const windows = vfs.store.getWindows.bind(vfs.store)
    const replies: [number, Uint8Array][] = []
    vfs.store.getWindows = async (paths, offset, size, lengths) => {
      await store.setFile('/edge.log', ENC.encode(`${'x'.repeat(LINE_WINDOW)}y\n`))
      replies.push(...(await windows(paths, offset, size, lengths)))
      return replies
    }
    try {
      const tail = await read(vfs, ['edge.log', 'a.txt'], {
        lastLines: 1,
        inlineBytes: 2 * LINE_WINDOW,
      })
      expect(tail.has('/edge.log')).toBe(false)
      expect(replies[0]).toEqual([LINE_WINDOW + 2, new Uint8Array(0)])
      expect(tail.get('/a.txt')).toBe('a3\n')
    } finally {
      await vfs.close()
      await store.delFile('/edge.log')
    }
  })

  it('declines line windows when the store reads none', async () => {
    const vfs = new RedisVFS({ url: REDIS_URL ?? '', keyPrefix })
    try {
      Object.defineProperty(vfs.store, 'getWindows', { value: undefined })
      expect(await vfs.readMany([spec('a.txt'), spec('b.txt')], { lastLines: 1 })).toBeNull()
      expect(await vfs.readMany([spec('a.txt'), spec('b.txt')], { firstLines: 0 })).not.toBeNull()
    } finally {
      await vfs.close()
    }
  })
})
