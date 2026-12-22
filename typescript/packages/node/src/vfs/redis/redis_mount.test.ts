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

import { commandScope } from '@struktoai/mirage-core/cache/index/scope'
import { RedisAccessor } from '@struktoai/mirage-core/accessor/redis'
import { sizeOf } from '@struktoai/mirage-core/core/redis/fs/capacity'
import { eacces } from '@struktoai/mirage-core/errors/fs'
import { MountMode, PathSpec } from '@struktoai/mirage-core/types'
import { VFSConfigError } from '@struktoai/mirage-core/vfs/errors'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Workspace } from '../../workspace.ts'
import { RedisVFS } from './redis.ts'

const REDIS_URL = process.env.REDIS_URL
const skip = REDIS_URL === undefined
const DEC = new TextDecoder()

describe.skipIf(skip)('RedisVFS as mount', () => {
  let ws: Workspace
  let vfs: RedisVFS
  const prefix = `mirage:fs:mount-test:${String(Date.now())}:${Math.random().toString(36).slice(2)}:`

  beforeEach(async () => {
    vfs = new RedisVFS(
      REDIS_URL !== undefined ? { url: REDIS_URL, keyPrefix: prefix } : { keyPrefix: prefix },
    )
    await vfs.store.clear()
    await vfs.store.addDir('/')
    ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  })

  afterEach(async () => {
    await vfs.store.clear()
    await ws.close()
  })

  it('shares a paged scan across fallback branches for one command', async () => {
    for (const dir of ['/a', '/b']) {
      await vfs.store.addDir(dir)
      await vfs.store.setFile(dir + '/file', new Uint8Array([1]))
    }
    const scans = vi.spyOn(vfs.store, 'scanPaths')
    await commandScope(async () => {
      const root = PathSpec.fromStrPath('/')
      expect(await vfs.readTree(root, { limit: 1 })).toBeNull()
      expect((await vfs.readdir(root)).length).toBe(2)
      for (const dir of ['/a', '/b']) {
        expect((await vfs.readTree(PathSpec.fromStrPath(dir), { limit: 1 }))?.has('file')).toBe(
          true,
        )
      }
      expect(scans.mock.calls).toEqual([['/'], ['/']])
    })
    await vfs.store.setFile('/a/new', new Uint8Array([2]))
    const entries = await commandScope(() => vfs.readTree(PathSpec.fromStrPath('/a'), { limit: 2 }))
    expect(entries?.has('new')).toBe(true)
    expect(scans.mock.lastCall).toEqual(['/a/'])
  })

  it('checks inferred directories on a walk but reuses file rows', async () => {
    await vfs.store.setFile('/missing/note', new Uint8Array([1]))
    await vfs.store.addDir('/real')
    await vfs.store.setFile('/real/note', new Uint8Array([1]))
    const rows = await vfs.readdir(PathSpec.fromStrPath('/'))
    expect(rows.map((row) => row.name)).toEqual(['missing', 'real'])
    await expect(vfs.stat(PathSpec.fromStrPath('/missing'))).rejects.toMatchObject({
      code: 'ENOENT',
    })

    const scans = vi.spyOn(vfs.store, 'scanPaths')
    const dirs = await ws.shell('find /data -maxdepth 1 -type d')
    expect(scans.mock.calls).toEqual([['/']])
    expect(dirs.exitCode).toBe(0)
    expect(DEC.decode(dirs.stdout)).toBe('/data\n/data/real\n')
    const stat = vi.spyOn(vfs.store, 'statAt')
    const files = await ws.shell('find /data/real -maxdepth 1 -type f')
    expect(files.exitCode).toBe(0)
    expect(DEC.decode(files.stdout)).toBe('/data/real/note\n')
    expect(stat).not.toHaveBeenCalledWith('/real/note')
  })

  it('prefers a stored directory to a file at the same path', async () => {
    await vfs.store.setFile('/both', new Uint8Array([1]))
    await vfs.store.addDir('/both')
    const root = PathSpec.fromStrPath('/')
    const directory = await vfs.stat(PathSpec.fromStrPath('/both'))

    const scanPaths = vfs.store.scanPaths.bind(vfs.store)
    const scan = vi.spyOn(vfs.store, 'scanPaths').mockImplementation(async function* (prefix) {
      const entries: [string, boolean][] = []
      for await (const entry of scanPaths(prefix)) entries.push(entry)
      yield* entries.reverse()
    })
    expect(await vfs.readdir(root)).toEqual([directory])
    expect(await vfs.readTree(root, { limit: 1 })).toEqual(new Map([['both', directory]]))
    scan.mockRestore()

    // A descendant implies a folder but cannot override a stored file.
    await vfs.store.setFile('/leaf', new Uint8Array([1]))
    await vfs.store.setFile('/leaf/note', new Uint8Array([1]))
    const leaf = await vfs.stat(PathSpec.fromStrPath('/leaf'))
    expect(await vfs.readdir(root)).toEqual([directory, leaf])
    const dirs = await ws.shell('find /data -maxdepth 1 -type d')
    expect(dirs.exitCode).toBe(0)
    expect(DEC.decode(dirs.stdout)).toBe('/data\n/data/both\n')
  })

  it('distinguishes an empty file from a key deleted after scanning', async () => {
    await vfs.store.setFile('/empty', new Uint8Array())
    await vfs.store.setFile('/gone', new Uint8Array([1]))
    const statMany = vfs.store.statMany.bind(vfs.store)
    vi.spyOn(vfs.store, 'statMany').mockImplementationOnce(async (paths) => {
      await vfs.store.delFile('/gone')
      return statMany(paths)
    })

    const result = await ws.shell('rg --max-depth 1 --files /data')
    expect(DEC.decode(result.stdout)).toBe('/data/empty\n')
    expect(result.exitCode).toBe(2)
    expect(DEC.decode(result.stderr)).toContain('/data/gone: No such file or directory')
  })

  it('checks the size of a file replaced after listing', async () => {
    await vfs.store.setFile('/a', new Uint8Array(3))
    const statMany = vfs.store.statMany.bind(vfs.store)
    vi.spyOn(vfs.store, 'statMany').mockImplementationOnce(async (paths) => {
      const previous = await statMany(paths)
      await vfs.store.setFile('/a', new Uint8Array(5))
      return previous
    })
    const result = await ws.shell('find /data -maxdepth 1 -type f -size 5c')
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe('/data/a\n')
  })

  it('retries denied file checks as child stats', async () => {
    await vfs.store.setFile('/a', new Uint8Array([1]))
    const statManyAt = vfs.store.statManyAt.bind(vfs.store)
    vi.spyOn(vfs.store, 'statManyAt').mockImplementation((paths) =>
      paths.includes('/a') ? Promise.reject(eacces('/data/a')) : statManyAt(paths),
    )
    const stat = vi.spyOn(vfs.store, 'statAt')
    const result = await ws.shell('rg --max-depth 1 --files /data')
    expect(stat).toHaveBeenCalledWith('/a')
    expect(result.exitCode).toBe(2)
    expect(DEC.decode(result.stdout)).toBe('')
    expect(DEC.decode(result.stderr)).toContain('/data/a: Permission denied')
  })

  it('tee writes to Redis then cat reads it back', async () => {
    await ws.shell('echo "hello world" | tee /data/hello.txt')
    const result = await ws.shell('cat /data/hello.txt')
    expect(DEC.decode(result.stdout)).toBe('hello world\n')
  })

  it('mkdir + ls show directory listing', async () => {
    await ws.shell('mkdir /data/sub')
    await ws.shell('echo "a" | tee /data/sub/a.txt')
    await ws.shell('echo "b" | tee /data/sub/b.txt')
    const r = await ws.shell('ls /data/sub/')
    expect(DEC.decode(r.stdout).trim().split('\n').sort()).toEqual(['a.txt', 'b.txt'])
  })

  it('persists across workspaces sharing keyPrefix', async () => {
    await ws.shell('echo "persisted" | tee /data/p.txt')
    await ws.close()
    const vfs2 = new RedisVFS(
      REDIS_URL !== undefined ? { url: REDIS_URL, keyPrefix: prefix } : { keyPrefix: prefix },
    )
    const ws2 = new Workspace({ '/data': vfs2 }, { mode: MountMode.WRITE })
    try {
      const r = await ws2.shell('cat /data/p.txt')
      expect(DEC.decode(r.stdout)).toBe('persisted\n')
    } finally {
      await ws2.close()
    }
  })

  it('rm removes a file', async () => {
    await ws.shell('echo "x" | tee /data/x.txt')
    await ws.shell('rm /data/x.txt')
    const ls = await ws.shell('ls /data/')
    expect(DEC.decode(ls.stdout)).not.toContain('x.txt')
  })

  it('glob expansion works via redis readdir', async () => {
    await ws.shell('echo "A" | tee /data/a.txt')
    await ws.shell('echo "B" | tee /data/b.txt')
    await ws.shell('echo "C" | tee /data/c.md')
    const r = await ws.shell('cat /data/*.txt')
    const out = DEC.decode(r.stdout)
    expect(out).toContain('A')
    expect(out).toContain('B')
    expect(out).not.toContain('C')
  })

  it('stat returns metadata for files and dirs', async () => {
    await ws.shell('echo "hi" | tee /data/f.txt')
    const rf = await ws.shell('stat /data/f.txt')
    expect(DEC.decode(rf.stdout)).toContain('Size: 3 ')
    await ws.shell('mkdir /data/d')
    const rd = await ws.shell('stat /data/d')
    expect(DEC.decode(rd.stdout)).toContain('directory')
  })

  it('getState / loadState round-trip', async () => {
    await ws.shell('echo "one" | tee /data/one.txt')
    await ws.shell('mkdir /data/sub')
    await ws.shell('echo "nested" | tee /data/sub/nested.txt')
    const state = await vfs.getState()
    expect(Object.keys(state.files).sort()).toEqual(['/one.txt', '/sub/nested.txt'])
    expect(state.dirs).toContain('/sub')
    expect(state).not.toHaveProperty('needsOverride')
    expect(state).not.toHaveProperty('redactedFields')
    expect(state.config).toEqual({ url: '<REDACTED>', keyPrefix: vfs.keyPrefix })

    await vfs.store.clear()
    await vfs.store.addDir('/')
    await vfs.loadState(state)
    const r = await ws.shell('cat /data/one.txt')
    expect(DEC.decode(r.stdout)).toBe('one\n')
  })
})

describe('RedisVFS capacity', () => {
  it.skipIf(skip)('writes a new file on a capped mount without scanning', async () => {
    const prefix = `mirage:test:cap:${Math.random().toString(36).slice(2)}:`
    const data = new RedisVFS({ url: REDIS_URL ?? '', keyPrefix: prefix, capacity: 10 })
    const ws = new Workspace({ '/r': [data, MountMode.WRITE] })
    try {
      await data.capacity()
      const scan = vi.spyOn(data.store, 'scanFiles')
      try {
        expect((await ws.shell('printf hi > /r/new')).exitCode).toBe(0)
        expect(scan).not.toHaveBeenCalled()
      } finally {
        scan.mockRestore()
      }
    } finally {
      await data.store.clear()
      await ws.close()
    }
  })

  it.skipIf(skip)('measures all files under a real directory', async () => {
    const prefix = `mirage:test:cap:${Math.random().toString(36).slice(2)}:`
    const data = new RedisVFS({ url: REDIS_URL ?? '', keyPrefix: prefix, capacity: 10 })
    try {
      await data.store.addDir('/d')
      await data.store.addDir('/d/e')
      await data.store.setFile('/d/b', new TextEncoder().encode('4567'))
      await data.store.setFile('/d/e/c', new TextEncoder().encode('89'))
      expect(await sizeOf(new RedisAccessor(data.store), PathSpec.fromStrPath('/d'))).toBe(6)
    } finally {
      await data.store.clear()
      await data.close()
    }
  })

  it('refuses a capacity that is not a size', () => {
    expect(() => new RedisVFS({ capacity: '5T' })).toThrow(
      new VFSConfigError('redis: capacity must be a size like 100MB, got "5T"'),
    )
  })

  it.skipIf(skip)('refuses growth and stops parallel writers at the cap', async () => {
    const prefix = `mirage:test:cap:${Math.random().toString(36).slice(2)}:`
    const data = new RedisVFS({ url: REDIS_URL ?? '', keyPrefix: prefix, capacity: 10 })
    const ws = new Workspace({ '/r': [data, MountMode.WRITE] })
    try {
      expect((await ws.shell('printf 1234567 > /r/a')).exitCode).toBe(0)
      expect((await ws.shell('printf 1234 > /r/b')).exitCode).toBe(1)
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => ws.shell(`printf 1 > /r/p${String(i)}`)),
      )
      expect(results.filter((r) => r.exitCode === 0).length).toBe(3)
      expect([data.usage?.used, data.usage?.pending]).toEqual([10, 0])
      expect((await data.capacity()).used).toBe(10)
      expect((await data.getState()).config.capacity).toBe(10)
    } finally {
      await data.store.clear()
      await ws.close()
    }
  })

  // A batch reserves every file before its one transaction: one that fits is
  // counted, and one that would pass the cap refuses whole, its files absent
  // and the count where it was.
  it.skipIf(skip)('counts a batch whole or refuses it whole', async () => {
    const prefix = `mirage:test:cap:${Math.random().toString(36).slice(2)}:`
    const data = new RedisVFS({ url: REDIS_URL ?? '', keyPrefix: prefix, capacity: 10 })
    const enc = (text: string): Uint8Array => new TextEncoder().encode(text)
    try {
      await data.store.addDir('/')
      await data.batchWrite([
        [PathSpec.fromStrPath('/a'), enc('1234')],
        [PathSpec.fromStrPath('/b'), enc('56')],
      ])
      expect([data.usage?.used, data.usage?.pending]).toEqual([6, 0])
      await expect(
        data.batchWrite([
          [PathSpec.fromStrPath('/c'), enc('78')],
          [PathSpec.fromStrPath('/d'), enc('9012')],
        ]),
      ).rejects.toMatchObject({ code: 'EDQUOT' })
      expect(await data.store.getFile('/c')).toBeNull()
      expect(await data.store.getFile('/d')).toBeNull()
      expect([data.usage?.used, data.usage?.pending]).toEqual([6, 0])
    } finally {
      await data.store.clear()
      await data.close()
    }
  })
})
