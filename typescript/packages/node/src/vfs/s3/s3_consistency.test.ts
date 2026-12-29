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
  IndexType,
  type IndexConfig,
  type RedisIndexConfig,
} from '@struktoai/mirage-core/cache/index/config'
import {
  RedisIndexCacheStore,
  type RedisClientLike,
} from '@struktoai/mirage-core/cache/index/redis'
import {
  type ReadSpec,
  DEFAULT_READ_TTL,
  MountMode,
  ReadPolicy,
} from '@struktoai/mirage-core/types'

const FRESH: ReadSpec = { policy: ReadPolicy.FRESH, ttl: DEFAULT_READ_TTL }
const BOUNDED: ReadSpec = { policy: ReadPolicy.BOUNDED, ttl: DEFAULT_READ_TTL }
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { createHash } from 'node:crypto'
import { ManualClock } from '@struktoai/mirage-core/utils/clock'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import { Reconciler } from '@struktoai/mirage-core/workspace/reconcile'
import { Workspace } from '../../workspace.ts'
import type { S3Config } from '@struktoai/mirage-core/vfs/direct/s3'
import { installS3Mock, type S3Mock } from '../../../tests/vfs/s3/mock.ts'
import { S3VFS } from './s3.ts'

const BUCKET = 'cons-bucket'
const CHILD_BUCKET = 'cons-child-bucket'
const ENC = new TextEncoder()
const DEC = new TextDecoder()

function makeConfig(): S3Config {
  return {
    bucket: BUCKET,
    region: 'us-east-1',
    accessKeyId: 'fake',
    secretAccessKey: 'fake',
    forcePathStyle: true,
  }
}

describe('S3 cache consistency (mocked)', () => {
  let mock: S3Mock

  beforeAll(() => {
    mock = installS3Mock()
  })

  beforeEach(() => {
    mock.store.set(BUCKET, 'c.txt', ENC.encode('v1'))
  })

  afterEach(() => {
    for (const b of mock.store.allBuckets()) mock.store.objects(b).clear()
  })

  afterAll(() => {
    mock.restore()
  })

  it.each([
    ['tail -c 2', false, 0, 'de'],
    ['tail -c 2', true, 1, ''],
    ['wc -c', true, 0, '7 /s3/sized.txt\n'],
  ] as const)(
    'only a version-bound seek reuses the first HEAD (%s, changed=%s)',
    async (command, changed, code, expected) => {
      const key = 'sized.txt'
      mock.store.set(BUCKET, key, ENC.encode('abcde'))
      const vfs = new S3VFS(makeConfig())
      const stat = vfs.stat.bind(vfs)
      vi.spyOn(vfs, 'stat').mockImplementationOnce(async (path) => {
        const row = await stat(path)
        if (changed) mock.store.set(BUCKET, key, ENC.encode('abcdefg'))
        return row
      })
      const ws = new Workspace({ '/s3/': vfs })
      try {
        mock.resetCalls()
        const result = await ws.shell(`${command} /s3/${key}`)
        expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([code, expected])
        if (code)
          expect(DEC.decode(result.stderr)).toBe(
            `tail: error reading '/s3/${key}': Input/output error\n`,
          )
        if (!changed) {
          expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
          expect(mock.commandCalls(GetObjectCommand)).toBe(1)
        }
      } finally {
        await ws.close()
      }
    },
  )

  // Twin of tests/core/s3/fs/test_read.py's
  // test_a_cached_copy_answers_a_window_only_of_its_version: a cached copy
  // answers a window held to a version only when it is that version. Once the
  // object is replaced, a window held to the cached copy's ETag still reads
  // the copy, and one held to the new ETag reads the store.
  it('answers a window held to a version from a cached copy only of that version', async () => {
    mock.store.set(BUCKET, 'cached.txt', ENC.encode('first version\n'))
    const ws = new Workspace({ '/s3/': new S3VFS(makeConfig()) }, { cache: {} })
    try {
      expect(DEC.decode(await ws.vfs.read('/s3/cached.txt'))).toBe('first version\n')
      const held = await ws.cache.getVersioned('/s3/cached.txt')
      const version = held?.[1]
      expect(typeof version).toBe('string')
      const newer = ENC.encode('other bytes!\n')
      mock.store.set(BUCKET, 'cached.txt', newer)
      const kept = await ws.dispatch('read', '/s3/cached.txt', [], { offset: 6, size: 7, version })
      expect(DEC.decode(kept as Uint8Array)).toBe('version')
      const now = await ws.dispatch('read', '/s3/cached.txt', [], {
        offset: 6,
        size: 7,
        version: createHash('md5').update(newer).digest('hex'),
      })
      expect(DEC.decode(now as Uint8Array)).toBe('bytes!\n')
    } finally {
      await ws.close()
    }
  })

  for (const type of [IndexType.RAM, IndexType.REDIS]) {
    it
      .skipIf(type === IndexType.REDIS && process.env.REDIS_URL === undefined)
      .each(['shell', 'fs'])(`ALWAYS checks a warm ${type} index via %s`, async (surface) => {
      const index: IndexConfig | RedisIndexConfig =
        type === IndexType.REDIS
          ? {
              type,
              ...(process.env.REDIS_URL === undefined ? {} : { url: process.env.REDIS_URL }),
              keyPrefix: `consistency:${crypto.randomUUID()}:`,
            }
          : { type }
      const ws = new Workspace(
        { '/s3/': new S3VFS(makeConfig()) },
        { cache: {}, mode: MountMode.WRITE, read: FRESH, index },
      )
      const store = ws.mount('/s3/').indexStore
      try {
        expect((await ws.shell('ls /s3/')).exitCode).toBe(0)
        expect((await store.get('/s3/c.txt')).entry).toBeDefined()
        expect(DEC.decode((await ws.shell('cat /s3/c.txt')).stdout)).toBe('v1')
        expect(await ws.cache.exists('/s3/c.txt')).toBe(true)
        mock.store.set(BUCKET, 'c.txt', ENC.encode('v2'))
        if (surface === 'shell') {
          expect(DEC.decode((await ws.shell('cat /s3/c.txt')).stdout)).toBe('v2')
        } else {
          expect(DEC.decode(await ws.vfs.read('/s3/c.txt'))).toBe('v2')
        }
        mock.store.objects(BUCKET).delete('c.txt')
        if (surface === 'shell') {
          const result = await ws.shell('cat /s3/c.txt')
          expect(result.exitCode).toBe(1)
          expect(result.stdout.byteLength).toBe(0)
        } else {
          await expect(ws.vfs.read('/s3/c.txt')).rejects.toMatchObject({ code: 'ENOENT' })
        }
      } finally {
        await store.clear()
        await ws.close()
      }
    })
  }

  it('reports a denied HEAD for a listed file on a zero-TTL walk', async () => {
    const ws = new Workspace(
      { '/s3': new S3VFS(makeConfig()) },
      { index: { type: IndexType.RAM, ttl: 0 } },
    )
    try {
      mock.resetCalls()
      mock.before('HeadObject', () => {
        throw Object.assign(new Error('Access denied'), { name: 'AccessDenied' })
      })
      const result = await ws.shell('find /s3 -maxdepth 1 -type f -size 2c')
      expect(result.exitCode).toBe(1)
      expect(DEC.decode(result.stdout)).toBe('')
      expect(DEC.decode(result.stderr)).toBe("find: '/s3/c.txt': Permission denied\n")
      expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
    } finally {
      mock.clearHooks()
      await ws.close()
    }
  })

  it('checks HEAD when an exact object shares a prefix on a zero-TTL walk', async () => {
    mock.store.set(BUCKET, 'c.txt', ENC.encode('file'))
    mock.store.set(BUCKET, 'c.txt/child', ENC.encode('nested'))
    const ws = new Workspace(
      { '/s3': new S3VFS(makeConfig()) },
      { index: { type: IndexType.RAM, ttl: 0 } },
    )
    try {
      mock.resetCalls()
      const result = await ws.shell('find /s3 -maxdepth 1 -type f -size 4c')
      expect(result.exitCode).toBe(0)
      expect(DEC.decode(result.stderr)).toBe('')
      expect(DEC.decode(result.stdout)).toBe('/s3/c.txt\n')
      expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('writing an object preserves its existing prefix in walks', async () => {
    mock.store.objects(BUCKET).clear()
    mock.store.set(BUCKET, 'a/child', ENC.encode('hello'))
    const ws = new Workspace({ '/s3': new S3VFS(makeConfig()) }, { mode: MountMode.WRITE })
    try {
      expect(await ws.vfs.readdir('/s3')).toEqual(['/s3/a'])
      await ws.vfs.write('/s3/a', ENC.encode('file'))
      expect(mock.store.objects(BUCKET)).toEqual(
        new Map([
          ['a', ENC.encode('file')],
          ['a/child', ENC.encode('hello')],
        ]),
      )
      expect(DEC.decode(await ws.vfs.read('/s3/a/child'))).toBe('hello')
      expect(await ws.dispatch('read_tree', '/s3')).toBeNull()
      for (let pass = 0; pass < 2; pass++) {
        const result = await ws.shell('find /s3 -type f')
        expect(result.exitCode).toBe(0)
        expect(DEC.decode(result.stderr)).toBe('')
        expect(DEC.decode(result.stdout)).toBe('/s3/a/child\n')
      }
    } finally {
      await ws.close()
    }
  })

  it.skipIf(process.env.REDIS_URL === undefined)(
    'write settlement preserves a peer fresh listing',
    async () => {
      const keyPrefix = `s3-refill:${crypto.randomUUID()}:`
      const indexConfig: RedisIndexConfig = {
        type: IndexType.REDIS,
        ...(process.env.REDIS_URL === undefined ? {} : { url: process.env.REDIS_URL }),
        keyPrefix,
      }
      const writer = new Workspace(
        { '/s3': new S3VFS(makeConfig()) },
        { mode: MountMode.WRITE, index: indexConfig },
      )
      const peer = new Workspace(
        { '/s3': new S3VFS(makeConfig()) },
        { mode: MountMode.WRITE, read: FRESH, index: indexConfig },
      )
      const backend = new S3Client({ region: 'us-east-1' })
      const index = writer.mount('/s3').indexStore
      if (!(index instanceof RedisIndexCacheStore)) throw new Error('expected Redis index')
      const client = await (index as unknown as { client: () => Promise<RedisClientLike> }).client()
      const multi = client.multi.bind(client)
      const newer = ENC.encode('newer-value')
      const fingerprint = createHash('md5').update(newer).digest('hex')
      let refilled = false
      const spy = vi.spyOn(client, 'multi').mockImplementation(() => {
        const transaction = multi()
        const evaluate = transaction.eval.bind(transaction)
        let publishesWrite = false
        transaction.eval = (script, options) => {
          if (
            options.keys[0] === `${keyPrefix}mirage:idx:directory:/s3` &&
            options.arguments[0] === `${keyPrefix}mirage:idx:entry:/s3/c.txt`
          )
            publishesWrite = true
          return evaluate(script, options)
        }
        const exec = transaction.exec.bind(transaction)
        transaction.exec = async () => {
          if (publishesWrite && !refilled) {
            refilled = true
            expect(DEC.decode(mock.store.get(BUCKET, 'c.txt'))).toBe('old')
            await backend.send(new PutObjectCommand({ Bucket: BUCKET, Key: 'c.txt', Body: newer }))
            const before = mock.commandCalls(ListObjectsV2Command)
            expect(await peer.vfs.readdir('/s3')).toEqual(['/s3/c.txt'])
            expect(mock.commandCalls(ListObjectsV2Command)).toBeGreaterThan(before)
            expect(await peer.vfs.stat('/s3/c.txt')).toMatchObject({
              size: newer.byteLength,
            })
          }
          return exec()
        }
        return transaction
      })
      try {
        await writer.vfs.readdir('/s3')
        await writer.vfs.write('/s3/c.txt', ENC.encode('old'))
        expect(refilled).toBe(true)
        const current = await writer.vfs.stat('/s3/c.txt')
        expect(current.size).toBe(newer.byteLength)
        expect([null, fingerprint]).toContain(current.fingerprint)
      } finally {
        spy.mockRestore()
        backend.destroy()
        await index.clear()
        await writer.close()
        await peer.close()
      }
    },
  )

  it.skipIf(process.env.REDIS_URL === undefined).each([50, 1000])(
    'batches a warm long listing of %i rows',
    async (rows) => {
      for (let n = 0; n < rows; n++) {
        mock.store.set(BUCKET, `d/${String(n).padStart(2, '0')}.txt`, ENC.encode('x'))
      }
      const ws = new Workspace(
        { '/s3': new S3VFS(makeConfig()) },
        {
          mode: MountMode.WRITE,
          index: {
            type: IndexType.REDIS,
            ...(process.env.REDIS_URL === undefined ? {} : { url: process.env.REDIS_URL }),
            keyPrefix: `s3-listing:${crypto.randomUUID()}:`,
          },
        },
      )
      const index = ws.mount('/s3').indexStore
      if (!(index instanceof RedisIndexCacheStore)) throw new Error('expected Redis index')
      const client = await (index as unknown as { client: () => Promise<RedisClientLike> }).client()
      try {
        const cold = await ws.shell('ls -l /s3/d')
        expect(cold.exitCode).toBe(0)
        const listed = DEC.decode(cold.stdout)
        const mGet = vi.spyOn(client, 'mGet')
        const get = vi.spyOn(client, 'get')
        const warm = await ws.shell('ls -l /s3/d')
        expect(DEC.decode(warm.stdout)).toBe(listed)
        expect(mGet.mock.calls.length + get.mock.calls.length).toBeLessThanOrEqual(
          Math.ceil(rows / 256) + 4,
        )
        mGet.mockRestore()
        get.mockRestore()
        const made = await ws.shell('mkdir -p /s3/m/a/b && ls /s3/m/a')
        expect([made.exitCode, DEC.decode(made.stdout)]).toEqual([0, 'b\n'])
        const teed = await ws.shell('ls -l /s3/d | tee /s3/d/out')
        expect(DEC.decode(teed.stdout)).toBe(listed)
        expect(DEC.decode((await ws.shell('ls /s3/d')).stdout)).toContain('out\n')
      } finally {
        await index.clear()
        await ws.close()
      }
    },
  )

  it('fresh re-list keeps the deletion baseline after stat', async () => {
    mock.store.set(BUCKET, 'sub/a', ENC.encode('a'))
    mock.store.set(BUCKET, 'sub/b', ENC.encode('b'))
    const ws = new Workspace({ '/s3': new S3VFS(makeConfig()) }, { cache: {}, read: FRESH })
    try {
      for (const command of ['ls /s3/sub', 'cat /s3/sub/a', 'ls /s3']) {
        expect((await ws.shell(command)).exitCode).toBe(0)
      }
      await ws.namespace.setAttrs('/s3/sub/a', { mode: 0o600 })
      expect(await ws.cache.exists('/s3/sub/a')).toBe(true)
      mock.store.objects(BUCKET).delete('sub/a')
      expect(DEC.decode((await ws.shell('ls /s3/sub')).stdout)).toBe('b\n')
      expect(await ws.cache.exists('/s3/sub/a')).toBe(false)
      expect(ws.namespace.metaFor('/s3/sub/a')).toBeNull()
    } finally {
      await ws.close()
    }
  })

  it('fresh revalidates a walk and a glob, not just a named operand', async () => {
    // The second entry point, the one every shell read uses. A recursive walk and
    // a glob never named their files as operands, so the registry's
    // pre-command reconcile never saw them. Warming has to go through
    // `cat`: `grep -r` fills no file cache of its own, so warming with it
    // would leave the cache empty and this would pass either way.
    mock.store.set(BUCKET, 'walk/a.txt', ENC.encode('v1\n'))
    mock.store.set(BUCKET, 'walk/b.txt', ENC.encode('v1\n'))
    const ws = new Workspace(
      { '/s3/': new S3VFS(makeConfig()) },
      { mode: MountMode.WRITE, read: FRESH },
    )
    try {
      await ws.shell('cat /s3/walk/a.txt')
      await ws.shell('cat /s3/walk/b.txt')
      mock.store.set(BUCKET, 'walk/b.txt', ENC.encode('v2\n'))
      expect(DEC.decode((await ws.shell('grep -r v /s3/walk/')).stdout)).toBe(
        '/s3/walk/a.txt:v1\n/s3/walk/b.txt:v2\n',
      )
      expect(DEC.decode((await ws.shell('cat /s3/walk/*.txt')).stdout)).toBe('v1\nv2\n')
    } finally {
      await ws.close()
    }
  })

  it('a walk costs one backend stat per file', async () => {
    // Zero without the gate: the walk never revalidated at all. This is the
    // assertion that distinguishes this PR from base, where the named-operand
    // cost does not.
    //
    // Three, not two: the two files plus the directory operand's own stat.
    // The python twin walks the mount root instead, where there is no
    // operand to stat, so its number is 2 for the same two files -- verified
    // that both languages cost 3 for this same subdirectory shape.
    mock.store.set(BUCKET, 'cost/a.txt', ENC.encode('v1\n'))
    mock.store.set(BUCKET, 'cost/b.txt', ENC.encode('v1\n'))
    const ws = new Workspace(
      { '/s3/': new S3VFS(makeConfig()) },
      { cache: {}, mode: MountMode.WRITE, read: FRESH },
    )
    try {
      await ws.shell('cat /s3/cost/a.txt')
      await ws.shell('cat /s3/cost/b.txt')
      mock.resetCalls()
      expect((await ws.shell('grep -r v /s3/cost/')).exitCode).toBe(0)
      expect(mock.commandCalls(HeadObjectCommand)).toBe(3)
      expect(mock.commandCalls(GetObjectCommand)).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('a fan-out revalidates a descendant mount', async () => {
    // The fan-out calls mount.runCommand per leg, bypassing the registry's
    // pre-command reconcile entirely, so before the gate a descendant
    // mount's cached bytes were never revalidated at all.
    mock.store.set(BUCKET, 'p.txt', ENC.encode('v1\n'))
    mock.store.set(CHILD_BUCKET, 'c.txt', ENC.encode('v1\n'))
    const ws = new Workspace(
      {
        '/x/': new S3VFS(makeConfig()),
        '/x/y/': new S3VFS({ ...makeConfig(), bucket: CHILD_BUCKET }),
      },
      { mode: MountMode.WRITE, read: FRESH },
    )
    try {
      await ws.shell('cat /x/p.txt')
      await ws.shell('cat /x/y/c.txt')
      mock.store.set(BUCKET, 'p.txt', ENC.encode('v2\n'))
      mock.store.set(CHILD_BUCKET, 'c.txt', ENC.encode('v2\n'))
      const out = DEC.decode((await ws.shell('grep -r v /x/')).stdout)
      expect(out).toContain('/x/p.txt:v2')
      expect(out).toContain('/x/y/c.txt:v2')
    } finally {
      await ws.close()
    }
  })

  // #1101 Design §2: a read policy belongs to the mount. After an out-of-band
  // change, one line over a fresh and a bounded mount must print v2 and v1,
  // and only the fresh leg may reach the backend. The python twin in
  // test_fingerprint_spike.py says what each parameter tells apart.
  const SHAPES = {
    siblings: ['/a', '/b', 'grep -r v /a/ /b/'],
    nested: ['/x', '/x/y', 'grep -r v /x/'],
  } as const
  const GRID = Object.keys(SHAPES).flatMap((shape) =>
    (['first', 'second'] as const).flatMap((freshSide) =>
      [ReadPolicy.FRESH, ReadPolicy.BOUNDED].map(
        (fallback) => [shape as keyof typeof SHAPES, freshSide, fallback] as const,
      ),
    ),
  )
  it.each(GRID)(
    'one line serves each mount under its own policy (%s, fresh %s, default %s)',
    async (shape, freshSide, fallback) => {
      const [first, second, line] = SHAPES[shape]
      const [fresh, bounded] = freshSide === 'first' ? [first, second] : [second, first]
      mock.store.set('fresh-bkt', 'f.txt', ENC.encode('v1\n'))
      mock.store.set('bounded-bkt', 'f.txt', ENC.encode('v1\n'))
      const freshVfs = new S3VFS({ ...makeConfig(), bucket: 'fresh-bkt' })
      const boundedVfs = new S3VFS({ ...makeConfig(), bucket: 'bounded-bkt' })
      const mount = (vfs: S3VFS, read: ReadSpec): Mount =>
        read.policy === fallback
          ? new Mount(vfs, { mode: MountMode.WRITE })
          : new Mount(vfs, { mode: MountMode.WRITE, read })
      const ws = new Workspace(
        {
          [`${fresh}/`]: mount(freshVfs, FRESH),
          [`${bounded}/`]: mount(boundedVfs, { policy: ReadPolicy.BOUNDED, ttl: 900 }),
        },
        { cache: {}, mode: MountMode.WRITE, read: { policy: fallback, ttl: DEFAULT_READ_TTL } },
      )
      try {
        await ws.shell(`ls ${first}/ ${second}/`)
        await ws.shell(`cat ${first}/f.txt`)
        await ws.shell(`cat ${second}/f.txt`)
        mock.store.set('fresh-bkt', 'f.txt', ENC.encode('v2\n'))
        mock.store.set('bounded-bkt', 'f.txt', ENC.encode('v2\n'))
        mock.resetCalls()
        const mark = ws.records.length
        const result = await ws.shell(line)
        const version = (prefix: string): string => (prefix === fresh ? 'v2' : 'v1')
        expect(result.exitCode).toBe(0)
        expect(DEC.decode(result.stdout)).toBe(
          `${first}/f.txt:${version(first)}\n${second}/f.txt:${version(second)}\n`,
        )
        const sends = (Bucket: string): number[] => [
          mock.commandCalls(ListObjectsV2Command, { Bucket }),
          mock.commandCalls(HeadObjectCommand, { Bucket }),
          mock.commandCalls(GetObjectCommand, { Bucket }),
        ]
        // Any send here means the fresh mount's policy reached the bounded one.
        expect(sends('bounded-bkt')).toEqual([0, 0, 0])
        // The fresh leg re-lists its folder once (Task 1.2: fresh checks
        // listings too), pays its gate probe and one refetch; a missing HEAD
        // means it was served without a check.
        expect(sends('fresh-bkt')).toEqual([1, 1, 1])
        expect(
          ws.records
            .slice(mark)
            .filter((r) => !r.isCache)
            .map((r) => [r.op, r.path]),
        ).toEqual([['read', `${fresh}/f.txt`]])
        mock.resetCalls()
        const single = await ws.shell(`cat ${bounded}/f.txt`)
        expect(DEC.decode(single.stdout)).toBe('v1\n')
        // v2 or any send here means the operand probe read another policy.
        expect([...sends('fresh-bkt'), ...sends('bounded-bkt')]).toEqual([0, 0, 0, 0, 0, 0])
      } finally {
        await ws.close()
      }
    },
  )

  it('a snapshot-false mount still serves a verified cache', async () => {
    // The supportsSnapshot short-circuit is gone and must stay gone: it
    // dropped every cached copy on a mount declaring the flag false without
    // probing, though this mount's stat and read tokens are both the ETag.
    // Restoring it turns GetObject from 0 to 1, so the GET is the assertion
    // that matters; the stat count moves for unrelated reasons.
    class SnapshotFalseS3 extends S3VFS {
      override readonly supportsSnapshot: boolean = false
    }
    const ws = new Workspace(
      { '/s3/': new SnapshotFalseS3(makeConfig()) },
      { cache: {}, mode: MountMode.WRITE, read: FRESH },
    )
    try {
      await ws.shell('cat /s3/c.txt')
      mock.resetCalls()
      expect(DEC.decode((await ws.shell('cat /s3/c.txt')).stdout)).toBe('v1')
      expect(mock.commandCalls(GetObjectCommand)).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['-1av', 0, 2, '/s3/a:\n.\n..\nx\n\n/s3/b:\n.\n..\ny\n'],
    ['-1a --sort=width', 0, 2, '/s3/a:\n.\nx\n..\n\n/s3/b:\n.\ny\n..\n'],
    ['-1d', 2, 2, '/s3/a\n/s3/b\n'],
    ['-1', 2, 0, '/s3/a\n/s3/b\n'],
  ] as const)('ls %s avoids speculative file probes', async (flags, heads, listings, output) => {
    mock.store.set(BUCKET, listings ? 'a/x' : 'a', ENC.encode('x'))
    mock.store.set(BUCKET, listings ? 'b/y' : 'b', ENC.encode('y'))
    const ws = new Workspace({ '/s3/': new S3VFS(makeConfig()) }, { mode: MountMode.READ })
    try {
      mock.resetCalls()
      const result = await ws.shell(`ls ${flags} /s3/a /s3/b`)
      expect([DEC.decode(result.stdout), result.exitCode, DEC.decode(result.stderr)]).toEqual([
        output,
        0,
        '',
      ])
      expect(mock.commandCalls(HeadObjectCommand)).toBe(heads)
      expect(mock.commandCalls(ListObjectsV2Command)).toBe(listings)
      expect(mock.commandCalls(GetObjectCommand)).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['head -c 3 /s3/log', false, 'abc', 'bytes=0-2'],
    ['head -n 1 --bytes=4 /s3/log', false, 'abc\n', 'bytes=0-3'],
    ['head -c 3 -n 1 -z /s3/log', false, 'abc\ndef\n', 'bytes=0-65535'],
    ['head -c -2 /s3/log', false, 'abc\nde', 'bytes=0-65535'],
    ['head -c 8 /s3/log', false, 'abc\ndef\n', 'bytes=0-65535'],
    ['head -c 64 /s3/log', true, 'abc\ndef\n'.repeat(8), 'bytes=0-63'],
    ['cat /s3/log | head -c 64', true, 'abc\ndef\n'.repeat(8), 'bytes=0-65535'],
    ['cat /s3/log | head', true, 'abc\ndef\n'.repeat(5), 'bytes=0-65535'],
  ] as const)('%s requests only the selected prefix', async (command, large, expected, range) => {
    const data = large ? 'abc\ndef\n'.repeat(8) + 'x'.repeat(128 * 1024) : 'abc\ndef\n'
    mock.store.set(BUCKET, 'log', ENC.encode(data))
    const ws = new Workspace({ '/s3/': new S3VFS(makeConfig()) }, { mode: MountMode.READ })
    try {
      mock.resetCalls()
      const result = await ws.shell(command)
      expect([DEC.decode(result.stdout), result.exitCode, DEC.decode(result.stderr)]).toEqual([
        expected,
        0,
        '',
      ])
      expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
      expect(mock.commandCalls(ListObjectsV2Command)).toBe(0)
      expect(mock.commandCalls(GetObjectCommand)).toBe(1)
      expect(mock.commandCalls(GetObjectCommand, { Range: range })).toBe(1)
      // A partial read must never become the file in the read cache.
      expect(DEC.decode((await ws.shell('cat /s3/log')).stdout)).toBe(data)
    } finally {
      await ws.close()
    }
  })

  for (const cached of [false, true]) {
    it.each([
      ['head -c 0', 0, 0, []],
      ['head -c 4096', 0, 4096, ['bytes=0-4095']],
      ['head -c 1048577', 0, 1048577, ['bytes=0-1048575', 'bytes=1048576-1048576']],
      ['tail -c 4096', -4096, undefined, ['bytes=1048577-1052672']],
    ] as const)(
      `%s reads only the requested bytes (cache=${String(cached)})`,
      async (command, start, end, windows) => {
        const data = 'x'.repeat(1 << 20) + '!' + 'z'.repeat(4096)
        mock.store.set(BUCKET, 'log', ENC.encode(data))
        const ws = new Workspace({ '/s3/': new S3VFS(makeConfig()) }, cached ? { cache: {} } : {})
        try {
          mock.resetCalls()
          const result = await ws.shell(`${command} /s3/log`)
          expect(DEC.decode(result.stdout)).toBe(data.slice(start, end))
          expect(result.exitCode).toBe(0)
          expect(DEC.decode(result.stderr)).toBe('')
          expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
          expect(mock.commandCalls(ListObjectsV2Command)).toBe(0)
          expect(mock.commandCalls(GetObjectCommand)).toBe(windows.length)
          for (const range of windows) {
            expect(mock.commandCalls(GetObjectCommand, { Range: range })).toBe(1)
          }
          expect(await ws.cache.exists('/s3/log')).toBe(false)
          expect(DEC.decode((await ws.shell('cat /s3/log')).stdout)).toBe(data)
          expect(await ws.cache.exists('/s3/log')).toBe(cached)
        } finally {
          await ws.close()
        }
      },
    )
  }

  it.each([BOUNDED, FRESH])(
    'head does not pin a warm read to an older listing ($policy)',
    async (read) => {
      mock.store.set(BUCKET, 'log', ENC.encode('listed'))
      const mount = new Mount(new S3VFS(makeConfig()), { mode: MountMode.READ, read })
      const ws = new Workspace({ '/s3/': mount }, { cache: {} })
      try {
        expect((await ws.shell('ls -l /s3')).exitCode).toBe(0)
        mock.store.set(BUCKET, 'log', ENC.encode('cached'))
        expect(DEC.decode((await ws.shell('cat /s3/log')).stdout)).toBe('cached')
        expect(await ws.cache.exists('/s3/log')).toBe(true)
        mock.store.set(BUCKET, 'log', ENC.encode('latest'))
        mock.resetCalls()
        const result = await ws.shell('head -c 3 /s3/log')
        const fresh = read.policy === ReadPolicy.FRESH
        expect(DEC.decode(result.stdout)).toBe(fresh ? 'lat' : 'cac')
        expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([0, ''])
        expect(mock.commandCalls(HeadObjectCommand)).toBe(Number(fresh))
        expect(mock.commandCalls(GetObjectCommand)).toBe(Number(fresh))
      } finally {
        await ws.close()
      }
    },
  )

  it.each(['/s3/log', '/s3/./log'])(
    'head reuses one probe for repeated operands with %s',
    async (second) => {
      mock.store.set(BUCKET, 'log', ENC.encode('a'.repeat(100)))
      const ws = new Workspace({ '/s3/': new S3VFS(makeConfig()) })
      try {
        expect((await ws.shell('ls -l /s3')).exitCode).toBe(0)
        mock.resetCalls()
        mock.before('HeadObject', () => undefined)
        mock.before('HeadObject', () => {
          mock.store.set(BUCKET, 'log', ENC.encode('b'.repeat(25)))
        })
        const result = await ws.shell('head -q -c 50 /s3/log ' + second)
        expect(DEC.decode(result.stdout)).toBe('a'.repeat(100))
        expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([0, ''])
        expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
        expect(mock.commandCalls(GetObjectCommand)).toBe(2)
        expect(mock.commandCalls(GetObjectCommand, { Range: 'bytes=0-49' })).toBe(2)
      } finally {
        mock.clearHooks()
        await ws.close()
      }
    },
  )

  it.each([false, true])(
    'head never combines different versions (stale listing=%s)',
    async (staleListing) => {
      const first = 'a'.repeat(1 << 20)
      const ws = new Workspace({ '/s3/': new S3VFS(makeConfig()) }, { cache: {} })
      try {
        if (staleListing) {
          mock.store.set(BUCKET, 'log', ENC.encode('old'))
          expect((await ws.shell('ls -l /s3')).exitCode).toBe(0)
        }
        mock.store.set(BUCKET, 'log', ENC.encode(first + 'bb'))
        mock.resetCalls()
        mock.before('GetObject', () => undefined)
        mock.before('GetObject', () => {
          mock.store.set(BUCKET, 'log', ENC.encode('z'.repeat(first.length + 2)))
        })
        const result = await ws.shell('head -c 1048577 /s3/log')
        expect(DEC.decode(result.stdout)).toBe(first)
        expect(result.exitCode).toBe(1)
        expect(DEC.decode(result.stderr)).toContain('/s3/log')
        expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
        expect(mock.commandCalls(GetObjectCommand)).toBe(2)
        expect(await ws.cache.exists('/s3/log')).toBe(false)
      } finally {
        mock.clearHooks()
        await ws.close()
      }
    },
  )

  it.each([
    ['tail -n +1', 'hello'],
    ['tail -c +2', 'ello'],
    ['tail -c 3', 'llo'],
    ['tail -z -n 1', 'hello'],
  ] as const)('%s uses one HEAD even for a version-bound seek', async (command, expected) => {
    mock.store.set(BUCKET, 'log', ENC.encode('hello'))
    const ws = new Workspace({ '/s3/': new S3VFS(makeConfig()) }, { mode: MountMode.READ })
    try {
      mock.resetCalls()
      const result = await ws.shell(`${command} /s3/log`)
      expect([DEC.decode(result.stdout), result.exitCode, DEC.decode(result.stderr)]).toEqual([
        expected,
        0,
        '',
      ])
      expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
    } finally {
      await ws.close()
    }
  })

  // Twin of test_s3_tac_reads_the_lines_added_since_the_listing: a listing's
  // row can be older than the object, so tac checks a listed length against
  // a fresh stat before it reads where the engine asks.
  it('tac reads the lines added since the listing', async () => {
    mock.store.set(BUCKET, 'd/f', ENC.encode('1\n2\n'))
    const ws = new Workspace({ '/s3/': new S3VFS(makeConfig()) }, { mode: MountMode.READ })
    try {
      expect((await ws.shell('ls -l /s3/d')).exitCode).toBe(0)
      mock.store.set(BUCKET, 'd/f', ENC.encode('1\n2\n3\n'))
      expect(DEC.decode((await ws.shell('tac /s3/d/f')).stdout)).toBe('3\n2\n1\n')
    } finally {
      await ws.close()
    }
  })

  // Twin of test_s3_redirected_reads_take_the_length_the_object_has_now: wc
  // and tail seek the file a `<` opened by its length, which the redirect
  // checks against a fresh stat.
  it('redirected reads take the length the object has now', async () => {
    mock.store.set(BUCKET, 'd/f', ENC.encode('1\n2\n'))
    const ws = new Workspace({ '/s3/': new S3VFS(makeConfig()) }, { mode: MountMode.READ })
    try {
      expect((await ws.shell('ls -l /s3/d')).exitCode).toBe(0)
      mock.store.set(BUCKET, 'd/f', ENC.encode('1\n2\n3\n'))
      const io = await ws.shell('wc -c < /s3/d/f; tail -n 1 < /s3/d/f')
      expect(DEC.decode(io.stdout)).toBe('6\n3\n')
    } finally {
      await ws.close()
    }
  })

  // Twin of test_s3_find_reads_a_pruning_walk_a_level_at_a_time: entering one
  // folder lists it alone, never a sibling the walk prunes, so a match found
  // first quits before the pruned folder is listed at all.
  it('find reads a pruning walk a level at a time', async () => {
    for (let n = 0; n < 500; n += 1) {
      mock.store.set(BUCKET, `z/${String(n).padStart(3, '0')}`, ENC.encode('x'))
    }
    mock.store.set(BUCKET, 'a/hit', ENC.encode('h'))
    mock.pageSize = 100
    const ws = new Workspace({ '/s3/': new S3VFS(makeConfig()) }, { mode: MountMode.READ })
    try {
      const listings = mock.commandCalls(ListObjectsV2Command)
      const io = await ws.shell('find /s3 -name z -prune -o -name hit -print -quit')
      expect(DEC.decode(io.stdout)).toBe('/s3/a/hit\n')
      expect(mock.commandCalls(ListObjectsV2Command) - listings).toBe(2)
    } finally {
      mock.pageSize = null
      await ws.close()
    }
  })

  // Twin of test_s3_find_lists_no_pruned_folder: on a mount no limit caps,
  // find walks folder by folder, as a streamed walk of the whole tree would
  // list every object under the folder before the names past it.
  it('find lists no pruned folder', async () => {
    for (let n = 0; n < 500; n += 1) {
      mock.store.set(BUCKET, `a/${String(n).padStart(3, '0')}`, ENC.encode('x'))
    }
    mock.store.set(BUCKET, 'z', ENC.encode('z'))
    mock.pageSize = 100
    const vfs = new S3VFS(makeConfig())
    vfs.walkLimit = -1
    const ws = new Workspace({ '/s3/': vfs }, { mode: MountMode.READ })
    try {
      const listings = mock.commandCalls(ListObjectsV2Command)
      const io = await ws.shell('find /s3 -name a -prune -o -print')
      expect(DEC.decode(io.stdout)).toBe('/s3\n/s3/c.txt\n/s3/z\n')
      expect(mock.commandCalls(ListObjectsV2Command) - listings).toBe(1)
    } finally {
      mock.pageSize = null
      await ws.close()
    }
  })

  // Twin of test_s3_find_lists_no_sibling_sharing_the_folder_name: a walk of
  // one folder lists that folder's keys alone. A sibling whose name begins
  // with the folder's (docs-old beside docs) is a different folder, so none
  // of its keys are listed, whether the walk reads the subtree whole or
  // streams it.
  for (const [label, walkLimit] of [
    ['bounded', null],
    ['streamed', -1],
  ] as const) {
    it(`find lists no sibling sharing the folder name (${label})`, async () => {
      for (let n = 0; n < 250; n += 1) {
        mock.store.set(BUCKET, `docs/${String(n).padStart(3, '0')}`, ENC.encode('x'))
      }
      for (let n = 0; n < 1000; n += 1) {
        mock.store.set(BUCKET, `docs-old/${String(n).padStart(4, '0')}`, ENC.encode('x'))
      }
      mock.pageSize = 100
      const vfs = new S3VFS(makeConfig())
      if (walkLimit !== null) vfs.walkLimit = walkLimit
      const ws = new Workspace({ '/s3/': vfs }, { mode: MountMode.READ })
      try {
        const listings = mock.commandCalls(ListObjectsV2Command)
        const io = await ws.shell('find /s3/docs -type f | wc -l')
        expect(DEC.decode(io.stdout).trim()).toBe('250')
        expect(mock.commandCalls(ListObjectsV2Command) - listings).toBe(4)
      } finally {
        mock.pageSize = null
        await ws.close()
      }
    })
  }

  it('a tokenless entry costs one extra GET, then carries the ETag', async () => {
    // The measured price of storing no token instead of a fabricated md5.
    // On s3 the ETag of a simple unencrypted PUT *is* md5(content), so the
    // old fallback was a valid validator there -- the one backend where it
    // was. An entry that reaches the cache with no token can no longer
    // claim freshness, so the next read under `fresh` refetches once; after
    // that it carries the backend's own ETag and the read after it is
    // served from cache. The python twin is in test_fingerprint_spike.py.
    const ws = new Workspace(
      { '/s3/': new S3VFS(makeConfig()) },
      { cache: {}, mode: MountMode.WRITE, read: FRESH },
    )
    try {
      // The bytes land in the cache carrying no token, which is exactly
      // what the md5 default used to paper over.
      await ws.cache.set('/s3/c.txt', ENC.encode('v1'))
      expect(await ws.cache.isFresh('/s3/c.txt', 'anything')).toBe(false)
      mock.resetCalls()
      expect(DEC.decode((await ws.shell('cat /s3/c.txt')).stdout)).toBe('v1')
      expect(mock.commandCalls(GetObjectCommand)).toBe(1)
      mock.resetCalls()
      expect(DEC.decode((await ws.shell('cat /s3/c.txt')).stdout)).toBe('v1')
      expect(mock.commandCalls(GetObjectCommand)).toBe(0)
      // No assertion here about *which* token the refetch stamped: this
      // mock builds its ETag as md5(content) with an empty suffix, so the
      // backend's token and a fabricated md5 are the same string and the
      // claim cannot be tested on this fixture. It is pinned where the
      // suffix makes the two distinguishable -- write_fingerprint.test.ts.
    } finally {
      await ws.close()
    }
  })

  it('a key named like its mount is served from cache on the second read', async () => {
    // The cache matches the read record's path, so `/m/a.txt` would refetch.
    mock.store.set(BUCKET, 'm/a.txt', ENC.encode('v1'))
    const ws = new Workspace(
      { '/m': new S3VFS(makeConfig()) },
      { cache: {}, mode: MountMode.WRITE, read: FRESH },
    )
    try {
      mock.resetCalls()
      expect(DEC.decode((await ws.shell('cat /m/m/a.txt')).stdout)).toBe('v1')
      expect(DEC.decode((await ws.shell('cat /m/m/a.txt')).stdout)).toBe('v1')
      expect(mock.commandCalls(GetObjectCommand)).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('a warm read costs one probe', async () => {
    // A warm `cat` is one stat: the operand probe. cat's own operand stat
    // and the gate both reuse its answer for the rest of the command, so a
    // count cannot tell the gate on from off here; the gate's own reach -- the
    // reads routing never sees -- is pinned by 'fresh revalidates a walk and a
    // glob, not just a named operand'. Counting starts after the warm-up,
    // because a cold+warm total is the same either way.
    const ws = new Workspace(
      { '/s3/': new S3VFS(makeConfig()) },
      { cache: {}, mode: MountMode.WRITE, read: FRESH },
    )
    try {
      await ws.shell('cat /s3/c.txt')
      mock.resetCalls()
      expect(DEC.decode((await ws.shell('cat /s3/c.txt')).stdout)).toBe('v1')
      expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
      expect(mock.commandCalls(GetObjectCommand)).toBe(0)
    } finally {
      await ws.close()
    }
  })

  // s3 and gridfs register their own stat rather than the generic's, so they
  // get the probe answer only if the override's adapter carries it: one HEAD,
  // the operand probe, where it cost two. The answer is served below every
  // guard: a trailing slash still refuses, and `nope/..` -- a directory only
  // the walk guard proves missing -- still answers ENOENT, as GNU does.
  for (const [line, code, out, err] of [
    ['stat -c %s /s3/c.txt', 0, '2\n', ''],
    ['stat /s3/c.txt/', 1, '', 'Not a directory'],
    ['stat -c %s /s3/nope/../c.txt', 1, '', 'No such file or directory'],
  ] as const) {
    it(`a warm keyed-store stat reuses the probe: ${line}`, async () => {
      const ws = new Workspace(
        { '/s3/': new S3VFS(makeConfig()) },
        { mode: MountMode.WRITE, read: FRESH },
      )
      try {
        await ws.shell('cat /s3/c.txt')
        mock.resetCalls()
        const result = await ws.shell(line)
        expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([code, out])
        expect(DEC.decode(result.stderr)).toContain(err)
        if (code === 0) expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
      } finally {
        await ws.close()
      }
    })
  }

  it('bounded keeps serving the cached bytes after an out-of-band change', async () => {
    const ws = new Workspace(
      { '/s3/': new S3VFS(makeConfig()) },
      { cache: {}, mode: MountMode.WRITE, read: BOUNDED },
    )
    const first = await ws.shell('cat /s3/c.txt')
    expect(DEC.decode(first.stdout)).toBe('v1')
    mock.store.set(BUCKET, 'c.txt', ENC.encode('v2'))
    mock.resetCalls()
    const second = await ws.shell('cat /s3/c.txt')
    expect(DEC.decode(second.stdout)).toBe('v1')
    // One HEAD, and it is the operand's own stat, not a revalidation --
    // `cat` stats what it is given whatever the policy. No GET is the
    // half that matters: the bytes came from the cache. Serving 'v1'
    // alone would also be what a revalidation that fetched and compared
    // produced, so the count is what distinguishes them.
    expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
    expect(mock.commandCalls(GetObjectCommand)).toBe(0)
    await ws.close()
  })
  it('a walk under bounded costs no per-file stat', async () => {
    // The other side of 'a walk costs one backend stat per file'. The
    // same shape under `fresh` is 3: the directory operand's own stat
    // plus one per file. Under `bounded` only the operand's stat is
    // paid, so the two per-file revalidations are exactly what the
    // policy buys -- which is a claim only a call count can make.
    mock.store.set(BUCKET, 'bcost/a.txt', ENC.encode('v1\n'))
    mock.store.set(BUCKET, 'bcost/b.txt', ENC.encode('v1\n'))
    const ws = new Workspace(
      { '/s3/': new S3VFS(makeConfig()) },
      { cache: {}, mode: MountMode.WRITE, read: BOUNDED },
    )
    try {
      await ws.shell('cat /s3/bcost/a.txt')
      await ws.shell('cat /s3/bcost/b.txt')
      mock.resetCalls()
      expect((await ws.shell('grep -r v /s3/bcost/')).exitCode).toBe(0)
      expect(mock.commandCalls(HeadObjectCommand)).toBe(1)
      expect(mock.commandCalls(GetObjectCommand)).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('keeps text content metadata after tee and touch', async () => {
    const ws = new Workspace({ '/s3': new S3VFS(makeConfig()) }, { mode: MountMode.WRITE })
    try {
      const result = await ws.shell('tee /s3/c.txt <<< x; touch /s3/c.txt; stat /s3/c.txt')
      expect(result.exitCode).toBe(0)
      expect(DEC.decode(result.stdout)).toMatch(/File: .*c\.txt\n {2}Size: 2 /)
      expect(DEC.decode(result.stdout)).toContain('regular file')
      expect(await ws.stat('/s3/c.txt')).toMatchObject({ content: 'text' })
    } finally {
      await ws.close()
    }
  })

  it('an operand probe failure never takes the line', async () => {
    // reconcileRead probes a warm named operand at the command's first lookup of it, before any
    // handler exists. If that probe threw, the whole line would fail --
    // later `;` stages included -- with no operand named. It is best-effort
    // instead: the entry is dropped and the command reads the backend
    // itself, so `ls` lists, `cat` prints current bytes, and the stage
    // after the `;` still runs.
    const ws = new Workspace(
      { '/s3/': new S3VFS(makeConfig()) },
      { cache: {}, mode: MountMode.WRITE, read: FRESH },
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await ws.shell('cat /s3/c.txt')
      vi.spyOn(
        Reconciler.prototype as unknown as { probe: () => Promise<never> },
        'probe',
      ).mockRejectedValue(new TypeError('probe bug'))
      const ls = await ws.shell('ls -l /s3/c.txt; echo survived')
      expect(ls.exitCode).toBe(0)
      expect(DEC.decode(ls.stdout).endsWith('/s3/c.txt\nsurvived\n')).toBe(true)
      const cat = await ws.shell('cat /s3/c.txt; echo survived')
      expect(cat.exitCode).toBe(0)
      expect(DEC.decode(cat.stdout)).toBe('v1survived\n')
      expect(warn.mock.calls.length > 0).toBe(true)
    } finally {
      vi.restoreAllMocks()
      await ws.close()
    }
  })

  it('a metadata command reconciles its operand', async () => {
    // `ls` reads no bytes, so the cache gate never fires for it. Routing is
    // the one entry point a metadata command has to backend truth and must keep
    // probing there. The stat count cannot show it any more: ls's own operand
    // stat serves the operand probe's answer, so a warm `ls -l` is the probe
    // plus ls's readdir check of its operand, and with routing dark it is
    // ls's stat plus that same check -- two either way. What only the routing
    // probe does is evict a copy the backend replaced, so that is what this
    // pins.
    const ws = new Workspace(
      { '/s3/': new S3VFS(makeConfig()) },
      { cache: {}, mode: MountMode.WRITE, read: FRESH },
    )
    try {
      await ws.shell('cat /s3/c.txt')
      mock.resetCalls()
      expect((await ws.shell('ls -l /s3/c.txt')).exitCode).toBe(0)
      expect(await ws.cache.exists('/s3/c.txt')).toBe(true)
      mock.store.set(BUCKET, 'c.txt', ENC.encode('v2'))
      expect((await ws.shell('ls -l /s3/c.txt')).exitCode).toBe(0)
      expect(await ws.cache.exists('/s3/c.txt')).toBe(false)
      expect(mock.commandCalls(HeadObjectCommand)).toBe(4)
    } finally {
      await ws.close()
    }
  })
})

describe('S3 listing lifetime: workspace index ttl meets the mount ttl', () => {
  let mock: S3Mock
  let clock: ManualClock

  beforeAll(() => {
    mock = installS3Mock()
  })

  beforeEach(() => {
    clock = new ManualClock(Date.UTC(2026, 0, 1) / 1000)
    mock.store.set(BUCKET, 'lt/a.txt', ENC.encode('a'))
  })

  afterEach(() => {
    for (const b of mock.store.allBuckets()) mock.store.objects(b).clear()
  })

  afterAll(() => {
    mock.restore()
  })

  function ws(indexTtl: number, mountTtl: number): Workspace {
    return new Workspace(
      {
        '/s3/': new Mount(new S3VFS(makeConfig()), {
          mode: MountMode.WRITE,
          read: { policy: ReadPolicy.BOUNDED, ttl: mountTtl },
        }),
      },
      { cache: {}, index: { type: IndexType.RAM, ttl: indexTtl }, clock },
    )
  }

  async function ls(w: Workspace): Promise<string> {
    const result = await w.shell('ls /s3/lt/')
    expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([0, ''])
    return DEC.decode(result.stdout)
  }

  it('caps a day-long index at a two-second mount', async () => {
    const w = ws(86400, 2)
    try {
      expect(await ls(w)).toBe('a.txt\n')
      mock.store.set(BUCKET, 'lt/b.txt', ENC.encode('b'))
      // A warm `ls` still pays one LIST: the operand's own directory probe.
      mock.resetCalls()
      expect(await ls(w)).toBe('a.txt\n')
      const warm = mock.commandCalls(ListObjectsV2Command)
      mock.resetCalls()
      clock.advance(1)
      expect(await ls(w)).toBe('a.txt\n')
      expect(mock.commandCalls(ListObjectsV2Command)).toBe(warm)
      mock.resetCalls()
      clock.advance(2)
      expect(await ls(w)).toBe('a.txt\nb.txt\n')
      expect(mock.commandCalls(ListObjectsV2Command)).toBe(warm + 1)
    } finally {
      await w.close()
    }
  })

  it('keeps a shorter workspace index lifetime under a longer mount ttl', async () => {
    const w = ws(5, 600)
    try {
      expect(await ls(w)).toBe('a.txt\n')
      mock.store.set(BUCKET, 'lt/b.txt', ENC.encode('b'))
      clock.advance(6)
      expect(await ls(w)).toBe('a.txt\nb.txt\n')
    } finally {
      await w.close()
    }
  })
})
