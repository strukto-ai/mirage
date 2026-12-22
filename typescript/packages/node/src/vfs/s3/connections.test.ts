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

import {
  Agent,
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import type { AddressInfo, Socket } from 'node:net'
import { S3Accessor } from '@struktoai/mirage-core/accessor/s3'
import { CONCURRENT_READS } from '@struktoai/mirage-core/core/s3/constants'
import { checksum } from '@struktoai/mirage-core/core/s3/fs/checksum'
import { copyFrom } from '@struktoai/mirage-core/core/s3/fs/copy'
import { read } from '@struktoai/mirage-core/core/s3/fs/read'
import { readStream } from '@struktoai/mirage-core/core/s3/fs/stream'
import { inRequest } from '@struktoai/mirage-core/io/web/request'
import { PathSpec } from '@struktoai/mirage-core/types'
import type { S3Config, S3HttpAgents } from '@struktoai/mirage-core/vfs/s3/config'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Workspace } from '../../workspace.ts'
import { S3VFS } from './s3.ts'

const FILES = 300
const DEC = new TextDecoder()
const BODY = 'needle\n'

function keyOf(at: number): string {
  return `f${String(at).padStart(4, '0')}.txt`
}

/** Enough of S3 to list one flat bucket and serve its objects, counting sockets. */
class CountingS3 {
  opened = 0
  readonly open = new Set<Socket>()
  readonly signers: string[] = []
  readonly methods: string[] = []
  /** The furthest byte a read has asked to start from. */
  furthest = 0
  /** Holds every object response until it settles. */
  hold: Promise<void> | null = null
  reads = 0
  body = BODY
  /**
   * Runs before a request is answered; true says it answered it. `kept` says
   * the request came on a connection that already served one.
   */
  intercept: ((req: IncomingMessage, res: ServerResponse, kept: boolean) => boolean) | null = null
  private readonly served = new WeakSet<Socket>()
  readonly stored = new Map<string, Buffer>()
  private readonly server: Server

  constructor() {
    this.server = createServer((req, res) => void this.answer(req, res))
    this.server.on('connection', (socket: Socket) => {
      this.opened += 1
      this.open.add(socket)
      socket.on('error', () => undefined)
      socket.on('close', () => this.open.delete(socket))
    })
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://s3')
    const key = url.pathname.split('/').slice(2).join('/')
    this.signers.push(/Credential=([^/]+)/.exec(req.headers.authorization ?? '')?.[1] ?? '')
    this.methods.push(req.method ?? '')
    const kept = this.served.has(req.socket)
    this.served.add(req.socket)
    if (this.intercept?.(req, res, kept) === true) return
    if (req.method === 'PUT') {
      const parts: Buffer[] = []
      for await (const part of req) parts.push(part as Buffer)
      this.stored.set(key, Buffer.concat(parts))
      res.writeHead(200, { etag: '"e"' })
      res.end()
      return
    }
    if (key === '') {
      const rows = Array.from(
        { length: FILES },
        (_, i) =>
          `<Contents><Key>${keyOf(i)}</Key><Size>7</Size><ETag>"e"</ETag>` +
          '<LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents>',
      ).join('')
      res.setHeader('content-type', 'application/xml')
      res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${rows}</ListBucketResult>`)
      return
    }
    this.reads += 1
    const whole = this.stored.get(key) ?? Buffer.from(this.body)
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
    const from = Number(range?.[1] ?? 0)
    this.furthest = Math.max(this.furthest, from)
    const data = whole.subarray(from, range?.[2] ? Number(range[2]) + 1 : undefined)
    res.writeHead(range === null ? 200 : 206, {
      etag: '"e"',
      'content-length': String(data.byteLength),
      ...(range === null
        ? {}
        : {
            'content-range': `bytes ${String(from)}-${String(from + data.byteLength - 1)}/${String(whole.byteLength)}`,
          }),
    })
    res.write(data.subarray(0, 1))
    await this.hold
    res.end(data.subarray(1))
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`
  }

  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise((resolve) => this.server.close(resolve))
  }
}

let s3: CountingS3
let config: S3Config

beforeEach(async () => {
  s3 = new CountingS3()
  config = {
    bucket: 'b',
    region: 'us-east-1',
    endpoint: await s3.listen(),
    forcePathStyle: true,
    accessKeyId: 'k',
    secretAccessKey: 's',
  }
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await s3.close()
})

const file = (at: number): PathSpec => PathSpec.fromStrPath(`/${keyOf(at)}`)
const text = async (accessor: S3Accessor, at = 0): Promise<string> =>
  DEC.decode(await read(accessor, file(at)))
const allClosed = (): Promise<void> =>
  vi.waitFor(() => {
    expect(s3.open.size).toBe(0)
  })

describe('S3 connections', () => {
  it('scans many files over about as many connections as it reads at once', async () => {
    const vfs = new S3VFS(config)
    vfs.walkLimit = -1
    const ws = new Workspace({ '/s3': vfs })
    const out = await ws.shell('grep -rl needle /s3')
    expect(DEC.decode(out.stdout).split('\n').length - 1).toBe(FILES)
    expect(s3.reads).toBeGreaterThanOrEqual(FILES)
    expect(s3.opened).toBeLessThanOrEqual(2 * CONCURRENT_READS)
    await ws.close()
    await allClosed()
  })

  it('leaves none open after a mount whose first reads ran together closes', async () => {
    const accessor = new S3Accessor(config)
    await Promise.all(Array.from({ length: 20 }, (_, at) => text(accessor, at)))
    expect(s3.opened).toBeLessThanOrEqual(21)
    await accessor.close()
    await allClosed()
  })

  it('stays bounded when readers stop early', async () => {
    s3.body = 'x'.repeat(200_000)
    const accessor = new S3Accessor(config)
    for (let at = 0; at < 60; at++) {
      for await (const chunk of readStream(accessor, file(at))) {
        expect(chunk.byteLength).toBeGreaterThan(0)
        break
      }
    }
    await vi.waitFor(() => {
      expect(s3.open.size).toBeLessThanOrEqual(2)
    })
    expect((await text(accessor)).length).toBe(200_000)
    await accessor.close()
    await allClosed()
  })

  it('leaves none open after a reader stops with a window asked ahead', async () => {
    s3.body = 'x'.repeat(16 * 1024 * 1024)
    const accessor = new S3Accessor(config)
    let received = 0
    for await (const chunk of readStream(accessor, file(0))) {
      received += chunk.byteLength
      if (s3.furthest > received) break
    }
    expect(s3.furthest).toBeGreaterThan(received)
    await accessor.close()
    await allClosed()
  })

  it('serves more open streams than the SDK pools by default', async () => {
    const accessor = new S3Accessor(config)
    let release = (): void => undefined
    s3.hold = new Promise((resolve) => (release = resolve))
    const reads = Array.from({ length: 60 }, (_, at) => text(accessor, at))
    await vi.waitFor(() => {
      expect(s3.reads).toBe(60)
    })
    release()
    expect(new Set(await Promise.all(reads))).toEqual(new Set([BODY]))
    await accessor.close()
    await allClosed()
  })

  it('lets a read that is under way finish when the mount closes', async () => {
    const accessor = new S3Accessor(config)
    let release = (): void => undefined
    s3.hold = new Promise((resolve) => (release = resolve))
    const reading = text(accessor)
    await vi.waitFor(() => {
      expect(s3.reads).toBe(1)
    })
    await accessor.close()
    release()
    expect(await reading).toBe(BODY)
    await allClosed()
  })

  it('keeps no connection for a read made after the mount closed', async () => {
    const accessor = new S3Accessor(config)
    await text(accessor)
    await accessor.close()
    expect(await text(accessor)).toBe(BODY)
    await allClosed()
  })

  it.each([
    ['checksum', 'HEAD', (at: S3Accessor) => checksum(at, file(0), 'md5', true)],
    ['copyFrom', 'PUT', (at: S3Accessor) => copyFrom(at, at, file(0), file(1))],
    ['a refused read', 'GET', (at: S3Accessor) => read(at, file(0))],
  ])('keeps no connection of %s past the close', async (_, method, run) => {
    const accessor = new S3Accessor(config)
    await text(accessor)
    s3.methods.length = 0
    s3.intercept = (_req, res) => {
      res.writeHead(403).end()
      return true
    }
    await expect(run(accessor)).rejects.toThrow()
    expect(s3.methods).toEqual([method])
    await accessor.close()
    await allClosed()
  })

  it('keeps no connection past the incoming request that opened it', async () => {
    const accessor = new S3Accessor(config)
    expect(await inRequest(() => text(accessor))).toBe(BODY)
    await allClosed()
  })

  it('signs with credentials the environment changed to', async () => {
    const bare = { ...config }
    delete bare.accessKeyId
    delete bare.secretAccessKey
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 's')
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'OLD')
    const accessor = new S3Accessor(bare)
    await text(accessor)
    await text(accessor)
    expect(s3.opened).toBe(1)
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'NEW')
    await text(accessor)
    expect(s3.signers).toEqual(['OLD', 'OLD', 'NEW'])
    await accessor.close()
    await allClosed()
  })

  it('follows a client setting the environment changed', async () => {
    const accessor = new S3Accessor(config)
    s3.intercept = (_req, res) => {
      res.writeHead(503).end()
      return true
    }
    vi.stubEnv('AWS_MAX_ATTEMPTS', '2')
    await expect(text(accessor)).rejects.toThrow()
    expect(s3.methods).toHaveLength(2)
    vi.stubEnv('AWS_MAX_ATTEMPTS', '1')
    await expect(text(accessor)).rejects.toThrow()
    expect(s3.methods).toHaveLength(3)
    await accessor.close()
    await allClosed()
  })

  it('opens again after the agents could not be made', async () => {
    const provider = vi
      .fn<NonNullable<S3Config['httpAgentProvider']>>()
      .mockRejectedValueOnce(new Error('no agents'))
      .mockResolvedValue({} as never)
    const accessor = new S3Accessor({ ...config, httpAgentProvider: provider })
    await expect(text(accessor)).rejects.toThrow('no agents')
    expect(await text(accessor)).toBe(BODY)
    expect(await text(accessor, 1)).toBe(BODY)
    expect(provider).toHaveBeenCalledTimes(2)
    await accessor.close()
    await allClosed()
  })

  it('shares one failed open among the reads waiting on it', async () => {
    const provider = vi
      .fn<NonNullable<S3Config['httpAgentProvider']>>()
      .mockRejectedValueOnce(new Error('no agents'))
      .mockResolvedValue({} as never)
    const accessor = new S3Accessor({ ...config, httpAgentProvider: provider })
    const reads = await Promise.allSettled([0, 1, 2].map((at) => text(accessor, at)))
    expect(reads.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected'])
    expect(provider).toHaveBeenCalledTimes(1)
    expect(await text(accessor)).toBe(BODY)
    await accessor.close()
    await allClosed()
  })

  it('strands no client that was still opening when the mount closed', async () => {
    let made = (): void => undefined
    const opening = new Promise<void>((resolve) => (made = resolve))
    const provider = vi.fn(async () => {
      await opening
      return {} as never
    })
    const accessor = new S3Accessor({ ...config, httpAgentProvider: provider })
    const reading = text(accessor)
    await vi.waitFor(() => {
      expect(provider).toHaveBeenCalled()
    })
    const closing = accessor.close()
    made()
    await closing
    expect(await reading).toBe(BODY)
    await allClosed()
  })

  it('gives every read its own retries when the store throttles them all', async () => {
    const asked = new Map<string, number>()
    s3.intercept = (req, res) => {
      const url = req.url ?? ''
      if (!url.includes('/f')) return false
      const times = (asked.get(url) ?? 0) + 1
      asked.set(url, times)
      if (times > 2) return false
      res.writeHead(503)
      res.end('<Error><Code>SlowDown</Code></Error>')
      return true
    }
    const vfs = new S3VFS(config)
    vfs.walkLimit = -1
    const ws = new Workspace({ '/s3': vfs })
    const out = await ws.shell('grep -rl needle /s3')
    expect(DEC.decode(out.stderr)).toBe('')
    expect(DEC.decode(out.stdout).split('\n').length - 1).toBe(FILES)
    await ws.close()
  }, 30_000)

  it('makes no read wait for a slow first request', async () => {
    const accessor = new S3Accessor(config)
    let slowest: ServerResponse | null = null
    s3.intercept = (req, res) => {
      if (!(req.url ?? '').includes(keyOf(0))) return false
      slowest = res
      return true
    }
    const slow = text(accessor, 0)
    expect(await Promise.all([1, 2, 3].map((at) => text(accessor, at)))).toEqual([BODY, BODY, BODY])
    await vi.waitFor(() => {
      expect(slowest).not.toBeNull()
    })
    ;(slowest as ServerResponse | null)?.writeHead(404).end()
    await expect(slow).rejects.toMatchObject({ code: 'ENOENT' })
    await accessor.close()
    await allClosed()
  })

  const keepAlive = (): S3HttpAgents => ({
    httpAgent: new Agent({ keepAlive: true }),
    httpsAgent: new HttpsAgent({ keepAlive: true }),
  })
  it.each([
    ['sends a small upload again', 8, undefined, 1],
    ['sends an upload past 1 MiB on a connection of its own', 24, undefined, 0],
    ['sends an upload past 2 MiB on a connection of its own', 48, keepAlive, 0],
  ])('%s when the kept connection is reset', async (_, blocks, httpAgentProvider, resets) => {
    const vfs = new S3VFS({
      ...config,
      ...(httpAgentProvider === undefined ? {} : { httpAgentProvider }),
    })
    const at = PathSpec.fromStrPath('/big.bin')
    const upload = async function* (): AsyncIterable<Uint8Array> {
      for (let i = 0; i < blocks; i++) yield await Promise.resolve(new Uint8Array(65_536))
    }
    await text(vfs.accessor)
    let reset = 0
    s3.intercept = (req, _res, kept) => {
      if (req.method !== 'PUT' || !kept) return false
      reset += 1
      req.socket.resetAndDestroy()
      return true
    }
    await vfs._replace({ path: at, body: upload(), condition: { kind: 'absent' } })
    expect(reset).toBe(resets)
    // The SDK frames a streamed body, so what arrives is a little longer.
    expect(s3.stored.get('big.bin')?.byteLength).toBeGreaterThanOrEqual(blocks * 65_536)
    await vfs.close()
    await allClosed()
  })

  it('closes what saving and loading a snapshot opened', async () => {
    const ws = new Workspace({})
    await ws.snapshot('ws.tar', { s3: config })
    await ws.close()
    await allClosed()
    const loaded = await Workspace.load('ws.tar', { s3: config })
    await loaded.close()
    await allClosed()
    expect(s3.reads).toBe(1)
  })
})
