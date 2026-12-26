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

import { ops } from '@struktoai/mirage-core/test-utils'
import { PathSpec } from '@struktoai/mirage-core/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MountEntry } from '@struktoai/mirage-core/workspace/mount/mount'
import { HfBucketsVFS } from '../hf_buckets/hf_buckets.ts'
import { HfDatasetsVFS } from '@struktoai/mirage-core/vfs/hf_datasets/hf_datasets'

// No find or du op: the Hub's listing is recursive, so one paged fetch is
// the whole tree and the generic walk over it costs no requests. A native op
// would buy a constant factor and cost a second implementation of the same
// traversal.
const OPS = ['read', 'readdir', 'stat']

// The mount is read-only, so the byte-mutation functions are absent exactly
// as they are from python's. The dispatcher, which a shell command bypasses,
// answers `dispatch('write', ...)` and the FUSE adapter, so asserting the
// absence here is what keeps the two channels agreeing. A Hub write belongs
// to the `hf` CLI rather than to a POSIX write.
const ABSENT_OPS = ['write', 'create', 'append', 'unlink', 'mkdir', 'rmdir', 'rename', 'truncate']

function treePage(rows: unknown[]): Response {
  return new Response(JSON.stringify(rows), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('HfDatasetsVFS', () => {
  it('exposes the python-parity op table and flags', () => {
    const vfs = new HfDatasetsVFS({ repoId: 'ns/dataset' })
    const mount = new MountEntry({ prefix: '/', vfs })
    for (const op of OPS) expect(mount.answers(op)).toBe(true)
    for (const op of ABSENT_OPS) expect(mount.answers(op)).toBe(false)
    expect(vfs.name).toBe('hf_datasets')
    expect(vfs.cachesReads).toBe(true)
    expect(vfs.supportsSnapshot).toBe(true)
    for (const fn of ['rename', 'copy', 'truncate', 'rmdir', 'mkdir', 'unlink']) {
      expect(vfs.supports(fn)).toBe(false)
    }
  })

  it('redacts the token in state', async () => {
    const vfs = new HfDatasetsVFS({ repoId: 'ns/dataset', token: 'hf_tok' })
    const state = await vfs.getState()
    expect(state.type).toBe('hf_datasets')
    expect(state.config.token).toBe('<REDACTED>')
    expect(state.config.repoId).toBe('ns/dataset')
  })

  it('rejects a repo id the Hub cannot read, and only that', () => {
    // A BARE name is legal: the Hub resolves it against whoever the token
    // belongs to, and `hf repo create widget` then `hf download widget` is what
    // the real CLI produces. What is refused is a shape with no reading at all.
    for (const bad of ['a/b/c', 'ns/', '/name', '']) {
      expect(() => new HfDatasetsVFS({ repoId: bad })).toThrow(/namespace\/name/)
    }
    expect(new HfDatasetsVFS({ repoId: 'widget' }).config.repoId).toBe('widget')
  })

  it('addresses both tree and file requests under the datasets segment', async () => {
    const vfs = new HfDatasetsVFS({ repoId: 'ns/dataset' })
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        urls.push(url)
        if (url.includes('/api/datasets/')) {
          return Promise.resolve(
            treePage([{ type: 'file', oid: 'abc', size: 2, path: 'config.json' }]),
          )
        }
        return Promise.resolve(new Response('{}', { status: 200 }))
      }),
    )
    const data = await ops(vfs).read(PathSpec.fromStrPath('/config.json'))
    expect(new TextDecoder().decode(data)).toBe('{}')
    expect(urls.some((u) => u.includes('/api/datasets/ns/dataset/tree/main'))).toBe(true)
    expect(urls.some((u) => u.includes('/datasets/ns/dataset/resolve/main/config.json'))).toBe(true)
  })

  it('reports the LFS object size, never the pointer size', async () => {
    const vfs = new HfDatasetsVFS({ repoId: 'ns/dataset' })
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          treePage([
            {
              type: 'file',
              oid: 'abc',
              size: 4798702184,
              path: 'train.parquet',
              lfs: { oid: 'sha', size: 4798702184, pointerSize: 135 },
            },
          ]),
        ),
      ),
    )
    const stat = await ops(vfs).stat(PathSpec.fromStrPath('/train.parquet'))
    expect(stat.size).toBe(4798702184)
    expect(stat.extra.lfs_oid).toBe('sha')
  })
})

describe('HfBucketsVFS', () => {
  it('uses the bucket field and normalizes keyPrefix', () => {
    const vfs = new HfBucketsVFS({ bucket: 'ns/store', keyPrefix: '/lead/' })
    expect(vfs.name).toBe('hf_buckets')
    expect(vfs.config.keyPrefix).toBe('lead/')
    expect(vfs.client.bucketUri).toBe('hf://buckets/ns/store')
  })
})
