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

import { describe, expect, it, vi } from 'vitest'
import { SPOOL_MEMORY_LIMIT } from '../io/constants.ts'
import { MountCore } from '../mount/core.ts'
import {
  ContentType,
  DEVICE_NUMBERS_KEY,
  FileStat,
  FileType,
  MountMode,
  PathSpec,
} from '../types.ts'
import { CHAR_MODE, DIR_MODE, DIR_SIZE, FILE_MODE, LINK_MODE } from '../utils/constants.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { VFS } from '../vfs/base.ts'
import { callsAs, setCurrentEvaluation } from '../context/session_context.ts'
import { EvaluationContext } from '../workspace/evaluation.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'
import { captureBinding, workspaceBridge, type WorkspaceBinding } from './binding.ts'
import { LISTING_ENTRY_CONCURRENCY } from './constants.ts'
import { parseMode } from './handles/index.ts'
import type { BridgeDispatchFn } from './types.ts'
import { RuntimeFiles } from './files.ts'
import { PrefixResolver } from './resolver.ts'

const enc = new TextEncoder()

describe('RuntimeFiles transport', () => {
  it('forwards read to dispatch read and returns bytes', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve(new Uint8Array([1, 2, 3])))
    const out = await new RuntimeFiles(dispatch).read('/ram/x.txt')
    expect(dispatch).toHaveBeenCalledWith('read', '/ram/x.txt', undefined, undefined, {})
    expect(Array.from(out)).toEqual([1, 2, 3])
  })

  it('guards a live view before and after operations while leaving cleanup available', async () => {
    const controller = new AbortController()
    const data = enc.encode('body')
    const dispatch = vi.fn<BridgeDispatchFn>(() => {
      controller.abort(new Error('revoked'))
      return Promise.resolve(data)
    })
    const files = new RuntimeFiles(dispatch)
    const live = files.withSignal(controller.signal)
    await expect(live.read('/ram/x')).rejects.toThrow('revoked')
    await expect(live.write('/ram/y', data)).rejects.toThrow('revoked')
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(await files.read('/ram/x')).toBe(data)
  })

  it('forwards a ranged and a raw read as the read attrs', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve(new Uint8Array([2])))
    const files = new RuntimeFiles(dispatch)
    await files.read('/ram/x.txt', { offset: 1, size: 1 })
    await files.read('/ram/x.txt', { raw: true })
    expect(dispatch.mock.calls.map((call) => call[4])).toEqual([
      { offset: 1, size: 1 },
      { raw: true },
    ])
  })

  it('forwards write to dispatch write with bytes and resolves void', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve(undefined))
    await new RuntimeFiles(dispatch).write('/ram/x.txt', new Uint8Array([9, 9]))
    const call = dispatch.mock.calls[0]
    if (call === undefined) throw new Error('unreachable')
    const [op, path, bytes] = call
    if (bytes === undefined) throw new Error('unreachable')
    expect(op).toBe('write')
    expect(path).toBe('/ram/x.txt')
    expect(Array.from(bytes)).toEqual([9, 9])
  })

  it('resolves each readdir name through stat', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op, path) => {
      if (op === 'readdir') return Promise.resolve(['/ram/a.txt', '/ram/sub'])
      return Promise.resolve(
        path === '/ram/sub'
          ? new FileStat({ name: 'sub', type: FileType.DIRECTORY })
          : new FileStat({
              name: 'a.txt',
              size: 4,
              type: FileType.FILE,
              content: ContentType.TEXT,
            }),
      )
    })
    const entries = await new RuntimeFiles(dispatch).readdir('/ram/')
    expect(entries).toEqual([
      { path: '/ram/a.txt', size: 4, isDir: false, mode: FILE_MODE, mtimeMs: 0 },
      { path: '/ram/sub', size: DIR_SIZE, isDir: true, mode: DIR_MODE, mtimeMs: 0 },
    ])
  })

  it('carries the owner and access time a stat gave on a listing row', async () => {
    // A guest placing a tree from one listing reads its owner and access
    // time off the row, so a listed file must not stat as owned by root.
    const dispatch = vi.fn<BridgeDispatchFn>((op) => {
      if (op === 'readdir') return Promise.resolve(['/ram/a.txt'])
      return Promise.resolve(
        new FileStat({
          name: 'a.txt',
          size: 4,
          type: FileType.FILE,
          content: ContentType.TEXT,
          uid: 501,
          gid: 20,
          atime: '2001-02-03T04:05:06Z',
        }),
      )
    })
    const [row] = await new RuntimeFiles(dispatch).readdir('/ram/')
    expect([row?.uid, row?.gid, row?.atimeMs]).toEqual([501, 20, 981173106000])
  })

  // The projection is the file adapter's, so preview1, monty and Emscripten read
  // the same five facts instead of translating a FileStat three ways.
  it('projects one stat struct for every surface', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() =>
      Promise.resolve(
        new FileStat({
          name: 'a.txt',
          size: 4,
          type: FileType.FILE,
          content: ContentType.TEXT,
          mode: 0o700,
          modified: '2026-07-15T00:00:00Z',
        }),
      ),
    )
    expect(await new RuntimeFiles(dispatch).stat('/ram/a.txt')).toMatchObject({
      size: 4,
      isDir: false,
      mode: (FILE_MODE & ~0o7777) | 0o700,
      mtimeMs: 1784073600000,
    })
  })

  it('reports an unknown stamp as absent', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() =>
      Promise.resolve(
        new FileStat({ name: 'a.txt', size: 1, type: FileType.FILE, content: ContentType.TEXT }),
      ),
    )
    expect((await new RuntimeFiles(dispatch).stat('/ram/a.txt')).mtimeMs).toBeUndefined()
  })

  it('projects character type bits and logical device numbers', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() =>
      Promise.resolve(
        new FileStat({
          name: 'zero',
          type: FileType.CHAR_DEVICE,
          extra: { [DEVICE_NUMBERS_KEY]: [1, 5] },
        }),
      ),
    )
    expect(await new RuntimeFiles(dispatch).stat('/dev/zero')).toMatchObject({
      size: 0,
      isDir: false,
      mode: CHAR_MODE,
      rdev: 0x105,
    })
  })

  // lstat is one dispatcher question now, not a surface reaching past it: the
  // flag rides the dispatch, which answers a link's own row from the
  // node table and gates it exactly as it gates readlink.
  it('asks for the link row itself under nofollow', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() =>
      Promise.resolve(new FileStat({ name: 'lnk', size: 8, type: FileType.SYMLINK })),
    )
    const st = await new RuntimeFiles(dispatch).stat('/ram/lnk', true)
    expect(dispatch).toHaveBeenCalledWith('stat', '/ram/lnk', undefined, undefined, {
      nofollow: true,
    })
    expect(st).toMatchObject({ size: 8, isDir: false, mode: LINK_MODE, isLink: true })
  })

  // A backend that slash-marks its directories has already said what the
  // entry is, so the file adapter does not pay a stat to hear it again.
  it('takes a trailing slash as the answer and skips the stat', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op) => {
      if (op === 'readdir') return Promise.resolve(['/ram/sub/'])
      throw new Error('stat should not be called')
    })
    expect(await new RuntimeFiles(dispatch).readdir('/ram/')).toEqual([
      { path: '/ram/sub/', size: 0, isDir: true },
    ])
  })

  // A dangling link, or an entry that vanished between the listing and
  // the stat, must not fail the whole listing.
  it('degrades a missing entry to a zero row', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op) => {
      if (op === 'readdir') return Promise.resolve(['/ram/gone'])
      return Promise.reject(Object.assign(new Error('nope'), { code: 'ENOENT' }))
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(await new RuntimeFiles(dispatch).readdir('/ram/')).toEqual([
        { path: '/ram/gone', size: 0, isDir: false },
      ])
      expect(warn).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
    }
  })

  // One record a remote API refuses must not cost the guest the whole
  // directory: the row rides unclassified and the guest's own open of
  // it reports the failure.
  it('keeps the listing when one entry stat fails', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op, path) => {
      if (op === 'readdir') return Promise.resolve(['/ram/a.txt', '/ram/bad.txt'])
      if (path === '/ram/bad.txt') return Promise.reject(new Error('upstream 502 Bad Gateway'))
      return Promise.resolve(new FileStat({ name: 'a.txt', size: 4, type: FileType.FILE }))
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const stdout = (['debug', 'log', 'info'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    )
    try {
      expect(await new RuntimeFiles(dispatch).readdir('/ram/')).toEqual([
        { path: '/ram/a.txt', size: 4, isDir: false, mode: FILE_MODE, mtimeMs: 0 },
        { path: '/ram/bad.txt', size: 0, isDir: false },
      ])
      expect(warn.mock.calls).toEqual([
        ['runtime files: readdir /ram/: stat /ram/bad.txt: Error: upstream 502 Bad Gateway'],
      ])
      for (const spy of stdout) expect(spy).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
    }
  })

  // A level read only spares the per-entry stats: one that fails for any
  // reason leaves the listing to them, as a mount that keeps no listings
  // does.
  it('stats each entry when the level read fails', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op) => {
      if (op === 'readdir') return Promise.resolve(['/ram/a.txt'])
      return Promise.resolve(new FileStat({ name: 'a.txt', size: 4, type: FileType.FILE }))
    })
    const readTree = vi.fn(() => Promise.reject(new Error('unexpected op read_tree')))
    const files = new RuntimeFiles(dispatch, undefined, null, null, null, [], readTree)
    expect(await files.readdir('/ram/')).toEqual([
      { path: '/ram/a.txt', size: 4, isDir: false, mode: FILE_MODE, mtimeMs: 0 },
    ])
    expect(readTree).toHaveBeenCalledTimes(1)
    expect(dispatch.mock.calls.map(([op]) => op)).toEqual(['readdir', 'stat'])
  })

  // An abort is the caller's outcome, not a failed level read: the listing
  // stops there instead of stat'ing each entry.
  it('stops at an abort its level read meets', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op) => {
      if (op === 'readdir') return Promise.resolve(['/ram/a.txt'])
      return Promise.resolve(new FileStat({ name: 'a.txt', size: 4, type: FileType.FILE }))
    })
    const readTree = vi.fn(() =>
      Promise.reject(Object.assign(new Error('execute aborted'), { name: 'AbortError' })),
    )
    const files = new RuntimeFiles(dispatch, undefined, null, null, null, [], readTree)
    await expect(files.readdir('/ram/')).rejects.toThrow('execute aborted')
    expect(dispatch.mock.calls.map(([op]) => op)).toEqual(['readdir'])
  })

  it('still fails when the listing itself fails', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.reject(new Error('401 Unauthorized')))
    await expect(new RuntimeFiles(dispatch).readdir('/ram/')).rejects.toThrow('401 Unauthorized')
  })

  // On a mount that keeps no listing index every classifying stat is a
  // backend request, so a large directory must not fire them together.
  it('stats at most LISTING_ENTRY_CONCURRENCY entries at once', async () => {
    let inFlight = 0
    let peak = 0
    const names = Array.from({ length: 100 }, (_, i) => `/ram/${String(i)}.json`)
    const dispatch = vi.fn<BridgeDispatchFn>(async (op) => {
      if (op === 'readdir') return names
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight -= 1
      return new FileStat({ name: 'x', size: 1, type: FileType.FILE })
    })
    const entries = await new RuntimeFiles(dispatch).readdir('/ram/')
    expect(entries).toHaveLength(100)
    expect(peak).toBe(LISTING_ENTRY_CONCURRENCY)
  })

  // A guest that only wants names pays for the listing and nothing else,
  // the way a POSIX readdir costs one call.
  it('stats nothing when asked for names only', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op) => {
      if (op === 'readdir') return Promise.resolve(['/ram/a.txt', '/ram/sub/'])
      throw new Error('stat should not be called')
    })
    expect(await new RuntimeFiles(dispatch).readdir('/ram/', false)).toEqual([
      { path: '/ram/a.txt', size: 0, isDir: false },
      { path: '/ram/sub/', size: 0, isDir: true },
    ])
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  // The mark is the name plane's, since no backend listing reports a
  // link, and a marked row is the link's own, as a guest's lstat reads
  // it: the node table answers, no backend.
  it('marks the names the resolver calls links, with their own rows', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op, _path, _bytes, _dst, attrs) => {
      if (op === 'readdir') return Promise.resolve(['/ram/lnk', '/ram/a.txt'])
      if (attrs?.nofollow === true)
        return Promise.resolve(new FileStat({ name: 'lnk', size: 8, type: FileType.SYMLINK }))
      return Promise.resolve(
        new FileStat({ name: 'x', size: 2, type: FileType.FILE, content: ContentType.TEXT }),
      )
    })
    const resolver = new PrefixResolver(
      () => ['/ram/'],
      () => new Set(['lnk']),
    )
    expect(await new RuntimeFiles(dispatch, resolver).readdir('/ram/')).toEqual([
      { path: '/ram/lnk', size: 8, isDir: false, mode: LINK_MODE, mtimeMs: 0, isLink: true },
      { path: '/ram/a.txt', size: 2, isDir: false, mode: FILE_MODE, mtimeMs: 0 },
    ])
  })

  // Every shape a backend answers in reaches the same mark: the name is
  // the part they agree on.
  it('marks a link whatever shape the entry arrived in', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op) => {
      if (op === 'readdir') return Promise.resolve(['lnk', '/ram/dirlink/'])
      return Promise.reject(Object.assign(new Error('nope'), { code: 'ENOENT' }))
    })
    const resolver = new PrefixResolver(
      () => ['/ram/'],
      () => new Set(['lnk', 'dirlink']),
    )
    expect(await new RuntimeFiles(dispatch, resolver).readdir('/ram/')).toEqual([
      { path: 'lnk', size: 0, isDir: false, isLink: true },
      { path: '/ram/dirlink/', size: 0, isDir: true, isLink: true },
    ])
  })

  it('marks nothing when no link source was supplied', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op) => {
      if (op === 'readdir') return Promise.resolve(['/ram/lnk'])
      return Promise.resolve(
        new FileStat({ name: 'lnk', size: 0, type: FileType.FILE, content: ContentType.TEXT }),
      )
    })
    const entries = await new RuntimeFiles(dispatch, new PrefixResolver(() => ['/ram/'])).readdir(
      '/ram/',
    )
    expect(entries).toEqual([
      { path: '/ram/lnk', size: 0, isDir: false, mode: FILE_MODE, mtimeMs: 0 },
    ])
  })

  // The target rides the `dst` slot: it is the op's second string and a
  // link stores it verbatim, so there is nothing a separate slot would
  // say.
  it('forwards symlink to dispatch symlink with the target', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve(undefined))
    await new RuntimeFiles(dispatch).symlink('/ram/link', '../t.txt')
    expect(dispatch).toHaveBeenCalledWith('symlink', '/ram/link', undefined, '../t.txt')
  })

  it('forwards readlink and returns the target', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve('../t.txt'))
    const out = await new RuntimeFiles(dispatch).readlink('/ram/link')
    expect(dispatch).toHaveBeenCalledWith('readlink', '/ram/link')
    expect(out).toBe('../t.txt')
  })

  it('forwards setattr with the fields it was given', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve(undefined))
    await new RuntimeFiles(dispatch).setattr('/ram/f', { mode: 0o600, nofollow: true })
    expect(dispatch).toHaveBeenCalledWith('setattr', '/ram/f', undefined, undefined, {
      mode: 0o600,
      nofollow: true,
    })
  })

  it('rethrows dispatch errors', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.reject(new Error('boom')))
    await expect(new RuntimeFiles(dispatch).read('/x')).rejects.toThrow(/boom/)
  })

  // A bridge answer of the wrong shape is a TypeError, never a value a
  // guest encoder would then misread.
  it.each<[string, unknown, (vfs: RuntimeFiles) => Promise<unknown>, RegExp]>([
    ['read', 'not bytes', (vfs) => vfs.read('/x'), /./],
    ['readdir', { not: 'array' }, (vfs) => vfs.readdir('/x'), /./],
    ['a readdir entry', [{ path: '/x' }], (vfs) => vfs.readdir('/x'), /./],
    ['write', 'unexpected', (vfs) => vfs.write('/x', new Uint8Array([1])), /./],
    ['stat', { size: 4 }, (vfs) => vfs.stat('/ram/a.txt'), /bad shape/],
    ['readlink', 7, (vfs) => vfs.readlink('/ram/link'), /expected string/],
  ])('refuses a %s answer of the wrong shape', async (_op, answer, call, message) => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve(answer as never))
    const refused = call(new RuntimeFiles(dispatch))
    await expect(refused).rejects.toThrow(TypeError)
    await expect(refused).rejects.toThrow(message)
  })

  it('forwards truncate as its own op, never a write', async () => {
    // The bridge used to lack the verb, so quickjs faked it with write:
    // the op log recorded the wrong op and a backend with a native
    // truncate got a whole-file write instead.
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve(undefined))
    const vfs = new RuntimeFiles(dispatch)
    await vfs.truncate('/ram/old.txt')
    expect(dispatch.mock.calls.map((c) => [c[0], c[1]])).toEqual([['truncate', '/ram/old.txt']])
  })
})

describe('RuntimeFiles routing', () => {
  const noop = vi.fn<BridgeDispatchFn>(() => Promise.resolve(undefined))

  it('normalizes prefixes to a trailing slash, longest first', () => {
    const vfs = new RuntimeFiles(noop, new PrefixResolver(() => ['/a', '/a/deep/', '/b']))
    expect(vfs.prefixes()).toEqual(['/a/deep/', '/a/', '/b/'])
  })

  it('picks the longest matching mount, and the prefix itself counts', () => {
    const vfs = new RuntimeFiles(noop, new PrefixResolver(() => ['/a', '/a/deep']))
    expect(vfs.mountOf('/a/deep/x')).toBe('/a/deep/')
    expect(vfs.mountOf('/a/deep')).toBe('/a/deep/')
    expect(vfs.mountOf('/a/x')).toBe('/a/')
    expect(vfs.mountOf('/elsewhere')).toBeNull()
  })

  it('answers no mount when none are wired', () => {
    expect(new RuntimeFiles(noop).mountOf('/a/x')).toBeNull()
  })

  it('refuses a rename whose ends are on different mounts', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve(undefined))
    const vfs = new RuntimeFiles(dispatch, new PrefixResolver(() => ['/a', '/b']))
    await expect(vfs.rename('/a/x', '/b/x')).rejects.toMatchObject({ code: 'EXDEV' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('dispatches a rename within one mount', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve(undefined))
    await new RuntimeFiles(dispatch, new PrefixResolver(() => ['/a'])).rename('/a/x', '/a/y')
    expect(dispatch).toHaveBeenCalledWith('rename', '/a/x', undefined, '/a/y')
  })
})

// A dispatcher over an empty world, or one where every op is refused.
function world(refusal?: Error): { vfs: RuntimeFiles } {
  const dispatch = vi.fn<BridgeDispatchFn>((_op, path) =>
    Promise.reject(refusal ?? Object.assign(new Error(path), { code: 'ENOENT' })),
  )
  return { vfs: new RuntimeFiles(dispatch, new PrefixResolver(() => ['/data/'])) }
}

const F = '/data/f'

describe('RuntimeFiles guest rules', () => {
  it('serves the mounted paths, and every path when none are wired', () => {
    const scoped = new RuntimeFiles(vi.fn(), new PrefixResolver(() => ['/data/']))
    expect(scoped.serves('/data/a.txt')).toBe(true)
    expect(scoped.serves('/tmp/a.txt')).toBe(false)
    expect(new RuntimeFiles(vi.fn()).serves('/tmp/a.txt')).toBe(true)
  })

  // The dispatcher follows a link outside every mount, so what is
  // reached through one is the workspace's too.
  it('serves a path reached through a link outside every mount', () => {
    const links = (directory: string): Set<string> =>
      directory === '/' ? new Set(['alias']) : new Set<string>()
    const files = new RuntimeFiles(vi.fn(), new PrefixResolver(() => ['/data/'], links))
    expect(files.serves('/alias')).toBe(true)
    expect(files.serves('/alias/inner.txt')).toBe(true)
    expect(files.serves('/tmp/a.txt')).toBe(false)
  })

  it('opens structure to view_stat and withholds content', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op, path) => {
      if (op === 'stat') {
        if (path === '/data/a.txt' || path === '/.bash_history') {
          return Promise.resolve(new FileStat({ name: path, size: 1, type: FileType.FILE }))
        }
      }
      const listed = ['/', '/parent/', '/.bash_history/']
      if (op === 'readdir' && listed.includes(path)) return Promise.resolve([])
      return Promise.reject(Object.assign(new Error(path), { code: 'ENOENT' }))
    })
    const vfs = new RuntimeFiles(dispatch, new PrefixResolver(() => ['/data/']))
    expect((await vfs.viewStat('/data/a.txt'))?.isDir).toBe(false)
    expect(await vfs.viewStat('/parent')).toMatchObject({ isDir: true, mode: DIR_MODE })
    // A withheld file stays unseen though its mount lists it as empty,
    // the way the history mount does so a traversal never descends.
    expect(await vfs.viewStat('/.bash_history')).toBeNull()
  })

  // A backend that will not answer has said nothing about whether the
  // path is there, and "not there" is the one answer a guest cannot
  // tell from the truth.
  it('reads a refusal as itself, never as an absence', async () => {
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' })
    const { vfs } = world(denied)
    await expect(vfs.statOrNull(F)).rejects.toBe(denied)
    await expect(vfs.listingOrNull(F)).rejects.toBe(denied)
    expect(await world().vfs.statOrNull(F)).toBeNull()
    expect(await world().vfs.listingOrNull(F)).toBeNull()
  })
})

describe('RuntimeFiles append', () => {
  it('ships only the tail when the mount takes an append', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>(() => Promise.resolve(undefined))
    await new RuntimeFiles(dispatch, new PrefixResolver(() => ['/a'])).append(
      '/a/x',
      enc.encode('tail'),
    )
    expect(dispatch.mock.calls.map((c) => c[0])).toEqual(['append'])
  })

  it('lets a real append failure propagate instead of writing whole', async () => {
    const dispatch = vi.fn<BridgeDispatchFn>((op) => {
      if (op === 'append') return Promise.reject(new Error('mount is read-only'))
      return Promise.resolve(undefined)
    })
    await expect(
      new RuntimeFiles(dispatch, new PrefixResolver(() => ['/a'])).append('/a/x', enc.encode('t')),
    ).rejects.toThrow(/read-only/)
    expect(dispatch.mock.calls.some((c) => c[0] === 'write')).toBe(false)
  })
})

describe('RuntimeFiles over a core', () => {
  it('lets an fstat see a change by path at once', async () => {
    // A change by path the guest makes past the core's own ops (utimes,
    // chmod, a whole-file write) reaches the files open there at once, as
    // fstat after utime(2) does. Mirrors test_files.py.
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/a.txt', enc.encode('abc'))
      const files = new RuntimeFiles(
        workspaceBridge(
          async (name, path, args, kwargs) =>
            (await ws.vfs.dispatch(name, PathSpec.fromStrPath(path), args, kwargs))[0],
        ),
        undefined,
        null,
        new MountCore(ws.vfs),
      )
      const fd = await files.open('/data/a.txt', parseMode('r'))
      try {
        await files.fstat(fd)
        const stamp = new Date(981173106 * 1000)
        await files.setattr('/data/a.txt', { mode: 0o600, mtime: stamp.toISOString() })
        const row = await files.fstat(fd)
        expect([row.mode & 0o777, row.mtimeMs]).toEqual([0o600, stamp.getTime()])
        await files.write('/data/a.txt', enc.encode('abcdef'))
        expect((await files.fstat(fd)).size).toBe(6)
        await files.append('/data/a.txt', enc.encode('gh'))
        expect((await files.fstat(fd)).size).toBe(8)
      } finally {
        await files.close(fd)
      }
    } finally {
      await ws.close()
    }
  })

  it('names on every row the mount serving its file now', async () => {
    // A guest numbers a file's device off the row alone, so each answer
    // carries the mount serving the file when it was asked, one added
    // mid-run included. Mirrors test_files.py.
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.mkdir('/data/sub')
      await ws.vfs.write('/data/sub/f', enc.encode('x'))
      const prefixes = ['/data/']
      const files = new RuntimeFiles(
        workspaceBridge(
          async (name, path, args, kwargs) =>
            (await ws.vfs.dispatch(name, PathSpec.fromStrPath(path), args, kwargs))[0],
        ),
        new PrefixResolver(() => prefixes),
        null,
        new MountCore(ws.vfs),
      )
      expect((await files.stat('/data/sub/f')).mount).toBe('/data/')
      const fd = await files.open('/data/sub/f', parseMode('r'))
      try {
        expect((await files.fstat(fd)).mount).toBe('/data/')
        prefixes.unshift('/data/sub/')
        expect((await files.stat('/data/sub/f')).mount).toBe('/data/sub/')
        // An open file keeps the device it opened on.
        expect((await files.fstat(fd)).mount).toBe('/data/')
      } finally {
        await files.close(fd)
      }
      const root = await files.viewStat('/')
      expect(root).not.toBeNull()
      expect(root?.mount).toBeUndefined()
    } finally {
      await ws.close()
    }
  })
})

/** A store with no pwrite whose write stops on an aborted signal, as an object store's streamed body does. */
class AbortableRAM extends RAMVFS {
  constructor() {
    super()
    Object.defineProperty(this, 'pwrite', { value: Reflect.get(VFS.prototype, 'pwrite') })
  }

  override write(...args: Parameters<RAMVFS['write']>): ReturnType<RAMVFS['write']> {
    args[2]?.throwIfAborted()
    return super.write(...args)
  }
}

/** An `AbortableRAM` whose next stat, once armed, answers only when the gate opens. */
class HeldStatRAM extends AbortableRAM {
  armed: Promise<void> | null = null
  private enter = (): void => undefined
  readonly entered = new Promise<void>((resolve) => (this.enter = resolve))

  override async stat(...args: Parameters<RAMVFS['stat']>): ReturnType<RAMVFS['stat']> {
    const row = await super.stat(...args)
    const gate = this.armed
    this.armed = null
    if (gate !== null) {
      this.enter()
      await gate
    }
    return row
  }
}

describe('RuntimeFiles open', () => {
  it('names the mount the open reached, a link retargeted while it waits included', async () => {
    // The handle is on the link's new target, so the device is the mount
    // that file is on. Mirrors test_files.py.
    const held = new HeldStatRAM()
    const ws = new Workspace({ '/a': held, '/b': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/a/f', enc.encode('a'))
      await ws.vfs.write('/b/f', enc.encode('b'))
      await ws.shell('ln -s /a/f /a/link')
      const files = new RuntimeFiles(
        workspaceBridge(
          async (name, path, args, kwargs) =>
            (await ws.vfs.dispatch(name, PathSpec.fromStrPath(path), args, kwargs))[0],
        ),
        new PrefixResolver(() => ['/a/', '/b/']),
        null,
        new MountCore(ws.vfs),
      )
      let go = (): void => undefined
      held.armed = new Promise<void>((resolve) => (go = resolve))
      const opening = files.open('/a/link', parseMode('r'))
      await held.entered
      await ws.shell('rm /a/link; ln -s /b/f /a/link')
      go()
      const fd = await opening
      try {
        expect(new TextDecoder().decode(await files.pread(fd, 0, 1))).toBe('b')
        expect((await files.fstat(fd)).mount).toBe('/b/')
      } finally {
        await files.close(fd)
      }
    } finally {
      await ws.close()
    }
  })
})

describe('RuntimeFiles landing', () => {
  it('lands what a stopped run wrote, its abort notwithstanding', async () => {
    const store = new AbortableRAM()
    const ws = new Workspace({ '/data/': store }, { mode: MountMode.WRITE })
    const stop = new AbortController()
    const files = new RuntimeFiles(
      vi.fn<BridgeDispatchFn>(),
      new PrefixResolver(() => ['/data/']),
      null,
      new MountCore(ws.vfs),
      stop.signal,
    )
    const evaluation = new EvaluationContext(ws.getSession(ws.sessionManager.defaultId))
    evaluation.frame.abortSignal = stop.signal
    await setCurrentEvaluation(evaluation, async () => {
      const fd = await files.open('/data/out.txt', parseMode('w'))
      await files.pwrite(fd, 0, enc.encode('kept'))
      stop.abort()
      await files.close(fd)
    })
    expect(new TextDecoder().decode(store.store.files.get('/out.txt'))).toBe('kept')
  })

  it('streams what a stopped run wrote beside its cancelled calls, as the run builds its files', async () => {
    const store = new HeldStatRAM()
    const ws = new Workspace({ '/data/': store }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/slow', new Uint8Array())
      const stop = new AbortController()
      const context = ws.runtimeContext()
      const evaluation = new EvaluationContext(ws.getSession(ws.sessionManager.defaultId))
      evaluation.frame.abortSignal = stop.signal
      const binding = Reflect.get(ws, 'runtimeBinding') as WorkspaceBinding
      // A run's files dispatch as the run itself, its abort included.
      const run = { ...context.caller, evaluation }
      const captured = captureBinding(binding, { ctx: { vfs: ws.vfs } }, run)
      const files = callsAs(run, () => RuntimeFiles.of(captured.ctx, binding))()
      if (files === null) throw new Error('expected the run its files')
      const guest = files.withSignal(stop.signal)
      const fd = await guest.open('/data/out.txt', parseMode('w'))
      const kept = Uint8Array.from({ length: 2 * SPOOL_MEMORY_LIMIT }, (_, i) => i % 256)
      await guest.pwrite(fd, 0, kept)
      let go = (): void => undefined
      store.armed = new Promise<void>((resolve) => (go = resolve))
      // Refused at the stop, which may come well before the close is done.
      const refused = expect(guest.stat('/data/slow')).rejects.toThrow()
      await store.entered
      stop.abort()
      await guest.close(fd)
      go()
      await refused
      expect(Buffer.compare(store.store.files.get('/out.txt') ?? new Uint8Array(), kept)).toBe(0)
    } finally {
      await ws.close()
    }
  })
})
