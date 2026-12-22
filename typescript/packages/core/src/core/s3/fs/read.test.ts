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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { S3Accessor } from '../../../accessor/s3.ts'
import { recordingScope } from '../../../observe/context.ts'
import { type FileRead, PathSpec } from '../../../types.ts'
import { configureLogging, type LogSink } from '../../../utils/log.ts'
import { LINE_WINDOW } from '../../generic/constants.ts'
import type { ObjectMeta } from '../../object_store/driver.ts'
import * as client from '../client.ts'
import { DRIVER } from '../driver.ts'
import { read, readMany } from './read.ts'
import type { S3Conn } from '../types.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const OBJECTS: Record<string, string> = {
  'a.txt': 'a1\na2\na3\n',
  'b.txt': 'b1\nb2',
  'empty.txt': '',
  'long.txt': `${'x'.repeat(LINE_WINDOW)}\n`,
}

interface Get {
  Key: string
  Range: string
}

type Answer = (get: Get, served: Uint8Array | undefined) => unknown

function rangeError(): Error {
  return Object.assign(new Error('range not satisfiable'), {
    name: 'InvalidRange',
    $metadata: { httpStatusCode: 416 },
  })
}

/** A ranged GET as S3 answers it: the slice, and the total in `ContentRange`. */
function ranged(get: Get, data: Uint8Array | undefined): unknown {
  if (data === undefined) throw Object.assign(new Error('gone'), { name: 'NoSuchKey' })
  if (data.byteLength === 0) throw rangeError()
  const [first, last] = get.Range.slice('bytes='.length).split('-')
  const start = first === '' ? Math.max(0, data.byteLength - Number(last)) : Number(first)
  const end = first === '' ? data.byteLength : Math.min(data.byteLength, Number(last) + 1)
  return {
    Body: { transformToByteArray: () => Promise.resolve(data.slice(start, end)) },
    ContentRange: `bytes ${String(start)}-${String(end - 1)}/${String(data.byteLength)}`,
    ContentLength: end - start,
    ETag: '"tag"',
  }
}

/**
 * Serve `OBJECTS` through a fake connection, recording each GET and the most
 * requests in flight at once. `answer` replaces the GET's reply.
 */
function serve(answer: Answer = ranged): { gets: string[]; peak: () => number } {
  const gets: string[] = []
  let open = 0
  let peak = 0
  const conn = {
    mod: {
      GetObjectCommand: class {
        constructor(readonly input: Get) {}
      },
    },
    send: async (command: { input: Get }) => {
      gets.push(command.input.Key)
      open += 1
      peak = Math.max(peak, open)
      await new Promise((resolve) => setTimeout(resolve, 1))
      open -= 1
      const body = OBJECTS[command.input.Key]
      return answer(command.input, body === undefined ? undefined : ENC.encode(body))
    },
  } as unknown as S3Conn
  vi.spyOn(DRIVER, 'connect').mockResolvedValue({ conn, close: () => Promise.resolve() })
  vi.spyOn(DRIVER, 'head').mockImplementation((_conn, key): Promise<ObjectMeta | null> => {
    const body = OBJECTS[key]
    return Promise.resolve(body === undefined ? null : { size: ENC.encode(body).byteLength })
  })
  return { gets, peak: () => peak }
}

function spec(key: string): PathSpec {
  return new PathSpec({ virtual: `/${key}`, directory: `/${key}`, vfsPath: key })
}

async function rows(
  keys: string[],
  options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
  concurrentReads = 64,
): Promise<Map<string, FileRead>> {
  const found = new Map<string, FileRead>()
  const accessor = new S3Accessor({ bucket: 'b' })
  for await (const row of readMany(accessor, keys.map(spec), options, concurrentReads)) {
    found.set(row.path.virtual, row)
  }
  return found
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('S3 byte ranges', () => {
  let accessor: S3Accessor
  beforeEach(() => {
    accessor = new S3Accessor({ bucket: 'b' })
  })

  function reply(response: unknown) {
    const send = vi.fn((_command: { input: Get }) => Promise.resolve(response))
    vi.spyOn(client, 'createS3Client').mockResolvedValue({
      send,
    } as unknown as Awaited<ReturnType<typeof client.createS3Client>>)
    return send
  }

  it.each([
    [{ offset: 2, size: 3 }, '\na2'],
    [{ offset: 7 }, '3\n'],
    [{ offset: 99, size: 2 }, ''],
  ] as const)('slices a store ignoring Range %j', async (options, expected) => {
    const Body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(ENC.encode('a1\na2\na3\n'))
        controller.close()
      },
    })
    reply({ Body, $metadata: { httpStatusCode: 200 } })
    expect(DEC.decode(await read(accessor, spec('a.txt'), options))).toBe(expected)
  })

  it('stops and closes the ignored range before the suffix', async () => {
    const closed = vi.fn()
    async function* body() {
      try {
        yield await Promise.resolve(ENC.encode('01'))
        yield ENC.encode('2345')
        throw new Error('read past the requested window')
      } finally {
        closed()
      }
    }
    const send = reply({
      Body: body(),
      ContentLength: 12,
      $metadata: { httpStatusCode: 200 },
      ETag: '"tag"',
      VersionId: 'v3',
    })
    const [bytes, records] = await recordingScope(() =>
      read(accessor, spec('a.txt'), { offset: 1, size: 3 }),
    )
    expect(DEC.decode(bytes)).toBe('123')
    expect(records.map((r) => [r.bytes, r.fingerprint, r.revision])).toEqual([[6, 'tag', 'v3']])
    expect(send.mock.calls[0]?.[0].input.Range).toBe('bytes=1-3')
    expect(closed).toHaveBeenCalledOnce()
  })

  it('keeps a partial response at its original offset', async () => {
    reply({
      Body: { transformToByteArray: () => Promise.resolve(ENC.encode('234')) },
      ContentRange: 'bytes 2-4/9',
      $metadata: { httpStatusCode: 206 },
    })
    const bytes = await read(accessor, spec('a.txt'), { offset: 2, size: 3 })
    expect(DEC.decode(bytes)).toBe('234')
  })

  it('counts the entire web read before slicing and cancels the unread suffix', async () => {
    const chunk = new Uint8Array(64 * 1024)
    chunk.set(ENC.encode('0123456789'))
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk)
      },
      cancel,
    })
    reply({ Body: { transformToWebStream: () => stream }, $metadata: { httpStatusCode: 200 } })
    const [bytes, records] = await recordingScope(() =>
      read(accessor, spec('a.txt'), { offset: 2, size: 3 }),
    )
    expect(DEC.decode(bytes)).toBe('234')
    expect(records.map((r) => r.bytes)).toEqual([chunk.byteLength])
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
  })

  it('releases an empty web response without cancelling it', async () => {
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close()
      },
      cancel,
    })
    reply({ Body: { transformToWebStream: () => stream }, $metadata: { httpStatusCode: 200 } })
    const [bytes, records] = await recordingScope(() =>
      read(accessor, spec('a.txt'), { offset: 2, size: 3 }),
    )
    expect(bytes).toHaveLength(0)
    expect(records.map((r) => r.bytes)).toEqual([0])
    expect(cancel).not.toHaveBeenCalled()
    expect(stream.locked).toBe(false)
  })
})

describe('S3 batch reads (core)', () => {
  it('answers stats with a HEAD and leaves out what has no object', async () => {
    const { gets } = serve()
    const root = new PathSpec({ virtual: '/', directory: '/', vfsPath: '' })
    const folder = new PathSpec({ virtual: '/dir/', directory: '/dir/', vfsPath: 'dir/' })
    const found = new Map<string, FileRead>()
    const accessor = new S3Accessor({ bucket: 'b' })
    const paths = [spec('a.txt'), spec('gone'), root, folder, spec('a.txt')]
    for await (const row of readMany(accessor, paths, { firstLines: 0 }, 8)) {
      found.set(row.path.virtual, row)
    }
    expect([...found.keys()]).toEqual(['/a.txt'])
    expect(found.get('/a.txt')?.stat?.size).toBe(9)
    expect(found.get('/a.txt')?.data.byteLength).toBe(0)
    expect(gets).toEqual([])
  })

  it('reads line windows with one ranged GET each', async () => {
    const { gets } = serve()
    const head = await rows(['a.txt', 'b.txt', 'gone', 'long.txt'], { firstLines: 2 })
    expect(DEC.decode(head.get('/a.txt')?.data)).toBe('a1\na2\n')
    expect(head.get('/a.txt')?.stat?.size).toBe(9)
    expect(DEC.decode(head.get('/b.txt')?.data)).toBe('b1\nb2')
    expect([...head.keys()].sort()).toEqual(['/a.txt', '/b.txt'])
    expect(gets.sort()).toEqual(['a.txt', 'b.txt', 'gone', 'long.txt'])
    const tail = await rows(['b.txt', 'long.txt'], { lastLines: 1 })
    expect(DEC.decode(tail.get('/b.txt')?.data)).toBe('b2')
    expect(tail.has('/long.txt')).toBe(false)
  })

  it('answers an empty object from its HEAD after the range fails', async () => {
    serve()
    const found = await rows(['empty.txt'], { firstLines: 1 })
    expect(found.get('/empty.txt')?.data.byteLength).toBe(0)
    expect(found.get('/empty.txt')?.stat?.size).toBe(0)
  })

  it('leaves out an object that grew between the range and the HEAD', async () => {
    serve()
    vi.spyOn(DRIVER, 'head').mockResolvedValue({ size: 5 })
    expect((await rows(['empty.txt'], { firstLines: 1 })).size).toBe(0)
  })

  it('keeps a whole object a store sends without a range when it fits', async () => {
    serve((_get, data) => ({
      Body: { transformToByteArray: () => Promise.resolve(data) },
      ContentLength: data?.byteLength,
    }))
    const found = await rows(['a.txt'], { lastLines: 1 })
    expect(DEC.decode(found.get('/a.txt')?.data)).toBe('a3\n')
  })

  it.each([
    ['no total', { ContentRange: 'bytes 0-1/*', ContentLength: 2 }],
    ['a whole object past the window', { ContentLength: LINE_WINDOW + 1 }],
  ])('cancels the body when the size is unknown (%s)', async (_name, headers) => {
    const cancel = vi.fn(() => Promise.resolve())
    serve(() => ({ Body: { cancel }, ...headers }))
    expect((await rows(['a.txt'], { firstLines: 1 })).size).toBe(0)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('reserves each window before its GET', async () => {
    const { gets } = serve()
    expect((await rows(['a.txt', 'b.txt'], { firstLines: 1, inlineBytes: 10 })).size).toBe(0)
    expect(gets).toEqual([])
    const one = await rows(['a.txt', 'b.txt'], { firstLines: 1, inlineBytes: LINE_WINDOW }, 1)
    expect([...one.keys()]).toEqual(['/a.txt'])
  })

  it('sends no more requests at once than the mount allows', async () => {
    const { peak } = serve()
    const keys = Array.from({ length: 6 }, (_, i) => `k${String(i)}`)
    await rows(keys, { firstLines: 1 }, 2)
    expect(peak()).toBe(2)
  })

  it.each([
    [{ Code: 'SlowDown' }, 'SlowDown'],
    [{ name: 'see https://x/?sig=secret' }, 'object'],
  ])('leaves a failed request out and logs only a short code (%o)', async (fields, logged) => {
    const lines: string[] = []
    const keep = (message: string): void => {
      lines.push(message)
    }
    const sink: LogSink = { debug: keep, info: keep, warn: keep, error: keep }
    const previous = configureLogging({ level: 'debug', sink })
    try {
      serve(() => {
        throw Object.assign(new Error('secret'), fields)
      })
      vi.spyOn(DRIVER, 'head').mockRejectedValue(Object.assign(new Error('secret'), fields))
      expect((await rows(['a.txt'], { firstLines: 1 })).size).toBe(0)
      expect((await rows(['a.txt'], { firstLines: 0 })).size).toBe(0)
    } finally {
      configureLogging(previous)
    }
    const batch = lines.filter((line) => line.startsWith('batch read leaves'))
    expect(batch).toEqual([
      `batch read leaves /a.txt: ${logged}`,
      `batch read leaves /a.txt: ${logged}`,
    ])
    expect(lines.join('\n')).not.toContain('secret')
  })
})
