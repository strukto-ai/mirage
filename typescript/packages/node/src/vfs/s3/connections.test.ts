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

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { S3Accessor } from '@struktoai/mirage-core/accessor/s3'
import { CONCURRENT_READS } from '@struktoai/mirage-core/core/s3/constants'
import { read } from '@struktoai/mirage-core/core/s3/fs/read'
import { readStream } from '@struktoai/mirage-core/core/s3/fs/stream'
import { inRequest } from '@struktoai/mirage-core/io/web/request'
import { PathSpec } from '@struktoai/mirage-core/types'
import type { S3Config } from '@struktoai/mirage-core/vfs/s3/config'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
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
    s3.body = 'x'.repeat(8 * 1024 * 1024)
    const accessor = new S3Accessor(config)
    let held = 0
    s3.intercept = (req) => {
      if (req.headers.range !== 'bytes=1441792-5636095') return false
      held += 1
      return true
    }
    const source = readStream(accessor, file(0))[Symbol.asyncIterator]()
    let received = 0
    while (received < 1_000_000) {
      const next = await source.next()
      if (next.done === true) break
      received += next.value.byteLength
    }
    await vi.waitFor(() => {
      expect(held).toBe(1)
    })
    await source.return?.(undefined)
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

  it('keeps no connection of a refused read past the close', async () => {
    const accessor = new S3Accessor(config)
    await text(accessor)
    s3.intercept = (_req, res) => {
      res.writeHead(403).end()
      return true
    }
    await expect(text(accessor)).rejects.toThrow()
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
    expect(s3.opened).toBe(1)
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

  it('signs again after an answer whose date cannot be read', async () => {
    const accessor = new S3Accessor(config)
    s3.intercept = (_req, res) => {
      res.setHeader('date', 'not a date')
      return false
    }
    expect(await text(accessor)).toBe(BODY)
    expect(await text(accessor)).toBe(BODY)
    await accessor.close()
    await allClosed()
  })

  it.each([
    ['a read', (at: S3Accessor) => read(at, file(0))],
    ['a streamed read', (at: S3Accessor) => readStream(at, file(0))[Symbol.asyncIterator]().next()],
  ])('closes the connection of %s whose answer cannot be parsed', async (_, run) => {
    s3.body = 'x'.repeat(4 * 1024 * 1024)
    const accessor = new S3Accessor(config)
    s3.intercept = (_req, res) => {
      res.setHeader('last-modified', '2026-01-01T00:00:00Z')
      return false
    }
    for (let at = 0; at < 5; at++) await expect(run(accessor)).rejects.toThrow('date-time')
    await allClosed()
    await accessor.close()
  })

  it.each([
    ['a directory bucket', 'b--use1-az4--x-s3'],
    ['an access point of one', 'ap--use1-az4--xa-s3'],
  ])('shares none to %s', async (_, bucket) => {
    vi.stubEnv('AWS_S3_DISABLE_EXPRESS_SESSION_AUTH', 'true')
    const accessor = new S3Accessor({ ...config, bucket })
    expect(await text(accessor)).toBe(BODY)
    expect(await text(accessor)).toBe(BODY)
    expect(s3.opened).toBe(2)
    await allClosed()
    await accessor.close()
  })

  it('asks a host for agents at every read and pools none of them', async () => {
    const provider = vi.fn<NonNullable<S3Config['httpAgentProvider']>>(() => ({}) as never)
    const accessor = new S3Accessor({ ...config, httpAgentProvider: provider })
    await text(accessor)
    await text(accessor)
    expect(provider).toHaveBeenCalledTimes(2)
    await allClosed()
    await accessor.close()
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

  it.each(['1', '3'])(
    'reads over a new connection when kept ones are reset, with %s attempts',
    async (attempts) => {
      vi.stubEnv('AWS_MAX_ATTEMPTS', attempts)
      const accessor = new S3Accessor(config)
      await Promise.all([0, 1, 2, 3, 4].map((at) => text(accessor, at)))
      let resets = 0
      s3.intercept = (req, _res, kept) => {
        if (!kept) return false
        resets += 1
        req.socket.resetAndDestroy()
        return true
      }
      expect(await text(accessor)).toBe(BODY)
      expect(resets).toBe(1)
      await accessor.close()
      await allClosed()
    },
  )

  it('fails a read once a new connection is reset too', async () => {
    vi.stubEnv('AWS_MAX_ATTEMPTS', '1')
    const accessor = new S3Accessor(config)
    s3.intercept = (req) => {
      req.socket.resetAndDestroy()
      return true
    }
    await expect(text(accessor)).rejects.toThrow()
    expect(s3.methods).toEqual(['GET', 'GET'])
    await accessor.close()
    await allClosed()
  })

  it('asks for credentials on a new connection and does not repeat the request', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirage-s3-'))
    onTestFinished(() => rm(dir, { recursive: true }))
    await writeFile(join(dir, 'token'), 'token')
    const none = join(dir, 'none')
    for (const [name, value] of Object.entries({
      AWS_ACCESS_KEY_ID: undefined,
      AWS_SECRET_ACCESS_KEY: undefined,
      AWS_PROFILE: undefined,
      AWS_CONFIG_FILE: none,
      AWS_SHARED_CREDENTIALS_FILE: none,
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_WEB_IDENTITY_TOKEN_FILE: join(dir, 'token'),
      AWS_ROLE_ARN: 'arn:aws:iam::123456789012:role/reader',
      AWS_ENDPOINT_URL_STS: config.endpoint,
      AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: undefined,
      AWS_MAX_ATTEMPTS: '1',
    })) {
      vi.stubEnv(name, value)
    }
    const bare = { ...config }
    delete bare.accessKeyId
    delete bare.secretAccessKey
    const accessor = new S3Accessor(bare)
    const asked: boolean[] = []
    let reset = false
    s3.intercept = (req, res, kept) => {
      if (req.method !== 'POST') return false
      asked.push(kept)
      if (reset) {
        req.socket.resetAndDestroy()
        return true
      }
      res.setHeader('content-type', 'text/xml')
      res.end(
        '<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials>' +
          '<AccessKeyId>ROLE</AccessKeyId><SecretAccessKey>s</SecretAccessKey>' +
          '<SessionToken>t</SessionToken><Expiration>2999-01-01T00:00:00Z</Expiration>' +
          '</Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>',
      )
      return true
    }
    expect(await text(accessor)).toBe(BODY)
    expect(await text(accessor)).toBe(BODY)
    expect(s3.signers.filter((signer) => signer !== '')).toEqual(['ROLE', 'ROLE'])
    reset = true
    await expect(text(accessor)).rejects.toThrow()
    expect(asked).toEqual([false, false, false])
    await accessor.close()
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
