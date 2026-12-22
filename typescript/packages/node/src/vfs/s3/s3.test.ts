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

import { copy as copyCore } from '@struktoai/mirage-core/core/s3/fs/copy'
import { exists as existsCore } from '@struktoai/mirage-core/core/s3/fs/exists'
import { readTree as readTreeCore } from '@struktoai/mirage-core/core/s3/fs/readdir'
import { rmR as rmRCore } from '@struktoai/mirage-core/core/s3/fs/rm'
import { ops } from '@struktoai/mirage-core/test-utils'
import { type FileStat, PathSpec } from '@struktoai/mirage-core/types'
import { writeConditions } from '@struktoai/mirage-core/workspace/mount/write_policy'
import { mountKey } from '@struktoai/mirage-core/utils/key_prefix'
import { compareCodePoints } from '@struktoai/mirage-core/utils/sort'
import { HttpProxyAgent } from 'http-proxy-agent'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { S3VFS } from './s3.ts'
import type { S3Config } from '@struktoai/mirage-core/vfs/direct/s3'
import { installS3Mock, type S3Mock } from '../../../tests/vfs/s3/mock.ts'
import { s3Vfs } from '../../../tests/test-utils.ts'

// S3 tests run against an in-memory mock of the AWS SDK v3 S3Client (via
// aws-sdk-client-mock). No external service required.
const bucket = `mirage-s3-test-${String(Date.now())}`
const config: S3Config = {
  bucket,
  region: 'us-east-1',
  accessKeyId: 'test',
  secretAccessKey: 'test',
  forcePathStyle: true,
}

function mkPath(virtual: string, prefix = ''): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, prefix) })
}

const DEC = new TextDecoder()
const ENC = new TextEncoder()

// Port of tests/workspace/test_snapshot.py::test_no_real_creds_in_tar_bytes.
// Runs without S3 — pure in-memory check that getState() + snapshot encoding
// never leaks real credentials in the serialized bytes.
describe('S3VFS credential redaction', () => {
  it('getState() redacts accessKeyId/secretAccessKey/sessionToken', async () => {
    const leaky: S3Config = {
      bucket: 'b',
      region: 'us-east-1',
      accessKeyId: 'AKIA-OBVIOUS-LEAK',
      secretAccessKey: 'SECRET-OBVIOUS-LEAK',
      sessionToken: 'TOKEN-OBVIOUS-LEAK',
    }
    const res = new S3VFS(leaky)
    const state = await res.getState()
    expect(state.config.accessKeyId).toBe('<REDACTED>')
    expect(state.config.secretAccessKey).toBe('<REDACTED>')
    expect(state.config.sessionToken).toBe('<REDACTED>')
    const serialized = JSON.stringify(state)
    expect(serialized).not.toContain('AKIA-OBVIOUS-LEAK')
    expect(serialized).not.toContain('SECRET-OBVIOUS-LEAK')
    expect(serialized).not.toContain('TOKEN-OBVIOUS-LEAK')
    expect(serialized).toContain('<REDACTED>')
  })

  it('configures proxy agents and redacts proxy credentials', async () => {
    const res = new S3VFS({
      bucket: 'b',
      proxy: 'http://proxy-user:proxy-secret@localhost:8080',
      timeout: 5,
    })
    const provider = res.accessor.config.httpAgentProvider
    expect(provider).toBeTypeOf('function')
    const agents = await provider?.()
    expect(agents?.httpAgent).toBeInstanceOf(HttpProxyAgent)
    expect(agents?.httpsAgent).toBeInstanceOf(HttpsProxyAgent)
    const serialized = JSON.stringify(await res.getState())
    expect(serialized).not.toContain('proxy-user')
    expect(serialized).not.toContain('proxy-secret')
    expect(serialized).toContain('<REDACTED>')
  })

  it('hands out fresh agents per call so a per-op destroy() cannot cross ops', async () => {
    const res = new S3VFS({ bucket: 'b', proxy: 'http://localhost:8080' })
    const first = await res.accessor.config.httpAgentProvider?.()
    const second = await res.accessor.config.httpAgentProvider?.()
    expect(first?.httpAgent).not.toBe(second?.httpAgent)
    expect(first?.httpsAgent).not.toBe(second?.httpsAgent)
  })

  it('treats an empty proxy as disabled', () => {
    const res = new S3VFS({ bucket: 'b', proxy: '' })
    expect(res.accessor.config.httpAgentProvider).toBeUndefined()
  })
})

describe('S3VFS (mocked integration)', () => {
  let vfs: S3VFS
  let mock: S3Mock

  beforeAll(() => {
    mock = installS3Mock()
    vfs = new S3VFS(config)
  })

  afterEach(() => {
    // Clear stored objects between tests so writes don't leak.
    for (const b of mock.store.allBuckets()) {
      const objs = mock.store.objects(b)
      objs.clear()
    }
  })

  afterAll(() => {
    mock.restore()
  })

  describe('writes', () => {
    it('write + read round-trips', async () => {
      const p = mkPath('/hello.txt')
      await ops(vfs).write(p, ENC.encode('hello world'))
      const bytes = await ops(vfs).read(p)
      expect(DEC.decode(bytes)).toBe('hello world')
    })

    it('copy duplicates the object under a new key', async () => {
      const src = mkPath('/copy_src.txt')
      const dst = mkPath('/copy_dst.txt')
      await ops(vfs).write(src, ENC.encode('src data'))
      await copyCore(vfs.accessor, src, dst)
      expect(DEC.decode(await ops(vfs).read(dst))).toBe('src data')
      // Source still there.
      expect(DEC.decode(await ops(vfs).read(src))).toBe('src data')
    })

    it('rename moves the object', async () => {
      const src = mkPath('/rename_src.txt')
      const dst = mkPath('/rename_dst.txt')
      await ops(vfs).write(src, ENC.encode('moving'))
      await ops(vfs).rename(src, dst)
      expect(DEC.decode(await ops(vfs).read(dst))).toBe('moving')
      expect(await existsCore(vfs.accessor, src)).toBe(false)
    })

    it('unlink removes a single object', async () => {
      const p = mkPath('/unlink.txt')
      await ops(vfs).write(p, ENC.encode('doomed'))
      expect(await existsCore(vfs.accessor, p)).toBe(true)
      await ops(vfs).unlink(p)
      expect(await existsCore(vfs.accessor, p)).toBe(false)
    })

    it('truncate zero-pads to the requested length', async () => {
      const p = mkPath('/truncate.txt')
      await ops(vfs).write(p, ENC.encode('abcdef'))
      await ops(vfs).truncate(p, 3)
      expect(DEC.decode(await ops(vfs).read(p))).toBe('abc')
      await ops(vfs).truncate(p, 5)
      const bytes = await ops(vfs).read(p)
      expect(bytes.byteLength).toBe(5)
      expect(DEC.decode(bytes.subarray(0, 3))).toBe('abc')
      expect(bytes[3]).toBe(0)
      expect(bytes[4]).toBe(0)
    })
  })

  describe('reads', () => {
    it('readdir returns full paths for immediate children', async () => {
      await ops(vfs).write(mkPath('/rd/a.txt'), ENC.encode('a'))
      await ops(vfs).write(mkPath('/rd/b.txt'), ENC.encode('b'))
      await ops(vfs).write(mkPath('/rd/sub/c.txt'), ENC.encode('c'))
      const entries = await ops(vfs).readdir(mkPath('/rd/'))
      expect(entries.sort()).toEqual(['/rd/a.txt', '/rd/b.txt', '/rd/sub'])
    })

    it('stat returns size + ETag fingerprint', async () => {
      const p = mkPath('/stat.txt')
      await ops(vfs).write(p, ENC.encode('sized'))
      const s = await ops(vfs).stat(p)
      expect(s.size).toBe(5)
      expect(typeof s.fingerprint).toBe('string')
      expect((s.fingerprint ?? '').length).toBeGreaterThan(0)
    })

    it('stat treats a trailing-slash path as a directory probe', async () => {
      // Some S3-compatible backends (notably MinIO) don't allow a file at
      // `hint` and a prefix `hint/...` to coexist — the second write silently
      // overwrites the namespace. Real AWS S3 does allow it. For portability
      // we exercise only the directory-probe branch here; the file branch is
      // covered by the other stat tests.
      await ops(vfs).write(mkPath('/hintdir/child'), ENC.encode('inside'))
      const dirStat = await ops(vfs).stat(mkPath('/hintdir/'))
      expect(dirStat.type).toBe('directory')
    })

    it('exists returns false for missing keys', async () => {
      expect(await existsCore(vfs.accessor, mkPath('/does/not/exist.txt'))).toBe(false)
    })
  })

  describe('recursive', () => {
    it('reads the tree under a prefix in one listing', async () => {
      await ops(vfs).write(mkPath('/du/a'), ENC.encode('x'.repeat(10)))
      await ops(vfs).write(mkPath('/du/sub/b'), ENC.encode('y'.repeat(20)))
      const found = await readTreeCore(vfs.accessor, mkPath('/du/'))
      expect(
        [...(found ?? new Map<string, FileStat>()).entries()]
          .sort(([a], [b]) => compareCodePoints(a, b))
          .map(([k, st]) => [k, st.type, st.size]),
      ).toEqual([
        ['', 'directory', null],
        ['a', 'file', 10],
        ['sub', 'directory', null],
        ['sub/b', 'file', 20],
      ])
    })

    it('rmR deletes every object under the prefix', async () => {
      await ops(vfs).write(mkPath('/rmr/x.txt'), ENC.encode('x'))
      await ops(vfs).write(mkPath('/rmr/sub/y.txt'), ENC.encode('y'))
      await rmRCore(vfs.accessor, mkPath('/rmr/'))
      expect(await existsCore(vfs.accessor, mkPath('/rmr/x.txt'))).toBe(false)
      expect(await existsCore(vfs.accessor, mkPath('/rmr/sub/y.txt'))).toBe(false)
    })
  })
})

describe('an s3 mount judged on its declared endpoint', () => {
  const names = ['AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_S3', 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS']
  function clearEndpointEnv(): void {
    for (const n of names) vi.stubEnv(n, undefined)
  }
  afterEach(() => {
    vi.unstubAllEnvs()
  })
  const AWS = ['copy', 'delete', 'put']
  const MINIO = ['put']

  it.each([
    ['the S3 variable', { AWS_ENDPOINT_URL_S3: 'http://minio.local:9000' }, MINIO],
    ['the global variable', { AWS_ENDPOINT_URL: 'http://minio.local:9000' }, MINIO],
    [
      'an empty S3 variable falls through',
      { AWS_ENDPOINT_URL_S3: '', AWS_ENDPOINT_URL: 'http://minio.local:9000' },
      MINIO,
    ],
    [
      'the ignore flag',
      {
        AWS_ENDPOINT_URL_S3: 'http://minio.local:9000',
        AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
      },
      AWS,
    ],
    ['nothing configured', {}, AWS],
  ] as const)('%s', (_name, env, expected) => {
    // The declared endpoint, else the env as it was when the mount was built.
    clearEndpointEnv()
    for (const [n, v] of Object.entries(env)) vi.stubEnv(n, v)
    const vfs = s3Vfs()
    clearEndpointEnv()
    expect([...writeConditions(vfs)].sort()).toEqual(expected)
  })

  it('judges the endpoint its client uses', () => {
    // One declared at build pins the client; without one, a later env one is judged.
    clearEndpointEnv()
    vi.stubEnv('AWS_ENDPOINT_URL', 'http://minio.local:9000')
    const pinned = s3Vfs()
    vi.stubEnv('AWS_ENDPOINT_URL', undefined)
    const plain = s3Vfs()
    expect([pinned.config.endpoint, pinned.accessor.config.endpoint]).toEqual([
      undefined,
      'http://minio.local:9000',
    ])
    expect([...writeConditions(pinned)].sort()).toEqual(MINIO)
    expect([...writeConditions(plain)].sort()).toEqual(AWS)
    vi.stubEnv('AWS_ENDPOINT_URL', 'http://minio.local:9000')
    expect([...writeConditions(plain)].sort()).toEqual(MINIO)
  })
})
