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

import { materialize, type ByteSource } from '../io/types.ts'
import { describe, expect, it, vi } from 'vitest'
import { setCurrentSession } from '../context/session_context.ts'
import { commandScope } from '../cache/index/scope.ts'
import { render } from '../test-utils.ts'
import type { Policy } from '../policy/base.ts'
import { PolicyDenied, PolicyError } from '../policy/errors.ts'
import type { Action, VfsContext, VfsResultContext } from '../policy/types.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import type { Handed } from '../vfs/types.ts'
import type { PathSpec } from '../types.ts'
import { stat as ramStat } from '../core/ram/fs/stat.ts'
import { DEFAULT_READ_TTL, FileStat, FileType, Limit, MountMode, ReadPolicy } from '../types.ts'
import { eacces, enoent, enotdir } from '../errors/fs.ts'
import { Session, Workspace } from './workspace/workspace.ts'

const DEC = new TextDecoder()

function mkWorkspace(): Workspace {
  const vfs = new RAMVFS()
  return new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
}

function mkFailingStat(err: unknown): Workspace {
  const vfs = new RAMVFS()
  vfs.stat = () => Promise.reject(err as Error)
  return new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
}

describe('Files', () => {
  it.each([
    { offset: -1 },
    { size: -1 },
    { size: '4' },
    { offset: false },
    { size: 1.5 },
    { offset: 2 ** 53 },
    { offset: Number.MAX_SAFE_INTEGER, size: 2 },
  ])('rejects invalid windows before opening the file (%o)', async (options) => {
    const mount = new RAMVFS()
    const read = vi.spyOn(mount, 'read')
    const stat = vi.spyOn(mount, 'stat')
    const ws = new Workspace({ '/data': mount })
    try {
      const path = '/data/file'
      await expect(
        ws.vfs.read(path, { ...options, stream: true } as { stream: true }),
      ).rejects.toMatchObject({ code: 'EINVAL' })
      await expect(ws.dispatch('read', path, [], options)).rejects.toMatchObject({ code: 'EINVAL' })
      expect(read).not.toHaveBeenCalled()
      expect(stat).not.toHaveBeenCalled()
    } finally {
      await ws.close()
    }
  })

  it('rejects unknown window options without reading the file', async () => {
    const mount = new RAMVFS()
    const read = vi.spyOn(mount, 'read')
    const ws = new Workspace({ '/data': mount })
    try {
      const options = { stream: true, szie: 2 }
      await expect(ws.vfs.read('/data/file', options)).rejects.toThrow('szie')
      await expect(ws.dispatch('read', '/data/file', [], options)).rejects.toThrow('szie')
      expect(read).not.toHaveBeenCalled()
    } finally {
      await ws.close()
    }
  })

  it('can stream a window of stored bytes behind a renderer', async () => {
    const ws = rendererOnMount()
    try {
      const path = '/m/file.tally'
      await ws.vfs.write(path, '012345')
      expect(DEC.decode(await ws.vfs.read(path))).toBe('rendered')
      const stream = await ws.vfs.read(path, { offset: 2, size: 2, raw: true, stream: true })
      expect(DEC.decode(await materialize(stream))).toBe('23')
    } finally {
      await ws.close()
    }
  })

  it('answers EISDIR for a truncate of a slash name and creates nothing', async () => {
    // truncate creates a missing file, so `x/` (only ever a directory)
    // answers EISDIR as write does, and nothing is made.
    const ws = mkWorkspace()
    await expect(ws.vfs.truncate('/data/x/', 0)).rejects.toMatchObject({ code: 'EISDIR' })
    expect(await ws.vfs.readdir('/data')).not.toContain('/data/x')
  })

  it('writeFile + readFile round-trips bytes', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/a.txt', 'hello')
    const text = DEC.decode(await ws.vfs.read('/data/a.txt'))
    expect(text).toBe('hello')
  })

  it('writeFile accepts Uint8Array', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/b.bin', new Uint8Array([1, 2, 3]))
    const bytes = await ws.vfs.read('/data/b.bin')
    expect([...bytes]).toEqual([1, 2, 3])
  })

  it('readFile takes a window the way the python facade does', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/r.txt', '0123456789')
    expect(DEC.decode(await ws.vfs.read('/data/r.txt', { offset: 2, size: 3 }))).toBe('234')
    expect(DEC.decode(await ws.vfs.read('/data/r.txt', { offset: 7 }))).toBe('789')
    expect(DEC.decode(await ws.vfs.read('/data/r.txt', { size: 4 }))).toBe('0123')
  })

  it('reads a window shorter than asked rather than failing past EOF', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/r.txt', 'abc')
    expect(DEC.decode(await ws.vfs.read('/data/r.txt', { size: 100 }))).toBe('abc')
    expect(await ws.vfs.read('/data/r.txt', { offset: 99, size: 5 })).toEqual(new Uint8Array(0))
    expect(await ws.vfs.read('/data/r.txt', { size: 0 })).toEqual(new Uint8Array(0))
  })

  it('mkdir + readdir lists entries', async () => {
    const ws = mkWorkspace()
    await ws.vfs.mkdir('/data/sub')
    await ws.vfs.write('/data/sub/x.txt', 'x')
    await ws.vfs.write('/data/sub/y.txt', 'y')
    const entries = await ws.vfs.readdir('/data/sub')
    expect(entries.sort()).toEqual(['/data/sub/x.txt', '/data/sub/y.txt'])
  })

  it('append extends a file through the append op (the python facade has it too)', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/log.txt', 'head')
    await ws.vfs.append('/data/log.txt', new TextEncoder().encode('-tail'))
    expect(DEC.decode(await ws.vfs.read('/data/log.txt'))).toBe('head-tail')
    expect(ws.records.map((r) => r.op)).toContain('append')
  })

  it('pwrite is one write at the dispatcher, so a refused read does not stop it', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/f.txt', 'abc')
    const seen: [string, boolean][] = []
    ws.policies.add({
      preVfs(ctx: VfsContext): Action | null {
        seen.push([ctx.call.name, ctx.write])
        return ctx.call.name === 'read' ? { kind: 'deny', reason: 'write-only' } : null
      },
    })
    await ws.vfs.pwrite('/data/f.txt', new TextEncoder().encode('Z'), 1)
    expect(seen).toEqual([['pwrite', true]])
  })

  it('exists returns true for existing files and dirs', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/hi.txt', 'hi')
    await ws.vfs.mkdir('/data/dir')
    expect(await ws.vfs.exists('/data/hi.txt')).toBe(true)
    expect(await ws.vfs.exists('/data/dir')).toBe(true)
    expect(await ws.vfs.exists('/data/nope')).toBe(false)
  })

  it('isDir distinguishes files from directories', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/file.txt', 'x')
    await ws.vfs.mkdir('/data/dir')
    expect(await ws.vfs.isDir('/data/dir')).toBe(true)
    expect(await ws.vfs.isDir('/data/file.txt')).toBe(false)
    expect(await ws.vfs.isFile('/data/file.txt')).toBe(true)
    expect(await ws.vfs.isFile('/data/dir')).toBe(false)
  })

  it('stat returns size', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/a.txt', 'hello')
    const s = await ws.vfs.stat('/data/a.txt')
    expect(s.size).toBe(5)
  })

  it('unlink removes file', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/gone.txt', 'x')
    expect(await ws.vfs.exists('/data/gone.txt')).toBe(true)
    await ws.vfs.unlink('/data/gone.txt')
    expect(await ws.vfs.exists('/data/gone.txt')).toBe(false)
  })
})

class ListedRAM extends RAMVFS {
  override readonly indexTtl: number = 600
}

class HeldRAM extends RAMVFS {
  override readonly cachesReads = true
  gate: Promise<void> | null = null
  reading: () => void = () => undefined
  readonly started = new Promise<void>((resolve) => {
    this.reading = resolve
  })

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> {
    const data = await super.read(path, handed, offset, size, signal)
    if (this.gate !== null) {
      this.reading()
      await this.gate
    }
    return data
  }
}

class LateStatRAM extends RAMVFS {
  gate: Promise<void> | null = null
  asked: () => void = () => undefined
  readonly started = new Promise<void>((resolve) => {
    this.asked = resolve
  })

  override async stat(path: PathSpec): Promise<FileStat> {
    const gate = this.gate
    this.gate = null
    try {
      return await super.stat(path)
    } finally {
      if (gate !== null) {
        this.asked()
        await gate
      }
    }
  }
}

describe('fresh stat', () => {
  it.each([false, true])('sees an externally created file with fresh=%s', async (fresh) => {
    const vfs = new RAMVFS()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    const other = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.mount('/data').index.setDir('/data', [], new Date(Date.now() + 3_600_000))
      await other.vfs.write('/data/new.txt', 'created')
      const row = await ws.vfs.stat('/data/new.txt', undefined, { fresh })
      expect(row.type).toBe(FileType.FILE)
      expect(row.size).toBe(7)
    } finally {
      await other.close()
      await ws.close()
    }
  })

  it.each([false, true])('reports a directory with fresh=%s', async (fresh) => {
    const ws = mkWorkspace()
    try {
      await ws.vfs.mkdir('/data/dir')
      expect((await ws.vfs.stat('/data/dir', undefined, { fresh })).type).toBe(FileType.DIRECTORY)
    } finally {
      await ws.close()
    }
  })

  describe.each([
    { change: 'replacement', replacement: 'grown\n' },
    { change: 'deletion', replacement: null },
  ])('after an external $change', ({ replacement }) => {
    it.each([undefined, false, true])('fresh=%s', async (fresh) => {
      const vfs = new RAMVFS()
      const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
      const other = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
      try {
        await ws.vfs.write('/data/f.txt', 'old')
        const listed = await ws.vfs.stat('/data/f.txt')
        await ws
          .mount('/data')
          .index.setDir('/data', [['f.txt', listed]], new Date(Date.now() + 3_600_000))
        if (replacement === null) await other.vfs.unlink('/data/f.txt')
        else await other.vfs.write('/data/f.txt', replacement)
        const current =
          replacement === null ? null : (await other.vfs.stat('/data/f.txt')).fingerprint
        const result =
          fresh === undefined
            ? ws.vfs.stat('/data/f.txt')
            : ws.vfs.stat('/data/f.txt', undefined, { fresh })
        if (fresh && replacement === null) {
          await expect(result).rejects.toMatchObject({ code: 'ENOENT' })
        } else {
          const row = await result
          expect(row.name).toBe('f.txt')
          expect(row.type).toBe(FileType.FILE)
          expect(row.size).toBe(fresh ? 6 : 3)
          // The fingerprint is the answering row's: the kept listing's, or
          // the backend's under fresh.
          expect(row.fingerprint).toBe(fresh === true ? current : listed.fingerprint)
          expect(row.revision).toBeNull()
        }
      } finally {
        await other.close()
        await ws.close()
      }
    })
  })

  it.each(['grown\n', null])('reconciles the index after replacement %j', async (replacement) => {
    const vfs = new RAMVFS()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    const other = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/f.txt', 'old')
      const listed = await ws.vfs.stat('/data/f.txt')
      await ws
        .mount('/data')
        .index.setDir('/data', [['f.txt', listed]], new Date(Date.now() + 3_600_000))
      if (replacement === null) {
        await other.vfs.unlink('/data/f.txt')
        await expect(ws.vfs.stat('/data/f.txt', undefined, { fresh: true })).rejects.toMatchObject({
          code: 'ENOENT',
        })
        await expect(ws.vfs.stat('/data/f.txt')).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await ws.vfs.readdir('/data')).toEqual([])
      } else {
        await other.vfs.write('/data/f.txt', replacement)
        expect((await ws.vfs.stat('/data/f.txt', undefined, { fresh: true })).size).toBe(6)
        expect((await ws.vfs.stat('/data/f.txt')).size).toBe(6)
      }
    } finally {
      await other.close()
      await ws.close()
    }
  })

  it('serves the rest of its command', async () => {
    class Asked extends RAMVFS {
      override readonly indexTtl: number = 600
      stats = 0

      override stat(...args: Parameters<RAMVFS['stat']>): Promise<FileStat> {
        this.stats++
        return super.stat(...args)
      }
    }
    const vfs = new Asked()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/f.txt', 'grown\n')
      const listed = new FileStat({ name: 'f.txt', type: FileType.FILE, size: 3 })
      await ws
        .mount('/data')
        .index.setDir('/data', [['f.txt', listed]], new Date(Date.now() + 3_600_000))
      await commandScope(async () => {
        const row = (await ws.dispatch('stat', '/data/f.txt', [], { fresh: true })) as FileStat
        vfs.stats = 0
        const again = await ws.dispatch('stat', '/data/f.txt')
        expect([row.size, again, vfs.stats]).toEqual([6, row, 0])
      })
    } finally {
      await ws.close()
    }
  })

  it('drops a cached copy it cannot vouch for', async () => {
    const vfs = new RAMVFS()
    ;(vfs as unknown as { cachesReads: boolean }).cachesReads = true
    const ws = new Workspace({ '/data': vfs }, { cache: {}, mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/f.txt', 'old')
      expect(new TextDecoder().decode(await ws.vfs.read('/data/f.txt'))).toBe('old')
      vfs.store.files.set('/f.txt', new TextEncoder().encode('grown\n'))
      expect(new TextDecoder().decode(await ws.vfs.read('/data/f.txt'))).toBe('old')
      await ws.vfs.stat('/data/f.txt', undefined, { fresh: true })
      expect(await ws.cache.exists('/data/f.txt')).toBe(false)
      expect(new TextDecoder().decode(await ws.vfs.read('/data/f.txt'))).toBe('grown\n')
    } finally {
      await ws.close()
    }
  })

  it('drops a deleted folder listing', async () => {
    const vfs = new ListedRAM()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.mkdir('/data/d')
      await ws.vfs.write('/data/d/k', 'k')
      expect(await ws.vfs.readdir('/data/d')).toEqual(['/data/d/k'])
      vfs.store.files.delete('/d/k')
      vfs.store.dirs.delete('/d')
      await expect(ws.vfs.stat('/data/d', undefined, { fresh: true })).rejects.toMatchObject({
        code: 'ENOENT',
      })
      await expect(ws.vfs.readdir('/data/d')).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await ws.close()
    }
  })

  it('checks a trailing slash past the index', async () => {
    const vfs = new ListedRAM()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/x', 'file')
      await ws.vfs.readdir('/data')
      vfs.store.files.delete('/x')
      vfs.store.dirs.add('/x')
      vfs.store.files.set('/x/c', new TextEncoder().encode('c'))
      const row = await ws.vfs.stat('/data/x/', undefined, { fresh: true })
      expect(row.type).toBe(FileType.DIRECTORY)
    } finally {
      await ws.close()
    }
  })

  it('replaces a row that differs in mode', async () => {
    const ws = mkWorkspace()
    try {
      await ws.vfs.write('/data/f.txt', 'old')
      const listed = await ws.vfs.stat('/data/f.txt')
      await ws
        .mount('/data')
        .index.setDir(
          '/data',
          [['f.txt', listed.with({ mode: 0o600 })]],
          new Date(Date.now() + 3_600_000),
        )
      expect((await ws.vfs.stat('/data/f.txt')).mode).toBe(0o600)
      expect((await ws.vfs.stat('/data/f.txt', undefined, { fresh: true })).mode).toBeNull()
      expect((await ws.vfs.stat('/data/f.txt')).mode).toBeNull()
    } finally {
      await ws.close()
    }
  })

  it('keeps the version a conditional write sends', async () => {
    const ws = new Workspace({ '/data': cachingRam() }, { cache: {}, mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/f.txt', 'old')
      await ws.cache.remove('/data/f.txt')
      await ws.cache.keepFingerprints({ '/data/f.txt': 'v1' })
      await ws.vfs.stat('/data/f.txt', undefined, { fresh: true })
      expect((await ws.cache.fingerprints(['/data/f.txt']))[0]).toBe('v1')
    } finally {
      await ws.close()
    }
  })

  it('retires a read already in flight', async () => {
    const vfs = new HeldRAM()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/f.txt', 'old')
      await ws.cache.remove('/data/f.txt')
      let release: () => void = () => undefined
      vfs.gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const reading = ws.vfs.read('/data/f.txt')
      await vfs.started
      vfs.store.files.set('/f.txt', new TextEncoder().encode('grown\n'))
      await ws.vfs.stat('/data/f.txt', undefined, { fresh: true })
      release()
      expect(DEC.decode(await reading)).toBe('old')
      vfs.gate = null
      expect(DEC.decode(await ws.vfs.read('/data/f.txt'))).toBe('grown\n')
    } finally {
      await ws.close()
    }
  })

  it('makes a write wait for a fresh stat of its path', async () => {
    const vfs = new LateStatRAM()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.mkdir('/data/d')
      let release: () => void = () => undefined
      vfs.gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const asking = ws.vfs.stat('/data/d/f.txt', undefined, { fresh: true })
      asking.catch(() => undefined)
      await vfs.started
      let created = false
      const creating = ws.vfs.write('/data/d/f.txt', 'new').then(() => {
        created = true
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(created).toBe(false)
      release()
      await expect(asking).rejects.toMatchObject({ code: 'ENOENT' })
      await creating
      await ws.vfs.setxattr('/data/d/f.txt', 'user.k', new TextEncoder().encode('v'))
      expect(DEC.decode(await ws.vfs.getxattr('/data/d/f.txt', 'user.k'))).toBe('v')
    } finally {
      await ws.close()
    }
  })

  it('does not skip the reconcile for a write elsewhere', async () => {
    const vfs = new LateStatRAM()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/f.txt', 'old')
      const listed = await ws.vfs.stat('/data/f.txt')
      await ws
        .mount('/data')
        .index.setDir('/data', [['f.txt', listed]], new Date(Date.now() + 3_600_000))
      vfs.store.files.set('/f.txt', new TextEncoder().encode('grown\n'))
      let release: () => void = () => undefined
      vfs.gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const asking = ws.vfs.stat('/data/f.txt', undefined, { fresh: true })
      await vfs.started
      await ws.vfs.write('/data/g.txt', 'g')
      release()
      expect((await asking).size).toBe(6)
      expect((await ws.vfs.stat('/data/f.txt')).size).toBe(6)
    } finally {
      await ws.close()
    }
  })

  it('spares a nested mount when a folder becomes a file', async () => {
    const outer = new ListedRAM()
    Object.assign(outer, { cachesReads: true })
    const ws = new Workspace(
      { '/data': outer, '/data/d/inner': new RAMVFS() },
      { cache: {}, mode: MountMode.WRITE },
    )
    try {
      await ws.vfs.mkdir('/data/d')
      await ws.vfs.write('/data/d/x', 'x')
      await ws.vfs.readdir('/data/d')
      await ws.cache.keepFingerprints({ '/data/d/inner/f.txt': 'v1' })
      outer.store.files.delete('/d/x')
      outer.store.dirs.delete('/d')
      outer.store.files.set('/d', new TextEncoder().encode('file'))
      const row = await ws.vfs.stat('/data/d', undefined, { fresh: true })
      expect(row.type).toBe(FileType.FILE)
      expect((await ws.cache.fingerprints(['/data/d/inner/f.txt']))[0]).toBe('v1')
    } finally {
      await ws.close()
    }
  })

  it('follows a link to current metadata', async () => {
    const vfs = new RAMVFS()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/f.txt', 'old')
      await ws.vfs.symlink('/data/link', 'f.txt')
      const listed = await ws.vfs.stat('/data/f.txt')
      await ws
        .mount('/data')
        .index.setDir('/data', [['f.txt', listed]], new Date(Date.now() + 3_600_000))
      vfs.store.files.set('/f.txt', new TextEncoder().encode('grown\n'))
      expect((await ws.vfs.stat('/data/link')).size).toBe(3)
      const row = await ws.vfs.stat('/data/link', undefined, { fresh: true })
      expect(row.type).toBe(FileType.FILE)
      expect(row.size).toBe(6)
    } finally {
      await ws.close()
    }
  })

  it.each(['named', 'bound', 'active'])('preserves %s session visibility', async (binding) => {
    const ws = mkWorkspace()
    try {
      await ws.vfs.write('/data/secret.txt', 'classified')
      const blind = ws.createSession('blind', {
        permissions: { paths: { hide: ['/data/secret.txt'] } },
      })
      ws.createSession('seeing', { permissions: {} })
      let result: Promise<FileStat>
      if (binding === 'named') {
        result = ws.vfs.stat('/data/secret.txt', 'blind', { fresh: true })
      } else if (binding === 'bound') {
        result = new Session(ws, 'blind').vfs.stat('/data/secret.txt', undefined, { fresh: true })
      } else {
        result = setCurrentSession(blind, () =>
          ws.vfs.stat('/data/secret.txt', 'seeing', { fresh: true }),
        )
      }
      await expect(result).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await ws.vfs.stat('/data/secret.txt', undefined, { fresh: true })).size).toBe(10)
    } finally {
      await ws.close()
    }
  })

  it('preserves policy refusal', async () => {
    const ws = mkWorkspace()
    try {
      await ws.vfs.write('/data/f.txt', 'body')
      ws.policies.add({
        preVfs(): Action {
          return { kind: 'deny', reason: 'sealed' }
        },
      })
      await expect(ws.vfs.stat('/data/f.txt', undefined, { fresh: true })).rejects.toBeInstanceOf(
        PolicyDenied,
      )
    } finally {
      await ws.close()
    }
  })
})

describe('Files existence probes', () => {
  it('report false for a missing path', async () => {
    const ws = mkWorkspace()
    expect(await ws.vfs.exists('/data/nope')).toBe(false)
    expect(await ws.vfs.isDir('/data/nope')).toBe(false)
    expect(await ws.vfs.isFile('/data/nope')).toBe(false)
  })

  it('report false for a path outside every mount', async () => {
    const ws = mkWorkspace()
    expect(await ws.vfs.exists('/nowhere/x')).toBe(false)
    expect(await ws.vfs.isDir('/nowhere/x')).toBe(false)
    expect(await ws.vfs.isFile('/nowhere/x')).toBe(false)
  })

  it('propagate a backend failure instead of reporting it as missing', async () => {
    const ws = mkFailingStat(new Error('401 Unauthorized'))
    await expect(ws.vfs.exists('/data/a.txt')).rejects.toThrow('401 Unauthorized')
    await expect(ws.vfs.isDir('/data/a.txt')).rejects.toThrow('401 Unauthorized')
    await expect(ws.vfs.isFile('/data/a.txt')).rejects.toThrow('401 Unauthorized')
  })

  it('propagate an fs error that is not a lookup failure, matching Python', async () => {
    const ws = mkFailingStat(eacces('/data/a.txt'))
    await expect(ws.vfs.exists('/data/a.txt')).rejects.toThrow('/data/a.txt')
    await expect(ws.vfs.isDir('/data/a.txt')).rejects.toThrow('/data/a.txt')
    await expect(ws.vfs.isFile('/data/a.txt')).rejects.toThrow('/data/a.txt')
  })

  // A path under a plain file does not resolve, the other lookup failure
  // besides ENOENT: `test -e` and every stdlib exists() answer false.
  it('report false for a path under a plain file', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/a.txt', 'x')
    expect(await ws.vfs.exists('/data/a.txt/x')).toBe(false)
    expect(await ws.vfs.isDir('/data/a.txt/x')).toBe(false)
    expect(await ws.vfs.isFile('/data/a.txt/x')).toBe(false)
  })

  it('report false when the stat answers ENOTDIR', async () => {
    const ws = mkFailingStat(enotdir('/data/a.txt/x'))
    expect(await ws.vfs.exists('/data/a.txt/x')).toBe(false)
  })
})

// `ws.vfs` is an entry point like the dispatcher: FUSE and programmatic
// access read through it, so policy methods must fire here too.
describe('Files policy entry point', () => {
  class SealReads implements Policy {
    preVfs(ctx: VfsContext): Action | null {
      if (!ctx.write && ctx.path.virtual.endsWith('.sealed')) {
        return { kind: 'deny', reason: 'sealed' }
      }
      return null
    }
  }

  class RedactReads implements Policy {
    postVfs(ctx: VfsResultContext): Action | null {
      const data = ctx.result instanceof Uint8Array ? ctx.result : null
      if (ctx.call.name === 'read' && data !== null && DEC.decode(data).includes('TOPSECRET')) {
        return { kind: 'deny', reason: 'redacted' }
      }
      return null
    }
  }

  class LockWrites implements Policy {
    preVfs(ctx: VfsContext): Action | null {
      if (ctx.write && ctx.path.virtual.startsWith('/data/locked/')) {
        return { kind: 'deny', reason: 'locked' }
      }
      return null
    }
  }

  function mkGuarded(): Workspace {
    const vfs = new RAMVFS()
    return new Workspace(
      { '/data': vfs },
      {
        mode: MountMode.WRITE,
        policies: [new SealReads(), new RedactReads(), new LockWrites()],
      },
    )
  }

  it('preVfs denies a read through the facade with EACCES', async () => {
    const ws = mkGuarded()
    await ws.vfs.write('/data/x.sealed', 'nope\n')
    await expect(ws.vfs.read('/data/x.sealed')).rejects.toThrow(PolicyDenied)
  })

  it('postVfs denies on result content the pre method cannot see', async () => {
    const ws = mkGuarded()
    await ws.vfs.write('/data/secret.txt', 'TOPSECRET plans\n')
    await expect(ws.vfs.read('/data/secret.txt')).rejects.toThrow(PolicyDenied)
    await ws.vfs.write('/data/clean.txt', 'hello\n')
    expect(DEC.decode(await ws.vfs.read('/data/clean.txt'))).toBe('hello\n')
  })

  it('preVfs denies a facade write before the backend runs', async () => {
    const ws = mkGuarded()
    await expect(ws.vfs.write('/data/locked/f.txt', 'hi')).rejects.toThrow(PolicyDenied)
    expect(await ws.vfs.exists('/data/locked/f.txt')).toBe(false)
  })

  it('classifies setxattr and removexattr as writes', async () => {
    const ws = mkGuarded()
    const value = new TextEncoder().encode('v')
    await expect(ws.vfs.setxattr('/data/locked/f.txt', 'user.a', value)).rejects.toThrow(
      PolicyDenied,
    )
    await expect(ws.vfs.removexattr('/data/locked/f.txt', 'user.a')).rejects.toThrow(PolicyDenied)
  })
})

function renderTally(vfs: RAMVFS): void {
  render(vfs, '.tally', () => Promise.resolve(new TextEncoder().encode('rendered')))
}

// Ships its `.tally` renderer in its class.
class TallyRAM extends RAMVFS {
  override readonly cachesReads = true
  override readonly renderers: Readonly<Record<string, string>> = { '.tally': 'readTally' }

  readTally(): Promise<Uint8Array> {
    return Promise.resolve(new TextEncoder().encode('rendered'))
  }
}

function cachingRam(): RAMVFS {
  const vfs = new RAMVFS()
  Object.assign(vfs, { cachesReads: true })
  return vfs
}

function rendererOnMount(): Workspace {
  const vfs = cachingRam()
  renderTally(vfs)
  return new Workspace({ '/m': vfs }, { cache: {}, mode: MountMode.WRITE })
}

function rendererInVfs(): Workspace {
  return new Workspace({ '/m': new TallyRAM() }, { mode: MountMode.WRITE })
}

async function seed(ws: Workspace, path: string): Promise<void> {
  await ws.vfs.write(path, 'stored')
  await ws.cache.set(path, new TextEncoder().encode('cached'), { ttl: 600 })
}

// The facade is not a second pipeline: it hands every op to the
// dispatcher, so what the shell sees and what ws.vfs sees cannot drift,
// and each gate fires exactly once per op.
describe('Files goes through the dispatcher', () => {
  class CountPre implements Policy {
    readonly seen: string[] = []
    preVfs(ctx: VfsContext): Action | null {
      this.seen.push(`${ctx.call.name}:${ctx.prefix}`)
      return null
    }
  }

  it('fires each admission gate exactly once per op', async () => {
    const counter = new CountPre()
    const vfs = new RAMVFS()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE, policies: [counter] })
    await ws.vfs.write('/data/a.txt', 'hello')
    await ws.vfs.read('/data/a.txt')
    expect(counter.seen).toEqual(['write:/data/', 'read:/data/'])
  })

  class DenyInner implements Policy {
    postVfs(ctx: VfsResultContext): Action | null {
      if (ctx.path.virtual === '/m/inner') return { kind: 'deny', reason: 'no' }
      return null
    }
  }

  it('serves the namespace structure a nested mount implies', async () => {
    // '/data/inner' is served by no backend: it exists only because a
    // mount sits below it. The dispatcher answers it, so the facade
    // does too.
    const outer = new RAMVFS()
    const inner = new RAMVFS()
    const ws = new Workspace({}, { mode: MountMode.WRITE })
    ws.addMount('/data/inner/deep', inner, MountMode.WRITE)
    ws.addMount('/other', outer, MountMode.WRITE)
    expect(await ws.vfs.readdir('/data/inner')).toEqual(['/data/inner/deep'])
    expect((await ws.vfs.stat('/data/inner')).type).toBe(FileType.DIRECTORY)
  })

  it('does not attribute a namespace answer to the lexical owner', async () => {
    // '/m/inner' is served by no backend: the parent mount is
    // ungranted for this session and the answer exists only because a
    // granted mount sits below it. Attributing it to the lexical owner
    // invents a network op against that backend for every such lookup.
    // Mirrors Python's tests/workspace/test_files.py.
    const outer = new RAMVFS()
    const inner = new RAMVFS()
    const ws = new Workspace({}, { mode: MountMode.WRITE })
    ws.addMount('/m', outer, MountMode.WRITE)
    ws.addMount('/m/inner/deep', inner, MountMode.WRITE)
    const session = ws.createSession('agent', { mounts: { '/m/inner/deep': MountMode.EXEC } })
    await setCurrentSession(session, async () => {
      ws.records.length = 0
      expect(await ws.vfs.readdir('/m/inner')).toEqual(['/m/inner/deep'])
      expect(ws.records.map((r) => [r.source, r.isCache])).toEqual([['ram', true]])
    })
  })

  it('does not attribute a denied namespace answer to the lexical owner', async () => {
    // Refusing the synthetic answer does not make the parent backend
    // have served it: a deny suppresses a result nothing was contacted
    // to produce. Mirrors Python's tests/workspace/test_files.py.
    const outer = new RAMVFS()
    const inner = new RAMVFS()
    const ws = new Workspace({}, { mode: MountMode.WRITE, policies: [new DenyInner()] })
    ws.addMount('/m', outer, MountMode.WRITE)
    ws.addMount('/m/inner/deep', inner, MountMode.WRITE)
    const session = ws.createSession('agent', { mounts: { '/m/inner/deep': MountMode.EXEC } })
    await setCurrentSession(session, async () => {
      ws.records.length = 0
      await expect(ws.vfs.readdir('/m/inner')).rejects.toThrow(PolicyDenied)
      expect(ws.records.map((r) => [r.source, r.isCache])).toEqual([['ram', true]])
    })
  })

  it('renders a registered filetype, and raw asks for the stored bytes', async () => {
    // The dispatcher stamps the path's extension so a filetype-scoped op wins;
    // `raw` passes an explicit null filetype to stop that, which is the
    // read the FUSE read-modify-write path needs.
    const vfs = render(new RAMVFS(), '.gdoc.json', () =>
      Promise.resolve(new TextEncoder().encode('rendered')),
    )
    const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
    await ws.vfs.write('/m/doc.gdoc.json', 'stored')
    expect(DEC.decode(await ws.vfs.read('/m/doc.gdoc.json'))).toBe('rendered')
    expect(DEC.decode(await ws.vfs.read('/m/doc.gdoc.json', { raw: true }))).toBe('stored')
  })

  it('serves a raw read from the file cache', async () => {
    // The file cache holds the stored bytes commands read, never a
    // rendering, which is what a raw read asks for. Seeding the cache
    // directly is the same state one command earlier reaches. Mirrors
    // Python's tests/workspace/dispatcher/test_raw_read.py.
    const vfs = new RAMVFS()
    Object.assign(vfs, { cachesReads: true })
    const ws = new Workspace({ '/m': vfs }, { cache: {}, mode: MountMode.WRITE })
    await ws.vfs.write('/m/doc.gdoc.json', 'stored')
    await ws.cache.set('/m/doc.gdoc.json', new TextEncoder().encode('cached'), { ttl: 600 })
    expect(DEC.decode(await ws.vfs.read('/m/doc.gdoc.json'))).toBe('cached')
    expect(DEC.decode(await ws.vfs.read('/m/doc.gdoc.json', { raw: true }))).toBe('cached')
  })

  // Commands fill the cache with what their own reads return. A filetype
  // read op, whoever registered it, renders on every read instead.
  it.each([
    ['added on the mount', rendererOnMount],
    ['shipped by the VFS', rendererInVfs],
  ])('never serves a filetype renderer %s from the file cache', async (_, build) => {
    const ws = build()
    await seed(ws, '/m/books.tally')
    expect(DEC.decode(await ws.vfs.read('/m/books.tally'))).toBe('rendered')
  })

  it('never serves a renderer named by filetype warm', async () => {
    const ws = rendererOnMount()
    await seed(ws, '/m/notes.txt')
    const named = await ws.dispatch('read', '/m/notes.txt', [], { filetype: '.tally' })
    expect(DEC.decode(named as Uint8Array)).toBe('rendered')
  })

  // Only a read op scoped to the path's filetype renders: another path,
  // no extension, or another op scoped to it leaves the cache in charge.
  it.each([
    ['a plain path', rendererOnMount, '/m/notes.txt'],
    ['an extensionless path', rendererOnMount, '/m/README'],
  ])('still serves %s warm', async (_, build, path) => {
    const ws = build()
    await seed(ws, path)
    expect(DEC.decode(await ws.vfs.read(path))).toBe('cached')
  })

  // The cached entry is never served to a user renderer, but its freshness
  // check still runs: a path the backend reports gone fails, as it does for
  // every other warm read, instead of reaching a renderer that may not look
  // at the backend at all.
  it('fails a user renderer read of a remotely deleted path under fresh', async () => {
    const vfs = new RAMVFS()
    Object.assign(vfs, { cachesReads: true, readRevalidatable: true })
    renderTally(vfs)
    const ws = new Workspace(
      { '/m': vfs },
      {
        cache: {},
        mode: MountMode.WRITE,
        read: { policy: ReadPolicy.FRESH, ttl: DEFAULT_READ_TTL },
      },
    )
    await ws.vfs.write('/m/books.tally', 'stored')
    await ws.cache.set('/m/books.tally', new TextEncoder().encode('cached'), { ttl: 600 })
    const other = new Workspace({ '/m': vfs }, { cache: {}, mode: MountMode.WRITE })
    await other.vfs.unlink('/m/books.tally')
    await expect(ws.vfs.read('/m/books.tally')).rejects.toThrow()
  })

  // The renderer lands while the read waits on the cache; the entry it
  // finds is still the command's raw bytes, not this rendering.
  it('never serves a renderer registered mid-read from the file cache', async () => {
    const vfs = new RAMVFS()
    Object.assign(vfs, { cachesReads: true })
    const ws = new Workspace({ '/m': vfs }, { cache: {}, mode: MountMode.WRITE })
    await ws.vfs.write('/m/books.tally', 'stored')
    await ws.cache.set('/m/books.tally', new TextEncoder().encode('cached'), { ttl: 600 })
    const original = ws.cache.getVersioned.bind(ws.cache)
    Object.assign(ws.cache, {
      getVersioned: async (path: string) => {
        const data = await original(path)
        renderTally(vfs)
        return data
      },
    })
    expect(DEC.decode(await ws.vfs.read('/m/books.tally'))).toBe('rendered')
  })

  // The entry carries the version the backend answers, so the freshness
  // check would serve it: only the renderer rule keeps the bytes out.
  it('still renders a user renderer whose entry is fresh', async () => {
    const vfs = new RAMVFS()
    Object.assign(vfs, { cachesReads: true, readRevalidatable: true })
    const ws = new Workspace(
      { '/m': vfs },
      { mode: MountMode.WRITE, read: { policy: ReadPolicy.FRESH, ttl: DEFAULT_READ_TTL } },
    )
    await ws.vfs.write('/m/books.tally', 'stored')
    renderTally(vfs)
    vfs.stat = async (path) => {
      const real = await ramStat(vfs.accessor, path)
      return new FileStat({
        name: real.name,
        size: real.size,
        modified: real.modified,
        type: real.type,
        fingerprint: 'v1',
      })
    }
    await ws.cache.set('/m/books.tally', new TextEncoder().encode('cached'), {
      ttl: 600,
      fingerprint: 'v1',
    })
    expect(DEC.decode(await ws.vfs.read('/m/books.tally'))).toBe('rendered')
  })

  // A renderer one RAM mount ships is that instance's own: a sibling mount
  // of the same kind that does not ship it is still served warm.
  it('serves a sibling mount warm when only the other ships a renderer', async () => {
    const shipping = new RAMVFS()
    const plain = new RAMVFS()
    Object.assign(shipping, { cachesReads: true })
    Object.assign(plain, { cachesReads: true })
    renderTally(shipping)
    const ws = new Workspace({ '/a': shipping, '/b': plain }, { cache: {}, mode: MountMode.WRITE })
    await ws.vfs.write('/b/books.tally', 'stored')
    await ws.cache.set('/b/books.tally', new TextEncoder().encode('cached'), { ttl: 600 })
    expect(DEC.decode(await ws.vfs.read('/b/books.tally'))).toBe('cached')
  })

  it('refuses a write to a read-only mount at the dispatcher', async () => {
    const vfs = new RAMVFS()
    const ws = new Workspace({ '/ro': vfs }, { mode: MountMode.READ })
    await expect(ws.vfs.write('/ro/a.txt', 'x')).rejects.toThrow('read-only')
  })
})

describe('Files accounting survives the delegation', () => {
  class DenyBigReads implements Policy {
    postVfs(ctx: VfsResultContext): Action | null {
      if (ctx.call.name === 'read') return { kind: 'deny', reason: 'too big' }
      return null
    }
  }

  class CapReadsTo3 implements Policy {
    postVfs(ctx: VfsResultContext): Action | null {
      if (ctx.call.name === 'read') return new Limit({ maxBytes: 3 })
      return null
    }
  }

  class SealReads implements Policy {
    preVfs(ctx: VfsContext): Action | null {
      if (ctx.call.name === 'read') return { kind: 'deny', reason: 'sealed' }
      return null
    }
  }

  function mkWs(policy: Policy): Workspace {
    const vfs = new RAMVFS()
    return new Workspace({ '/data': vfs }, { mode: MountMode.WRITE, policies: [policy] })
  }

  it('records a post-denied read: the backend already ran', async () => {
    const ws = mkWs(new DenyBigReads())
    await ws.vfs.write('/data/a.txt', 'hello')
    await expect(ws.vfs.read('/data/a.txt')).rejects.toThrow(PolicyDenied)
    expect(ws.records.map((r) => r.op)).toEqual(['write', 'read'])
  })

  it('a postVfs Limit is an answer it cannot give', async () => {
    // A kernel or protocol mount reads in ranges and must get each one
    // whole, so nothing cuts a file call's result; a Limit there is a
    // programming error in the policy. Mirrors Python's test_policies.py.
    const ws = mkWs(new CapReadsTo3())
    await ws.vfs.write('/data/a.txt', '0123456789')
    await expect(ws.vfs.read('/data/a.txt')).rejects.toThrow(PolicyError)
  })

  it('does not count a denied warm read as network traffic', async () => {
    // The deny suppresses a result the cache produced, so nothing
    // crossed the network; recording it against the backend would count
    // traffic that never happened.
    const vfs = new RAMVFS()
    Object.assign(vfs, { cachesReads: true, kind: 's3' })
    const ws = new Workspace(
      { '/m': vfs },
      { cache: {}, mode: MountMode.WRITE, policies: [new DenyBigReads()] },
    )
    await ws.cache.set('/m/a.txt', new TextEncoder().encode('0123456789'), { ttl: 600 })
    ws.records.length = 0
    await expect(ws.vfs.read('/m/a.txt')).rejects.toThrow(PolicyDenied)
    const read = ws.records.find((r) => r.op === 'read')
    expect(read?.source).toBe('ram')
    expect(read?.isCache).toBe(true)
    expect(ws.networkBytes).toBe(0)
  })

  it('records the bytes a post-denied read moved', async () => {
    // The suppressed result is the only place a read's byte count
    // lived, so without carrying it on the exception the record says
    // zero and networkBytes under-reports traffic that happened.
    const ws = mkWs(new DenyBigReads())
    await ws.vfs.write('/data/a.txt', 'hello')
    await expect(ws.vfs.read('/data/a.txt')).rejects.toThrow(PolicyDenied)
    const read = ws.records.find((r) => r.op === 'read')
    expect(read?.bytes).toBe(5)
  })

  it('records nothing for a pre-denied read: the backend never ran', async () => {
    const ws = mkWs(new SealReads())
    await ws.vfs.write('/data/a.txt', 'hello')
    await expect(ws.vfs.read('/data/a.txt')).rejects.toThrow(PolicyDenied)
    expect(ws.records.map((r) => r.op)).toEqual(['write'])
  })
})

describe('a warm cache still answers a ranged read with the window', () => {
  // The cache holds the whole object; a ranged read asked for a window
  // instead of the file, so serving the file back is wrong. git reads
  // pack indexes this way (4 bytes at a known offset) and reaches the
  // dispatcher directly, which is where the window has to be applied.
  // Mirrors Python's tests/workspace/dispatcher/test_raw_read.py.
  function mkCaching(): Workspace {
    const vfs = new RAMVFS()
    Object.assign(vfs, { cachesReads: true })
    return new Workspace({ '/m': vfs }, { cache: {}, mode: MountMode.WRITE })
  }

  async function readAt(ws: Workspace, offset: number, size: number | null): Promise<string> {
    const kwargs = size === null ? { offset } : { offset, size }
    const body = await ws.dispatch('read', '/m/f.bin', [], kwargs)
    return DEC.decode(body as Uint8Array)
  }

  it('slices the cached bytes instead of returning the whole file', async () => {
    const ws = mkCaching()
    await ws.vfs.write('/m/f.bin', '0123456789')
    const cold = await readAt(ws, 2, 3)
    await ws.cache.set('/m/f.bin', new TextEncoder().encode('0123456789'), { ttl: 600 })
    expect(await readAt(ws, 2, 3)).toBe(cold)
    expect(await readAt(ws, 2, 3)).toBe('234')
    expect(await readAt(ws, 7, null)).toBe('789')
    expect(await readAt(ws, 2, 0)).toBe('')
    expect(await readAt(ws, 99, 3)).toBe('')
  })

  it('still serves the whole file when no window was asked for', async () => {
    const ws = mkCaching()
    await ws.vfs.write('/m/f.bin', '0123456789')
    await ws.cache.set('/m/f.bin', new TextEncoder().encode('CACHED-VAL'), { ttl: 600 })
    expect(DEC.decode(await ws.vfs.read('/m/f.bin'))).toBe('CACHED-VAL')
  })
})

describe('Files rename is bounded by the mount', () => {
  function mkTwoMounts(): Workspace {
    const a = new RAMVFS()
    const b = new RAMVFS()
    const ws = new Workspace({}, { mode: MountMode.WRITE })
    ws.addMount('/a', a, MountMode.WRITE)
    ws.addMount('/b', b, MountMode.WRITE)
    return ws
  }

  it('renames within one mount', async () => {
    const ws = mkTwoMounts()
    await ws.vfs.write('/a/x.txt', 'bytes')
    await ws.vfs.rename('/a/x.txt', '/a/y.txt')
    expect(DEC.decode(await ws.vfs.read('/a/y.txt'))).toBe('bytes')
    expect(await ws.vfs.exists('/a/x.txt')).toBe(false)
  })

  it('refuses a cross-mount rename with EXDEV, leaving the source intact', async () => {
    // EXDEV is what tells a caller (the kernel behind a FUSE mount, and
    // mv behind that) to fall back to copy+unlink instead of addressing
    // the destination against the source's backend.
    const ws = mkTwoMounts()
    await ws.vfs.write('/a/x.txt', 'bytes')
    await expect(ws.vfs.rename('/a/x.txt', '/b/y.txt')).rejects.toMatchObject({ code: 'EXDEV' })
    expect(DEC.decode(await ws.vfs.read('/a/x.txt'))).toBe('bytes')
    expect(await ws.vfs.exists('/b/y.txt')).toBe(false)
  })

  it('refuses a rename into a missing directory with ENOENT', async () => {
    // rename(2) resolves the destination's directory before it compares
    // filesystems, so a missing one is ENOENT, not EXDEV.
    const ws = mkTwoMounts()
    await ws.vfs.write('/a/x.txt', 'bytes')
    await expect(ws.vfs.rename('/a/x.txt', '/nowhere/y.txt')).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(DEC.decode(await ws.vfs.read('/a/x.txt'))).toBe('bytes')
  })
})

describe('Files.stat', () => {
  it.each([false, true])(
    'reports a dangling link itself under nofollow with fresh=%s',
    async (fresh) => {
      const ws = mkWorkspace()
      await ws.vfs.mkdir('/data/dir')
      await ws.vfs.symlink('/data/dir/ghost', 'missing.txt')
      await expect(ws.vfs.stat('/data/dir/ghost', undefined, { fresh })).rejects.toMatchObject({
        code: 'ENOENT',
      })
      const row = await ws.vfs.stat('/data/dir/ghost', undefined, { nofollow: true, fresh })
      expect(row.type).toBe(FileType.SYMLINK)
    },
  )
})

describe('Files.setattr', () => {
  it('lands where stat reads it', async () => {
    const ws = mkWorkspace()
    await ws.vfs.mkdir('/data/dir')
    await ws.vfs.write('/data/dir/f.txt', 'hello')
    await ws.vfs.setattr('/data/dir/f.txt', { mode: 0o600, uid: 4242 })
    const st = await ws.vfs.stat('/data/dir/f.txt')
    expect(st.mode).toBe(0o600)
    expect(st.uid).toBe(4242)
  })

  it('writes the link entry itself under nofollow', async () => {
    const ws = mkWorkspace()
    await ws.vfs.mkdir('/data/dir')
    await ws.vfs.write('/data/dir/f.txt', 'hello')
    await ws.vfs.symlink('/data/dir/link', 'f.txt')
    // A link has no backend inode, so the dispatcher keeps its attrs and the
    // target is left alone.
    expect(await ws.vfs.setattr('/data/dir/link', { mode: 0o640, nofollow: true })).toEqual({
      mode: 0o640,
    })
    expect((await ws.vfs.stat('/data/dir/f.txt')).mode ?? null).toBeNull()
  })

  it('follows a link by default', async () => {
    const ws = mkWorkspace()
    await ws.vfs.mkdir('/data/dir')
    await ws.vfs.write('/data/dir/f.txt', 'hello')
    await ws.vfs.symlink('/data/dir/link', 'f.txt')
    await ws.vfs.setattr('/data/dir/link', { uid: 9 })
    expect((await ws.vfs.stat('/data/dir/f.txt')).uid).toBe(9)
  })

  it('refuses a missing path when the backend keeps nothing', async () => {
    const vfs = new RAMVFS()
    vfs.setattr = () => Promise.resolve({ uid: 7 })
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    await ws.vfs.write('/data/f.txt', 'hello')
    expect(await ws.vfs.setattr('/data/f.txt', { uid: 7 })).toEqual({ uid: 7 })
    expect((await ws.vfs.stat('/data/f.txt')).uid).toBe(7)
    await expect(ws.vfs.setattr('/data/missing.txt', { uid: 7 })).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})

// readlink(2) splits its two misses and callers read them differently:
// EINVAL means "there, but not a link", ENOENT means "not there". Pinned
// against real Linux (python:3.13-slim): a file, a directory and a mount
// root all answer EINVAL, and a missing path answers ENOENT whether or
// not its parent exists.
describe('Files.readlink', () => {
  const codeOf = async (ws: Workspace, path: string): Promise<string> => {
    try {
      await ws.vfs.readlink(path)
      return 'ok'
    } catch (err) {
      return String((err as { code?: string }).code)
    }
  }

  it('answers the target for a link', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/f.txt', 'x')
    await ws.vfs.symlink('/data/l', 'f.txt')
    expect(await ws.vfs.readlink('/data/l')).toBe('f.txt')
  })

  it('answers EINVAL for a path that is there but is not a link', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/f.txt', 'x')
    await ws.vfs.mkdir('/data/d')
    expect(await codeOf(ws, '/data/f.txt')).toBe('EINVAL')
    expect(await codeOf(ws, '/data/d')).toBe('EINVAL')
    expect(await codeOf(ws, '/data')).toBe('EINVAL')
  })

  it('answers ENOENT for a path that is not there', async () => {
    const ws = mkWorkspace()
    await ws.vfs.mkdir('/data/d')
    expect(await codeOf(ws, '/data/missing')).toBe('ENOENT')
    expect(await codeOf(ws, '/data/d/deep/missing')).toBe('ENOENT')
  })

  // A store that keeps no directory object answers stat with a miss, so
  // absence takes the parent's listing too: reading only the first
  // channel would report an implicit directory as ENOENT.
  it('reads the listing channel when a backend has no directory object', async () => {
    const vfs = new RAMVFS()
    const realReaddir = vfs.readdir.bind(vfs)
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    await ws.vfs.mkdir('/data/d')
    await ws.vfs.write('/data/d/under.txt', 'x')
    // Registered after the writes, so only the probe sees them: a prefix
    // store answers stat with nothing for a directory, and a name with
    // no keys under it is in no listing either, which is how such a
    // store says a directory is not there. Two different answers with
    // stat silenced is what proves the listing is the channel read.
    vfs.stat = () => Promise.reject(enoent('/data/d'))
    vfs.readdir = async (path) => {
      const rows = await realReaddir(path)
      return rows.filter((row) => row.name !== 'hollow')
    }
    expect(await codeOf(ws, '/data/d')).toBe('EINVAL')
    await ws.vfs.mkdir('/data/hollow')
    expect(await codeOf(ws, '/data/hollow')).toBe('ENOENT')
  })

  // The probe reads on the caller's behalf, never past a refusal: a
  // channel that will not answer is not evidence of absence, so the
  // errno collapses to the EINVAL every miss gave before the split.
  it('does not probe past a policy that denies stat', async () => {
    const vfs = new RAMVFS()
    const noProbe: Policy = {
      preVfs: (ctx: VfsContext) =>
        Promise.resolve(
          ctx.call.name === 'stat' || ctx.call.name === 'readdir'
            ? { kind: 'deny' as const, reason: 'no probing' }
            : null,
        ),
    }
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE, policies: [noProbe] })
    expect(await codeOf(ws, '/data/missing')).toBe('EINVAL')
  })
})

// `sessionId` on an op, and the one rule that bounds it. A shell line
// *sets* the session; an op *inherits* it. So the argument names the
// session to run as when no line is running, and the line's session
// wins when one is -- which is what keeps a handler reaching the dispatcher
// from widening the view it was given. Mirrors python's
// `TestPerCallSession`.
describe('Files per-call sessionId', () => {
  async function splitWs(): Promise<Workspace> {
    const vfs = new RAMVFS()
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    await ws.vfs.write('/data/secret.txt', 'classified')
    await ws.vfs.write('/data/open.txt', 'public')
    ws.createSession('blind', {
      permissions: { paths: { hide: ['/data/secret.txt'] } },
    })
    ws.createSession('seeing', { permissions: {} })
    return ws
  }

  it('runs the op as the session it names', async () => {
    const ws = await splitWs()
    expect(DEC.decode(await ws.vfs.read('/data/secret.txt', {}, 'seeing'))).toBe('classified')
    expect(await ws.vfs.exists('/data/secret.txt', 'blind')).toBe(false)
    expect(await ws.vfs.readdir('/data', 'blind')).toEqual(['/data/open.txt'])
  })

  it('confines a write to the session it names', async () => {
    const ws = await splitWs()
    await expect(ws.vfs.write('/data/secret.txt', 'x', 'blind')).rejects.toThrow()
  })

  it('carries the session through a forwarding method', async () => {
    // cat/listFiles/isFile answer through readFile/readdir/stat, so the
    // session has to survive the hop or a convenience method would
    // quietly read as the default.
    const ws = await splitWs()
    expect(DEC.decode(await ws.vfs.read('/data/secret.txt', {}, 'seeing'))).toBe('classified')
    expect(await ws.vfs.listFiles('/data', 'blind')).toEqual(['open.txt'])
    expect(await ws.vfs.isFile('/data/secret.txt', 'blind')).toBe(false)
  })

  it('lets a line in progress outrank the named session', async () => {
    // The dispatcher never widens a caller's view: a command running for a
    // confined session cannot read as a wider one by naming it.
    const ws = await splitWs()
    const blind = ws.getSession('blind')
    const seen = await setCurrentSession(blind, () => ws.vfs.exists('/data/secret.txt', 'seeing'))
    expect(seen).toBe(false)
  })

  it("falls back to the facade's own session when none is named", async () => {
    const ws = await splitWs()
    expect(await new Session(ws, 'blind').vfs.exists('/data/secret.txt')).toBe(false)
    expect(await ws.vfs.exists('/data/secret.txt')).toBe(true)
  })
})

describe('readStream', () => {
  // Mirrors Python's test_a_stream_flag_held_in_a_bool_picks_the_answer.
  it('takes a stream flag held in a boolean', async () => {
    const ws = new Workspace({ '/r': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/r/a.txt', 'hi')
      for (const stream of [false, true]) {
        const got = await ws.vfs.read('/r/a.txt', { stream })
        expect(got instanceof Uint8Array).toBe(!stream)
        expect(DEC.decode(got instanceof Uint8Array ? got : await materialize(got))).toBe('hi')
      }
    } finally {
      await ws.close()
    }
  })

  // Mirrors Python's test_a_streamed_read_is_recorded_once_it_ends.
  it('records the read once the stream ends', async () => {
    const ws = new Workspace({ '/r': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/r/a.txt', 'x'.repeat(100))
      const before = ws.records.length
      const stream = await ws.vfs.read('/r/a.txt', { stream: true })
      expect(ws.records.length).toBe(before)
      let got = ''
      for await (const chunk of stream) got += DEC.decode(chunk)
      expect(got).toBe('x'.repeat(100))
      await (await ws.vfs.read('/r/a.txt', { stream: true }))[Symbol.asyncIterator]().return?.()
      expect(ws.records.slice(before).map((r) => [r.op, r.bytes])).toEqual([
        ['read', 100],
        ['read', 100],
      ])
    } finally {
      await ws.close()
    }
  })
})

/** A RAM store that writes no batch, so each file lands on its own. */
class OneByOneVFS extends RAMVFS {
  override supports(name: string): boolean {
    return name !== 'batchWrite' && super.supports(name)
  }
}

/** Note each batch the VFS is handed, by its files' paths. */
function counted(vfs: RAMVFS): string[][] {
  const asked: string[][] = []
  const batchWrite = vfs.batchWrite.bind(vfs)
  vfs.batchWrite = (files) => {
    asked.push(files.map(([spec]) => spec.virtual))
    return batchWrite(files)
  }
  return asked
}

describe('Files.batchWrite', () => {
  const ENC = new TextEncoder()

  it('hands each store its files in one request', async () => {
    // Two RAM mounts take theirs in one request each; a mount whose VFS
    // writes no batch takes each file on its own. Every file reads back,
    // from the read cache too, and is recorded once.
    const one = new RAMVFS()
    const two = new RAMVFS()
    const plain = new OneByOneVFS()
    const askedOne = counted(one)
    const askedTwo = counted(two)
    const ws = new Workspace(
      { '/a': one, '/b': two, '/p': plain },
      { mode: MountMode.WRITE, cache: {} },
    )
    await ws.vfs.write('/a/x', 'old')
    expect(DEC.decode(await ws.vfs.read('/a/x'))).toBe('old')
    ws.records.length = 0
    const failures = await ws.vfs.batchWrite([
      ['/a/x', ENC.encode('new')],
      ['/b/y', ENC.encode('why')],
      ['/a/z', ENC.encode('zed')],
      ['/p/w', ENC.encode('plain')],
    ])
    expect(failures).toEqual([null, null, null, null])
    expect(askedOne.map((paths) => [...paths].sort())).toEqual([['/a/x', '/a/z']])
    expect(askedTwo).toEqual([['/b/y']])
    expect(DEC.decode(await ws.vfs.read('/a/x'))).toBe('new')
    expect(DEC.decode(await ws.vfs.read('/a/z'))).toBe('zed')
    expect(DEC.decode(await ws.vfs.read('/b/y'))).toBe('why')
    expect(DEC.decode(await ws.vfs.read('/p/w'))).toBe('plain')
    expect(
      ws.records
        .filter((r) => r.op === 'write')
        .map((r) => r.path)
        .sort(),
    ).toEqual(['/a/x', '/a/z', '/b/y', '/p/w'])
  })

  it('is let in past a capture once', async () => {
    // Its files count as one write under way: a capture that starts between
    // two of them never holds one back while the other waits on the batch,
    // which would stall both until the capture gave up. Mirrors Python.
    const vfs = new RAMVFS()
    const ws = new Workspace({ '/': vfs }, { mode: MountMode.WRITE })
    const writes = (): number => (ws as unknown as { writes: number }).writes
    const underWay: number[] = []
    const batchWrite = vfs.batchWrite.bind(vfs)
    vfs.batchWrite = (files) => {
      underWay.push(writes())
      return batchWrite(files)
    }
    try {
      expect(
        await ws.vfs.batchWrite([
          ['/x', ENC.encode('x')],
          ['/y', ENC.encode('y')],
        ]),
      ).toEqual([null, null])
      expect(underWay).toEqual([1])
      expect(writes()).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('holds each file to every check of its own', async () => {
    // A read-only mount and a policy's refusal fail their own files before
    // the request; the rest of the batch still lands.
    const rw = new RAMVFS()
    const asked = counted(rw)
    const ws = new Workspace({
      '/ro': [new RAMVFS(), MountMode.READ],
      '/rw': [rw, MountMode.WRITE],
    })
    ws.policies.add({
      preVfs(ctx: VfsContext): Action | null {
        return ctx.write && ctx.path.virtual === '/rw/no'
          ? { kind: 'deny', reason: 'sealed' }
          : null
      },
    })
    const failures = await ws.vfs.batchWrite([
      ['/ro/x', ENC.encode('x')],
      ['/rw/no', ENC.encode('no')],
      ['/rw/yes', ENC.encode('yes')],
    ])
    expect(failures[0]).toMatchObject({ code: 'EROFS' })
    expect(failures[1]).toBeInstanceOf(PolicyDenied)
    expect(failures[2]).toBeNull()
    expect(asked).toEqual([['/rw/yes']])
    expect(DEC.decode(await ws.vfs.read('/rw/yes'))).toBe('yes')
    expect(await ws.vfs.exists('/rw/no')).toBe(false)
  })

  it('fails every file on a store whose request is refused', async () => {
    const ws = mkWorkspace()
    await ws.vfs.write('/data/x', 'kept')
    const failures = await ws.vfs.batchWrite([
      ['/data/x', ENC.encode('lost')],
      ['/data/gone/y', ENC.encode('y')],
    ])
    expect(failures.map((f) => (f as { code?: string } | null)?.code)).toEqual(['ENOENT', 'ENOENT'])
    expect(DEC.decode(await ws.vfs.read('/data/x'))).toBe('kept')
  })

  it('never has two names of one file wait on each other', async () => {
    // A link and its target hold one name: the second write leaves the batch
    // and lands after the first, instead of waiting for a batch that waits
    // for it.
    const ws = mkWorkspace()
    await ws.vfs.write('/data/f', '')
    await ws.vfs.symlink('/data/link', 'f')
    const failures = await ws.vfs.batchWrite([
      ['/data/f', ENC.encode('one')],
      ['/data/link', ENC.encode('two')],
    ])
    expect(failures).toEqual([null, null])
    expect(['one', 'two']).toContain(DEC.decode(await ws.vfs.read('/data/f')))
  })
})
