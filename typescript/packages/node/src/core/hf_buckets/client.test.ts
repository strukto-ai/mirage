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
import { HF_ENDPOINT } from '@struktoai/mirage-core/vfs/hf_buckets/config'
import { HfBucketsClient } from './client.ts'

describe('HfBucketsClient', () => {
  it('builds minimal operator options for a public bucket', () => {
    const client = new HfBucketsClient({ bucket: 'ns/store' })
    expect(client.operatorOptions()).toEqual({
      repo_type: 'bucket',
      repo_id: 'ns/store',
    })
  })

  it('includes token, endpoint and root when configured', () => {
    const client = new HfBucketsClient({
      bucket: 'ns/store',
      token: 'hf_tok',
      endpoint: 'https://hub.example.com',
      keyPrefix: 'sub/dir',
    })
    expect(client.operatorOptions()).toEqual({
      repo_type: 'bucket',
      repo_id: 'ns/store',
      token: 'hf_tok',
      endpoint: 'https://hub.example.com',
      root: '/sub/dir/',
    })
  })

  it('uses bucket as repo id and normalizes the root', () => {
    const client = new HfBucketsClient({ bucket: 'ns/store', keyPrefix: '/lead/trail/' })
    expect(client.operatorOptions()).toEqual({
      repo_type: 'bucket',
      repo_id: 'ns/store',
      root: '/lead/trail/',
    })
    // A root-spelled prefix is no prefix, so no root, as in python.
    const root = new HfBucketsClient({ bucket: 'ns/store', keyPrefix: '/' })
    expect(root.operatorOptions()).toEqual({ repo_type: 'bucket', repo_id: 'ns/store' })
  })

  it('exposes python-parity bucket uris', () => {
    expect(new HfBucketsClient({ bucket: 'a/b' }).bucketUri).toBe('hf://buckets/a/b')
  })

  it("waits python's 30 seconds without progress unless configured", () => {
    expect(new HfBucketsClient({ bucket: 'a/b' }).account.config.timeout).toBeUndefined()
    expect(new HfBucketsClient({ bucket: 'a/b', timeout: 5 }).account.config.timeout).toBe(5)
  })

  it('reaches the Hub at the default endpoint unless one is configured', () => {
    // A partial override: the endpoint is the only field that changes.
    const plain = new HfBucketsClient({ bucket: 'ns/store', token: 't' })
    expect([plain.endpoint, plain.account.token]).toEqual([HF_ENDPOINT, 't'])
    const custom = new HfBucketsClient({ bucket: 'ns/store', endpoint: 'http://x' })
    expect([custom.endpoint, custom.account.token]).toEqual(['http://x', undefined])
  })

  it('applies the key prefix to a bucket path once', () => {
    // A directly built client gets keyPrefix unnormalised; the VFS is not
    // there to strip it.
    const client = new HfBucketsClient({ bucket: 'ns/store', keyPrefix: '/lead/trail/' })
    expect(client.bucketPath('a.txt')).toBe('lead/trail/a.txt')
    expect(client.bucketPath('/sub/a.txt')).toBe('lead/trail/sub/a.txt')
    expect(new HfBucketsClient({ bucket: 'ns/store' }).bucketPath('/a.txt')).toBe('a.txt')
    // opendal normalizes its root's empty segments away and the Hub matches
    // paths exactly, so the direct calls have to agree with the listing.
    expect(
      new HfBucketsClient({ bucket: 'ns/store', keyPrefix: 'a//b' }).bucketPath('/x.txt'),
    ).toBe('a/b/x.txt')
    expect(new HfBucketsClient({ bucket: 'ns/store', keyPrefix: '/' }).bucketPath('/x.txt')).toBe(
      'x.txt',
    )
  })

  it('builds a real opendal operator lazily and caches it', async () => {
    const client = new HfBucketsClient({ bucket: 'ns/store' })
    const op = await client.operator()
    expect(op).toBe(await client.operator())
    expect(typeof op.read).toBe('function')
  })

  it('lets go of its operator as it closes', async () => {
    const client = new HfBucketsClient({ bucket: 'ns/store' })
    const op = await client.operator()
    await client.close()
    expect(await client.operator()).not.toBe(op)
  })
})
