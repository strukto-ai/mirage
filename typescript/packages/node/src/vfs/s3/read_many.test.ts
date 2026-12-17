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

import { LINE_WINDOW } from '@struktoai/mirage-core/core/generic/constants'
import { MissingPathError } from '@struktoai/mirage-core/errors/fs'
import { type FileRead, PathSpec } from '@struktoai/mirage-core/types'
import { mountKey } from '@struktoai/mirage-core/utils/key_prefix'
import { configureLogging, type LogSink } from '@struktoai/mirage-core/utils/log'
import type { S3Config } from '@struktoai/mirage-core/vfs/direct/s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installS3Mock, type S3Mock } from '../../../tests/vfs/s3/mock.ts'
import { Workspace } from '../../workspace.ts'
import { S3VFS } from './s3.ts'

const BUCKET = 'batch'
const DEC = new TextDecoder()
const ENC = new TextEncoder()
const BIG = ENC.encode(
  Array.from({ length: LINE_WINDOW / 4 }, (_, i) => `line ${String(i).padStart(6, '0')}\n`).join(
    '',
  ),
)
const FILES: Record<string, Uint8Array> = {
  'a.txt': ENC.encode('a1\na2\na3\n'),
  'b.txt': ENC.encode('b1\nb2'),
  'empty.txt': new Uint8Array(),
  'sub/x.txt': ENC.encode('x1\nx2\n'),
  'mark/': new Uint8Array(),
  'big.log': BIG,
  'long.txt': ENC.encode(`${'x'.repeat(LINE_WINDOW)}\n`),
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
]
const BATCHED = ['head', 'tail', 'stat', 'ls']
const CONFIG: S3Config = {
  bucket: BUCKET,
  region: 'us-east-1',
  accessKeyId: 'fake',
  secretAccessKey: 'fake',
  forcePathStyle: true,
}

type Row = FileRead | MissingPathError

function spec(key: string): PathSpec {
  const virtual = `/${key}`
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '') })
}

async function shell(vfs: S3VFS, command: string): Promise<[number, string, string]> {
  const ws = new Workspace({ '/d/': vfs })
  try {
    const io = await ws.shell(command)
    return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
  } finally {
    await ws.close()
  }
}

async function rows(
  vfs: S3VFS,
  keys: string[],
  options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
): Promise<Map<string, Row>> {
  const stream = await vfs.readMany(keys.map(spec), options)
  if (stream === null) throw new Error('the mount declined the batch')
  const found = new Map<string, Row>()
  for await (const row of stream) found.set(row.path.virtual, row)
  return found
}

function fileRow(row: Row | undefined): FileRead {
  expect(row).toBeDefined()
  expect(row).not.toBeInstanceOf(MissingPathError)
  return row as FileRead
}

describe('S3 batch reads', () => {
  let mock: S3Mock

  beforeAll(() => {
    mock = installS3Mock()
    for (const [key, data] of Object.entries(FILES)) mock.store.set(BUCKET, key, data)
  })

  afterAll(() => {
    mock.restore()
  })

  it.each(COMMANDS)('%s prints what single reads print', async (command) => {
    const batching = new S3VFS(CONFIG)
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
    const plain = new S3VFS(CONFIG)
    plain.readMany = () => null
    expect(await shell(batching, command)).toEqual(await shell(plain, command))
    expect(answered > 0).toBe(BATCHED.some((name) => command.startsWith(name)))
  })

  it('answers rows as the hook contract asks', async () => {
    const vfs = new S3VFS(CONFIG)
    const keys = ['a.txt', 'b.txt', 'sub', 'gone', 'big.log']
    expect(await vfs.readMany(keys.map(spec), { inlineBytes: 1024 })).toBeNull()

    const stats = await rows(vfs, keys, { firstLines: 0 })
    expect(fileRow(stats.get('/big.log')).data.byteLength).toBe(0)
    expect(fileRow(stats.get('/big.log')).stat?.size).toBe(BIG.byteLength)
    expect(stats.has('/gone')).toBe(false)

    const head = await rows(vfs, keys, { firstLines: 2 })
    expect(DEC.decode(fileRow(head.get('/a.txt')).data)).toBe('a1\na2\n')
    expect(fileRow(head.get('/a.txt')).stat?.size).toBe(FILES['a.txt']?.byteLength)
    expect(DEC.decode(fileRow(head.get('/big.log')).data)).toBe('line 000000\nline 000001\n')
    expect(head.has('/gone')).toBe(false)
    expect(head.has('/sub')).toBe(false)
    expect((await rows(vfs, ['long.txt'], { firstLines: 1 })).size).toBe(0)
    const tail = await rows(vfs, keys, { lastLines: 1 })
    expect(DEC.decode(fileRow(tail.get('/b.txt')).data)).toBe('b2')
    expect(DEC.decode(fileRow(tail.get('/big.log')).data)).toBe(
      `line ${String(LINE_WINDOW / 4 - 1).padStart(6, '0')}\n`,
    )
  })

  it('reserves a window before fetching it', async () => {
    const vfs = new S3VFS(CONFIG)
    expect((await rows(vfs, ['a.txt', 'b.txt'], { lastLines: 1, inlineBytes: 2 })).size).toBe(0)
    const tail = await rows(vfs, ['a.txt', 'b.txt'], { lastLines: 1, inlineBytes: LINE_WINDOW })
    expect(tail.size).toBe(1)
  })

  it('leaves the root and folder spellings to ordinary lookups', async () => {
    const root = new PathSpec({ virtual: '/', directory: '/', vfsPath: '' })
    const folder = new PathSpec({ virtual: '/mark/', directory: '/mark/', vfsPath: 'mark/' })
    const stream = await new S3VFS(CONFIG).readMany([root, folder], { firstLines: 0 })
    if (stream === null) throw new Error('the mount declined the batch')
    const found: string[] = []
    for await (const row of stream) found.push(row.path.virtual)
    expect(found).toEqual([])
  })

  it.each([
    ['SlowDown', 'SlowDown'],
    ['see https://x/?sig=secret', 'object'],
  ])('leaves a failed request out and logs only a short code (%s)', async (code, logged) => {
    const lines: string[] = []
    const keep = (message: string): void => {
      lines.push(message)
    }
    const sink: LogSink = { debug: keep, info: keep, warn: keep, error: keep }
    const previous = configureLogging({ level: 'debug', sink })
    try {
      for (let i = 0; i < 2; i++) {
        mock.before('HeadObject', () => {
          throw Object.assign(new Error('secret'), { name: code })
        })
      }
      expect((await rows(new S3VFS(CONFIG), ['a.txt', 'b.txt'], { firstLines: 0 })).size).toBe(0)
    } finally {
      configureLogging(previous)
      mock.clearHooks()
    }
    const batch = lines.filter((line) => line.startsWith('batch read leaves'))
    expect(batch.length).toBe(2)
    expect(batch.every((line) => line.endsWith(logged))).toBe(true)
    expect(lines.join('\n')).not.toContain('secret')
  })
})
