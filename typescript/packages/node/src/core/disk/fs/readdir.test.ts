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

import * as fs from 'node:fs'
import { mkdir, readdir as fsReaddir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IndexType } from '@struktoai/mirage-core/cache/index/config'
import type { DiskAccessor } from '../../../accessor/disk.ts'
import {
  type DirListing,
  FileStat,
  FileType,
  LINK_TARGET_KEY,
  MetadataFields,
  PathSpec,
} from '@struktoai/mirage-core/types'
import { configureLogging } from '@struktoai/mirage-core/utils/log'
import { mountKey } from '@struktoai/mirage-core/utils/key_prefix'
import { spec, tmpRoot } from '../../../../tests/test-utils.ts'
import { DiskVFS } from '../../../vfs/disk/disk.ts'
import { Workspace } from '../../../workspace.ts'
import { readdir } from './readdir.ts'
import * as diskStats from './stat.ts'

vi.mock('node:fs', { spy: true })
vi.mock('node:fs/promises', { spy: true })

let root: string
let accessor: DiskAccessor
let cleanup: () => void

beforeEach(() => {
  ;({ root, accessor, cleanup } = tmpRoot('mirage-core-disk-readdir-'))
})
afterEach(() => {
  vi.mocked(fs.lstat).mockReset()
  vi.mocked(fsReaddir).mockClear()
  cleanup()
})

function paths(listing: DirListing, virtual: string): string[] {
  const base = virtual.replace(/\/+$/, '')
  return listing.entries.map((row) => `${base}/${row.name}`)
}

function holdChildStats(count: number, submissionError?: Error) {
  const captured = fs.lstatSync(root, { bigint: true })
  let loaded = (): void => undefined
  let settled = false
  const submitted = new Promise<void>((resolve) => {
    loaded = resolve
  })
  const active = new Map<number, (error: NodeJS.ErrnoException) => void>()
  vi.mocked(fs.lstat).mockImplementation((_host, _options, callback) => {
    const index = vi.mocked(fs.lstat).mock.calls.length - 1
    if (index === count && submissionError !== undefined) throw submissionError
    active.set(index, (error) => {
      expect(settled).toBe(false)
      active.delete(index)
      callback(error, captured)
    })
    if (active.size === count) loaded()
  })
  const listing = readdir(accessor, spec('/')).finally(() => {
    settled = true
  })
  return { active, listing, submitted, settled: () => settled }
}

describe('core/disk/fs/readdir', () => {
  it('lists the children sorted', async () => {
    await writeFile(join(root, 'b'), '')
    await writeFile(join(root, 'a'), '')
    expect(paths(await readdir(accessor, spec('/')), '/')).toEqual(['/a', '/b'])
  })

  it('keeps the first observed error and drains admitted rows before rejecting', async () => {
    for (let i = 0; i < 65; i++) await writeFile(join(root, String(i)), '')
    const batch = holdChildStats(32)
    const first = new Error('later-index stat failed first')
    const second = new Error('earlier-index stat failed second')
    const vanished = Object.assign(new Error('vanished child'), { code: 'ENOENT' })
    const rejected = expect(batch.listing).rejects.toBe(first)
    await batch.submitted
    expect(fs.lstat).toHaveBeenCalledTimes(32)

    batch.active.get(31)?.(first)
    batch.active.get(0)?.(second)
    batch.active.get(1)?.(vanished)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(fs.lstat).toHaveBeenCalledTimes(32)
    expect(batch.settled()).toBe(false)
    expect(batch.active.size).toBe(29)

    for (const release of batch.active.values()) release(second)
    await rejected
    expect(batch.active.size).toBe(0)
    expect(fs.lstat).toHaveBeenCalledTimes(32)

    vi.mocked(fs.lstat).mockReset()
    expect((await readdir(accessor, spec('/'))).entries).toHaveLength(65)
  })

  it('drains admitted rows after a throwing debug sink', async () => {
    for (const name of ['a', 'b']) await writeFile(join(root, name), '')
    const batch = holdChildStats(2)
    await batch.submitted
    const failure = new Error('log failed')
    const previous = configureLogging({})
    const rejected = expect(batch.listing).rejects.toBe(failure)
    try {
      configureLogging({
        level: 'debug',
        levels: {},
        sink: {
          ...previous.sink,
          debug() {
            throw failure
          },
        },
      })
      batch.active.get(0)?.(Object.assign(new Error('vanished'), { code: 'ENOENT' }))
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(batch.settled()).toBe(false)
    } finally {
      configureLogging(previous)
      batch.active.get(1)?.(new Error('late failure'))
    }
    await rejected
  })

  it('drains previous submissions when lstat throws synchronously', async () => {
    for (const name of ['a', 'b', 'c', 'd']) await writeFile(join(root, name), '')
    const failure = new Error('could not submit stat')
    const batch = holdChildStats(2, failure)
    const rejected = expect(batch.listing).rejects.toBe(failure)
    await batch.submitted
    expect(fs.lstat).toHaveBeenCalledTimes(3)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(batch.settled()).toBe(false)

    for (const release of batch.active.values()) release(new Error('late failure'))
    await rejected
    expect(batch.active.size).toBe(0)
    expect(fs.lstat).toHaveBeenCalledTimes(3)
  })

  it('returns an empty listing when all children disappear before stat', async () => {
    for (const name of ['a', 'b', 'c']) await writeFile(join(root, name), '')
    const batch = holdChildStats(3)
    await batch.submitted
    const vanished = Object.assign(new Error('vanished child'), { code: 'ENOENT' })
    for (const release of batch.active.values()) release(vanished)
    expect((await batch.listing).entries).toEqual([])
    expect(batch.active.size).toBe(0)
    expect(fs.lstat).toHaveBeenCalledTimes(3)
  })

  it('classifies a replacement using its captured stat and applies link visibility', async () => {
    const name = join(root, 'a')
    await writeFile(name, '')
    const real = await vi.importActual<typeof fs>('node:fs')
    vi.mocked(fs.lstat).mockImplementationOnce((host, options, callback) => {
      fs.unlinkSync(name)
      fs.symlinkSync('../outside', name)
      real.lstat(host, options, callback)
    })
    expect((await readdir(accessor, spec('/'))).entries).toEqual([])
    expect(fs.lstat).toHaveBeenCalledTimes(1)
  })

  it('keeps a workspace usable after aborting a shell listing during a stat', async () => {
    await writeFile(join(root, 'item'), '')
    const ws = new Workspace({ '/data': new DiskVFS({ root }) })
    const controller = new AbortController()
    const real = await vi.importActual<typeof fs>('node:fs')
    let entered = (): void => undefined
    const submitted = new Promise<void>((resolve) => {
      entered = resolve
    })
    let resume = (): void => undefined
    vi.mocked(fs.lstat).mockImplementationOnce((host, options, callback) => {
      resume = () => {
        resume = (): void => undefined
        real.lstat(host, options, callback)
      }
      entered()
    })
    try {
      const listing = ws.shell('ls /data', { signal: controller.signal })
      const interrupted = expect(listing).rejects.toMatchObject({ name: 'AbortError' })
      await submitted
      controller.abort()
      resume()
      await interrupted
      expect((await ws.shell('ls /data')).stdoutText).toBe('item\n')
    } finally {
      controller.abort()
      resume()
      await ws.close()
    }
  })

  it.each([0, 60])('scans child folders for link counts only when needed (ttl %i)', async (ttl) => {
    const child = join(root, 'child')
    await mkdir(join(child, 'nested'), { recursive: true })
    await writeFile(join(root, 'file'), '')
    const disk = new DiskVFS({ root })
    const ws = new Workspace({ '/work': disk }, { index: { type: IndexType.RAM, ttl } })
    const links = process.platform === 'linux' ? fs.statSync(child).nlink : 3
    const scanned = () => vi.mocked(fsReaddir).mock.calls.some(([path]) => path === child)
    try {
      for (const line of ['find /work -maxdepth 1 -type f', 'rg --files --max-depth 1 /work']) {
        const result = await ws.shell(line)
        expect([result.exitCode, result.stdoutText]).toEqual([0, '/work/file\n'])
        expect(scanned()).toBe(ttl > 0 && process.platform !== 'linux')
      }
      if (ttl === 0) {
        await writeFile(join(root, 'file'), 'changed')
        const size = await ws.shell('stat -c %s /work/file')
        expect([size.exitCode, size.stdoutText]).toEqual([0, '7\n'])
      }
      const found = await ws.shell(
        `find /work -mindepth 1 -maxdepth 1 -links ${String(links)} -type d`,
      )
      expect([found.exitCode, found.stdoutText]).toEqual([0, '/work/child\n'])
      expect(scanned()).toBe(process.platform !== 'linux')
      const count = await ws.shell('stat -c %h /work/child')
      expect([count.exitCode, count.stdoutText]).toEqual([0, `${String(links)}\n`])
    } finally {
      await ws.close()
    }
  })

  it('returns the full link count to a policy installed during stat', async () => {
    const child = join(root, 'child')
    await mkdir(join(child, 'nested'), { recursive: true })
    const ws = new Workspace(
      { '/work': new DiskVFS({ root }) },
      { index: { type: IndexType.RAM, ttl: 0 } },
    )
    const seen: (number | null)[] = []
    const original = diskStats.stat
    const probe = vi.spyOn(diskStats, 'stat').mockImplementation(async (...args) => {
      const row = await original(...args)
      if (
        args[1].virtual === '/work/child' &&
        args[2] !== undefined &&
        args[2] !== MetadataFields.ALL
      ) {
        probe.mockRestore()
        ws.policies.add({
          postVfs(ctx) {
            if (
              ctx.call.name === 'stat' &&
              ctx.path.virtual === '/work/child' &&
              ctx.result instanceof FileStat
            )
              seen.push(ctx.result.nlink)
            return null
          },
        })
      }
      return row
    })
    try {
      const result = await ws.shell('find /work -maxdepth 1 -type d')
      expect(result.exitCode).toBe(0)
      expect(seen).toEqual([process.platform === 'linux' ? fs.statSync(child).nlink : 3])
    } finally {
      probe.mockRestore()
      await ws.close()
    }
  })

  it('answers each row as stat does', async () => {
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'file.txt'), 'data')
    const listing = await readdir(accessor, spec('/'))
    for (const row of listing.entries) {
      expect(row).toEqual(await diskStats.stat(accessor, spec(`/${row.name}`)))
    }
  })

  it('lists a host link inside the root as a link', async () => {
    await mkdir(join(root, 'lib'))
    await symlink('lib', join(root, 'lib64'))
    await symlink('/nowhere/python3', join(root, 'python'))
    await symlink('../outside', join(root, 'up'))
    const listing = await readdir(accessor, spec('/'))
    expect(paths(listing, '/')).toEqual(['/lib', '/lib64'])
    expect(listing.entries[1]).toMatchObject({
      type: FileType.SYMLINK,
      extra: { [LINK_TARGET_KEY]: 'lib' },
      size: 3,
      mode: null,
      fingerprint: null,
    })
  })

  it('refuses a directory reached through a host symlink', async () => {
    await mkdir(join(root, 'lib'))
    await symlink('lib', join(root, 'lib64'))
    await expect(readdir(accessor, spec('/lib64'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('lists nested directory', async () => {
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'sub', 'x'), '')
    expect(paths(await readdir(accessor, spec('/sub')), '/sub')).toEqual(['/sub/x'])
  })

  it('throws ENOENT on a missing path', async () => {
    await expect(readdir(accessor, spec('/missing'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('throws ENOENT however deep the missing component is', async () => {
    await mkdir(join(root, 'sub'))
    await expect(readdir(accessor, spec('/sub/gone/deeper'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('throws ENOTDIR when a path component is a file', async () => {
    await writeFile(join(root, 'a.txt'), 'a')
    await expect(readdir(accessor, spec('/a.txt'))).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(readdir(accessor, spec('/a.txt/x'))).rejects.toMatchObject({ code: 'ENOTDIR' })
  })

  it('lists a prefixed mount the same with or without a trailing slash', async () => {
    await writeFile(join(root, 'a.txt'), 'a')
    const slashed = new PathSpec({
      virtual: '/data/',
      directory: '/data/',
      vfsPath: mountKey('/data/', '/data'),
    })
    const bare = new PathSpec({
      virtual: '/data',
      directory: '/data',
      vfsPath: mountKey('/data', '/data'),
    })
    const first = paths(await readdir(accessor, slashed), '/data')
    expect(first).toEqual(['/data/a.txt'])
    expect(paths(await readdir(accessor, bare), '/data')).toEqual(first)
  })
})
