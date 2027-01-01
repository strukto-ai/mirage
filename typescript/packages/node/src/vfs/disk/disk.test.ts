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

import { chmodSync, existsSync, realpathSync, statSync, symlinkSync } from 'node:fs'
import {
  chmod,
  mkdir,
  readFile,
  rename,
  symlink,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IndexType } from '@struktoai/mirage-core/cache/index/config'
import { mountView } from '@struktoai/mirage-core/commands/builtin/utils/links'
import { dispatchedReadTree, treeWalk } from '@struktoai/mirage-core/workspace/planner/walk'
import {
  CapacityState,
  ContentType,
  FileStat,
  FileType,
  LINK_TARGET_KEY,
  MetadataFields,
  MountMode,
  PathSpec,
  VFSName,
} from '@struktoai/mirage-core/types'
import { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import type { VFS } from '@struktoai/mirage-core/vfs/base'
import { VFSConfigError } from '@struktoai/mirage-core/vfs/errors'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { SharedStorageError } from '@struktoai/mirage-core/workspace/mount/errors'
import { ops, onLog } from '@struktoai/mirage-core/test-utils'
import { MountCore } from '@struktoai/mirage-core/mount/core'
import { copy as copyCore } from '../../core/disk/fs/copy.ts'
import { exists as existsCore } from '../../core/disk/fs/exists.ts'
import { stat as statCore } from '../../core/disk/fs/stat.ts'
import { rmR as rmRCore } from '../../core/disk/fs/rm.ts'
import { readStream as streamCore } from '../../core/disk/fs/stream.ts'
import { spec, tmpRoot } from '../../../tests/test-utils.ts'
import { ensureStream, primeStream } from '@struktoai/mirage-core/io/stream'
import type { ByteSource } from '@struktoai/mirage-core/io/types'
import type { Handed } from '@struktoai/mirage-core/vfs/types'
import { Workspace } from '../../workspace.ts'
import { DiskVFS } from './disk.ts'
import { S_IFLNK } from '@struktoai/mirage-core/stdlib/stat'

const DEC = new TextDecoder()

// The walk find and du take over this mount, through one workspace, which
// closes the mount when it closes.
async function shell(vfs: DiskVFS, ...lines: string[]): Promise<string[]> {
  const ws = new Workspace({ '/data': vfs })
  try {
    const out: string[] = []
    for (const line of lines) out.push(DEC.decode((await ws.shell(line)).stdout))
    return out
  } finally {
    await ws.close()
  }
}

let root: string
let cleanup: () => void
let res: DiskVFS

beforeEach(() => {
  ;({ root, cleanup } = tmpRoot('mirage-diskvfs-'))
  res = new DiskVFS({ root })
})

afterEach(() => {
  cleanup()
})

describe('DiskVFS — one folder at one prefix', () => {
  const sameVfs = 'mount /b/: this VFS is already mounted at /a/; mount a separate VFS instead'
  const sameDisk = (): string => `mount /b/: disk:${realpathSync(root)} is already mounted at /a/`
  it.each([
    ['the same object', (): [DiskVFS, DiskVFS] => [res, res], (): string => sameVfs],
    [
      'another spelling',
      (): [DiskVFS, DiskVFS] => [res, new DiskVFS({ root: `${root}/` })],
      sameDisk,
    ],
    [
      'a link',
      (): [DiskVFS, DiskVFS] => {
        const link = join(root, 'link')
        symlinkSync(root, link)
        return [res, new DiskVFS({ root: link })]
      },
      sameDisk,
    ],
  ])('refuses %s on a folder already mounted', (_name, pair, message) => {
    const [first, second] = pair()
    const build = (): Workspace => new Workspace({ '/a': first, '/b': second })
    expect(build).toThrow(SharedStorageError)
    expect(build).toThrow(message())
  })

  it('moves no file onto itself that the root of its disk reaches too', async () => {
    const folder = realpathSync(root)
    await writeFile(join(folder, 'kept'), 'kept')
    const host = new DiskVFS({ root: '/' })
    const ws = new Workspace({ '/host': host, '/b': res }, { mode: MountMode.WRITE })
    try {
      const moved = await ws.shell(`mv /host${folder}/kept /b/kept`)
      expect([moved.exitCode, moved.stderrText]).toEqual([
        1,
        expect.stringContaining('are the same file'),
      ])
      expect(await readFile(join(folder, 'kept'), 'utf8')).toBe('kept')
    } finally {
      await ws.close()
    }
  })

  it('mounts a folder inside one already mounted', async () => {
    const ws = new Workspace({ '/a/b': new DiskVFS({ root: join(root, 'ccc') }), '/a': res })
    try {
      expect(ws.mount('/a/b').prefix).toBe('/a/b/')
    } finally {
      await ws.close()
    }
  })
})

describe('DiskVFS — identity', () => {
  it('exposes kind, vfsMd, root', () => {
    expect(res.name).toBe(VFSName.DISK)
    expect(typeof res.vfsMd).toBe('string')
    expect(res.root).toBe(realpathSync(root))
  })

  it('capacity reports a real quota (df numbers, not fabricated)', async () => {
    const cap = await res.capacity()
    expect(cap.state).toBe(CapacityState.QUOTA)
    expect(cap.total ?? 0).toBeGreaterThan(0)
    expect(cap.available ?? -1).toBeGreaterThanOrEqual(0)
    expect(cap.inodes ?? 0).toBeGreaterThan(0)
  })
})

describe('DiskVFS — fs methods', () => {
  it('write + read round-trip', async () => {
    await ops(res).write(spec('/x.txt'), new TextEncoder().encode('hello'))
    const data = await ops(res).read(spec('/x.txt'))
    expect(new TextDecoder().decode(data)).toBe('hello')
  })

  it('write does not create parent dirs', async () => {
    // A write is not `mkdir -p`: GNU reports ENOENT on a missing parent.
    await expect(
      ops(res).write(spec('/a/b/c.txt'), new TextEncoder().encode('deep')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('append concatenates', async () => {
    await ops(res).write(spec('/a.txt'), new TextEncoder().encode('1'))
    await ops(res).append(spec('/a.txt'), new TextEncoder().encode('2'))
    expect(new TextDecoder().decode(await ops(res).read(spec('/a.txt')))).toBe('12')
  })

  it('readdir returns full virtual paths sorted', async () => {
    await ops(res).write(spec('/b.txt'), new Uint8Array())
    await ops(res).write(spec('/a.txt'), new Uint8Array())
    expect(await ops(res).readdir(spec('/'))).toEqual(['/a.txt', '/b.txt'])
  })

  it('stat distinguishes files and directories', async () => {
    await ops(res).write(spec('/file.txt'), new TextEncoder().encode('x'))
    await ops(res).mkdir(spec('/dir'))
    const f = await ops(res).stat(spec('/file.txt'))
    expect(f.size).toBe(1)
    expect(f.type).not.toBe(FileType.DIRECTORY)
    const d = await ops(res).stat(spec('/dir'))
    expect(d.type).toBe(FileType.DIRECTORY)
  })

  it('projects only the requested stat metadata', async () => {
    const host = join(root, 'item.txt')
    await writeFile(host, 'data')
    const path = spec('/item.txt')
    const metadataFields = MetadataFields.BASIC | MetadataFields.MODIFIED | MetadataFields.MODE
    const row = await res.stat(path, { metadataFields })
    expect(row.modified).not.toBeNull()
    expect(row).toEqual(
      new FileStat({
        name: 'item.txt',
        type: FileType.FILE,
        size: 4,
        mode: statSync(host).mode & 0o7777,
        modified: row.modified,
      }),
    )

    const full = await res.stat(path)
    expect(full.modified).toBe(row.modified)
    expect(full.content).toBe(ContentType.TEXT)
    expect(full.atime).not.toBeNull()
    expect(full.ctime).not.toBeNull()
    expect(full.nlink).toBe(statSync(host).nlink)
    await writeFile(host, 'changed')
    expect((await res.stat(path, { metadataFields })).size).toBe(7)
  })

  it('keeps sizes and safe links in a basic listing', async () => {
    await writeFile(join(root, 'item.txt'), 'data')
    await symlink('item.txt', join(root, 'link'))
    await symlink('../outside', join(root, 'outside'))
    const listing = await res.readdir(spec('/'), { metadataFields: MetadataFields.BASIC })
    expect(listing.entries).toHaveLength(2)
    expect(listing.entries[0]).toEqual(
      new FileStat({ name: 'item.txt', type: FileType.FILE, size: 4 }),
    )
    expect(listing.entries[1]).toMatchObject({
      name: 'link',
      type: FileType.SYMLINK,
      extra: { [LINK_TARGET_KEY]: 'item.txt' },
      size: 'item.txt'.length,
    })
    expect(typeof listing.entries[1]?.modified).toBe('string')
  })

  it('exists() is truthy for created files and falsy for missing', async () => {
    await ops(res).write(spec('/p.txt'), new Uint8Array())
    expect(await existsCore(res.client, spec('/p.txt'))).toBe(true)
    expect(await existsCore(res.client, spec('/nope.txt'))).toBe(false)
  })

  it('mkdir + rmdir', async () => {
    await ops(res).mkdir(spec('/d'))
    expect(await existsCore(res.client, spec('/d'))).toBe(true)
    await ops(res).rmdir(spec('/d'))
    expect(await existsCore(res.client, spec('/d'))).toBe(false)
  })

  it('unlink removes a file', async () => {
    await ops(res).write(spec('/x'), new Uint8Array())
    await ops(res).unlink(spec('/x'))
    expect(await existsCore(res.client, spec('/x'))).toBe(false)
  })

  it('rename moves a file', async () => {
    await ops(res).write(spec('/a'), new TextEncoder().encode('A'))
    await ops(res).rename(spec('/a'), spec('/b'))
    expect(await existsCore(res.client, spec('/a'))).toBe(false)
    expect(new TextDecoder().decode(await ops(res).read(spec('/b')))).toBe('A')
  })

  it('copy duplicates a file', async () => {
    await ops(res).write(spec('/src'), new TextEncoder().encode('CP'))
    await copyCore(res.client, spec('/src'), spec('/dst'))
    expect(new TextDecoder().decode(await ops(res).read(spec('/dst')))).toBe('CP')
  })

  it('truncate shrinks a file', async () => {
    await ops(res).write(spec('/t'), new TextEncoder().encode('hello'))
    await ops(res).truncate(spec('/t'), 2)
    expect(new TextDecoder().decode(await ops(res).read(spec('/t')))).toBe('he')
  })

  it('rmR removes a directory recursively', async () => {
    await ops(res).mkdir(spec('/d'))
    await ops(res).write(spec('/d/x.txt'), new TextEncoder().encode('x'))
    await rmRCore(res.client, spec('/d'))
    expect(await existsCore(res.client, spec('/d'))).toBe(false)
  })

  it('stream yields file bytes', async () => {
    await ops(res).write(spec('/big'), new TextEncoder().encode('chunk'))
    const chunks: Uint8Array[] = []
    for await (const c of streamCore(res.client, spec('/big'))) chunks.push(c)
    expect(new TextDecoder().decode(chunks[0])).toBe('chunk')
  })
})

it.each(['replace', 'truncate'])(
  'head reads one open file across a disk change (%s)',
  async (change) => {
    const count = change === 'replace' ? 1048577 : 5
    const original = 'abc' + 'x'.repeat(count - 2)
    const host = join(root, 'file')
    await writeFile(host, original)
    const read = res.read.bind(res)
    vi.spyOn(res, 'read').mockImplementationOnce(async (...args) => {
      if (change === 'truncate') await truncate(host, 3)
      const data = await read(...args)
      if (change === 'truncate') return data
      const opened = await primeStream(ensureStream(data))
      const other = join(root, 'other')
      await writeFile(other, 'z'.repeat(original.length))
      await rename(other, host)
      return opened
    })
    const ws = new Workspace({ '/d': res })
    try {
      const result = await ws.shell(`head -c ${String(count)} /d/file`)
      expect(DEC.decode(result.stdout)).toBe(
        change === 'replace' ? original.slice(0, count) : 'abc',
      )
      expect(result.exitCode, DEC.decode(result.stderr)).toBe(0)
    } finally {
      await ws.close()
    }
  },
)

// A disk mount that counts its whole reads and its batches.
class CountedDisk extends DiskVFS {
  readonly reads: string[] = []
  readonly batches: string[][] = []

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    this.reads.push(path.virtual)
    return super.read(path, handed, offset, size)
  }

  override batchRead(
    paths: PathSpec[],
    limit: number,
    handed?: readonly Handed[],
    room: number | null = null,
  ): Promise<Map<string, Uint8Array>> {
    this.batches.push(paths.map((path) => path.virtual))
    return super.batchRead(paths, limit, handed, room)
  }
}

describe('DiskVFS walked a directory at a time', () => {
  it('declines projection for custom stat or readdir implementations', () => {
    expect(res.supportsMetadataProjection()).toBe(true)
    const stat = vi.spyOn(res, 'stat')
    expect(res.supportsMetadataProjection()).toBe(false)
    stat.mockRestore()
    const readdir = vi.spyOn(res, 'readdir')
    expect(res.supportsMetadataProjection()).toBe(false)
    readdir.mockRestore()
  })

  it.each([false, true])('reuses zero-TTL rows only for a sole writer (%s)', async (soleWriter) => {
    class UnsharedDisk extends DiskVFS {
      override readonly soleWriter = true
    }

    const hostFile = join(root, 'a')
    await writeFile(hostFile, 'old')
    const disk = soleWriter ? new UnsharedDisk({ root }) : res
    const ws = new Workspace({ '/d': disk }, { index: { type: IndexType.RAM, ttl: 0 } })
    try {
      const files = ws.vfs
      const readTree = dispatchedReadTree(files.dispatch, mountView(files), null, false)
      const lookup = vi.fn((path: PathSpec) => files.stat(path))
      const [readdir, stat] = treeWalk(readTree, (path) => files.readdir(path), lookup, false)
      expect(await readdir(PathSpec.fromStrPath('/d'))).toEqual(['/d/a'])

      if (!soleWriter) await writeFile(hostFile, 'longer')
      const row = await stat(PathSpec.fromStrPath('/d/a'))
      expect(row.size).toBe(soleWriter ? 3 : 6)
      expect(lookup).toHaveBeenCalledTimes(soleWriter ? 0 : 1)
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_walk_listed_a_directory_at_a_time_reads_each_file_once:
  // disk answers no subtree read, so the walk lists each directory on its
  // own, one level at a time. d/'s files a0..a5 and c0..c2 are one run, so the
  // batch a5's read sends holds c0 while the walk is down in b/, whose
  // seventeen folders are more listings than a command keeps: each is a
  // listing as a readdir's is, and the run with a batch out is the last to go,
  // so c0 is served from it, and every file is read once.
  it('reads each file once', async () => {
    const parent = [0, 1, 2, 3, 4, 5].map((i) => `a${String(i)}`).concat(['c0', 'c1', 'c2'])
    await mkdir(join(root, 'd'), { recursive: true })
    for (const name of parent) await writeFile(join(root, 'd', name), 'x\n')
    for (let i = 0; i < 17; i++) {
      const folder = join(root, 'd', 'b', `s${String(i).padStart(2, '0')}`)
      await mkdir(folder, { recursive: true })
      for (const name of ['f0', 'f1']) await writeFile(join(folder, name), 'x\n')
    }
    const vfs = new CountedDisk({ root })
    const [out] = await shell(vfs, 'grep -rc x /data/d')
    expect((out ?? '').split(':1\n').length - 1).toBe(43)
    const read = [...vfs.reads, ...vfs.batches.flat()]
    expect(new Set(read).size).toBe(read.length)
    expect(read).toHaveLength(43)
  })
})

describe('DiskVFS — getState / loadState round-trip', () => {
  it('snapshots files', async () => {
    await ops(res).write(spec('/__proto__'), new TextEncoder().encode('P'))
    await ops(res).write(spec('/a.txt'), new TextEncoder().encode('A'))
    await ops(res).mkdir(spec('/d'))
    await ops(res).write(spec('/d/b.txt'), new TextEncoder().encode('B'))

    const state = await res.getState()
    expect(Object.keys(state.files).sort()).toEqual(['__proto__', 'a.txt', 'd/b.txt'])
    expect(state).not.toHaveProperty('needsOverride')
    expect(state).not.toHaveProperty('redactedFields')

    const { root: root2, cleanup: c2 } = tmpRoot('mirage-diskvfs-load-')
    try {
      const res2 = new DiskVFS({ root: root2 })
      await res2.loadState(state)
      expect(new TextDecoder().decode(await ops(res2).read(spec('/__proto__')))).toBe('P')
      expect(new TextDecoder().decode(await ops(res2).read(spec('/a.txt')))).toBe('A')
      expect(new TextDecoder().decode(await ops(res2).read(spec('/d/b.txt')))).toBe('B')
    } finally {
      c2()
    }
  })

  it('preserves file mode across a state round-trip', async () => {
    await ops(res).write(spec('/f.txt'), new TextEncoder().encode('hi'))
    chmodSync(join(root, 'f.txt'), 0o640)
    const state = await res.getState()
    expect(state.modes?.['f.txt']).toBe(0o640)

    const { root: root2, cleanup: c2 } = tmpRoot('mirage-diskvfs-mode-')
    try {
      const res2 = new DiskVFS({ root: root2 })
      await res2.loadState(state)
      expect(statSync(join(root2, 'f.txt')).mode & 0o777).toBe(0o640)
    } finally {
      c2()
    }
  })

  it('refuses a captured file replaced by a link', async () => {
    // A copy reads each file after the state named it; one swapped for a
    // link to a host file in between must not be copied through.
    await ops(res).write(spec('/f.txt'), new TextEncoder().encode('mine'))
    const state = await res.getState()
    const { root: other, cleanup: c2 } = tmpRoot('mirage-diskvfs-swap-')
    try {
      const secret = join(other, 'secret')
      await writeFile(secret, 'host')
      await unlink(join(root, 'f.txt'))
      await symlink(secret, join(root, 'f.txt'))
      const dst = join(other, 'dst')
      await expect(new DiskVFS({ root: dst }).loadState(state)).rejects.toThrow()
      expect(existsSync(join(dst, 'f.txt'))).toBe(false)
    } finally {
      c2()
    }
  })
})

interface HostFixture {
  files: Record<string, string>
  directories: string[]
  symlinks: Record<string, string>
  visible_files: string[]
  hidden_paths: string[]
  links: Record<string, string>
}

describe('DiskVFS — shared host-link contract', () => {
  let fixture: HostFixture
  let vfs: DiskVFS

  beforeEach(async () => {
    fixture = JSON.parse(
      await readFile(
        new URL('../../../../../../integ/fixtures/disk/host-links.json', import.meta.url),
        'utf8',
      ),
    ) as HostFixture
    for (const [relative, text] of Object.entries(fixture.files)) {
      const full = join(root, relative)
      await mkdir(dirname(full), { recursive: true })
      await writeFile(full, text)
    }
    for (const relative of fixture.directories)
      await mkdir(join(root, relative), { recursive: true })
    for (const [relative, target] of Object.entries(fixture.symlinks))
      await symlink(target, join(root, relative))
    vfs = new DiskVFS({ root: join(root, 'root') })
  })

  it('uses the same visible tree for snapshots, find, du and the op table', async () => {
    expect(Object.keys((await vfs.getState()).files).sort()).toEqual(fixture.visible_files)
    expect(await shell(vfs, 'find /data -type f', 'du -sb /data')).toEqual([
      fixture.visible_files.map((p) => `/data/${p}\n`).join(''),
      '29\t/data\n',
    ])
    for (const [p, target] of Object.entries(fixture.links)) {
      expect(await statCore(vfs.client, spec(p))).toMatchObject({
        type: FileType.SYMLINK,
        extra: { [LINK_TARGET_KEY]: target },
      })
    }
    for (const p of [...fixture.hidden_paths, ...Object.keys(fixture.links)]) {
      expect(await existsCore(vfs.client, spec(p))).toBe(false)
      await expect(ops(vfs).read(spec(p))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(
        ops(vfs).write(spec(p), new TextEncoder().encode('changed')),
      ).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(await readFile(join(root, 'outside/secret.txt'), 'utf8')).toBe('outside\n')
  })

  it('reads a host link back through a kernel mount as a link', async () => {
    const ws = new Workspace({ '/': vfs })
    try {
      const core = new MountCore(ws.vfs)
      expect((await core.getattr('/file-link')).mode & 0o170000).toBe(S_IFLNK)
      expect(await core.readlink('/file-link')).toBe('plain.txt')
    } finally {
      await ws.close()
    }
  })

  it('keeps the same visible tree when the mount root is an alias', async () => {
    const alias = join(root, 'alias')
    await symlink(vfs.root, alias)
    const mounted = new DiskVFS({ root: alias })
    expect(await shell(mounted, 'du -sb /data')).toEqual(['29\t/data\n'])
    expect(Object.keys((await mounted.getState()).files).sort()).toEqual(fixture.visible_files)
  })

  it('requires an exact copy destination', async () => {
    await expect(
      copyCore(vfs.client, spec('/plain.txt'), spec('/destination')),
    ).rejects.toMatchObject({
      code: 'EISDIR',
    })
    expect(await readFile(join(root, 'outside/secret.txt'), 'utf8')).toBe('outside\n')
  })

  it.each(['escape', 'escape-dir/secret.txt', 'destination/plain.txt', '../outside/secret.txt'])(
    'refuses restoring through %s',
    async (relative) => {
      const before = statSync(join(root, 'outside/secret.txt')).mode
      await expect(
        vfs.loadState({
          type: 'disk',
          files: { [relative]: new TextEncoder().encode('changed') },
          modes: { [relative]: 0o600 },
        }),
      ).rejects.toThrow()
      expect(statSync(join(root, 'outside/secret.txt')).mode).toBe(before)
      expect(await readFile(join(root, 'outside/secret.txt'), 'utf8')).toBe('outside\n')
    },
  )

  it('creates missing restore parents and applies modes', async () => {
    await vfs.loadState({
      type: 'disk',
      files: { 'new/deep/file': new TextEncoder().encode('restored') },
      modes: { 'new/deep/file': 0o640 },
    })
    const target = join(root, 'root/new/deep/file')
    expect(await readFile(target, 'utf8')).toBe('restored')
    expect(statSync(target).mode & 0o777).toBe(0o640)
  })

  it('refuses absolute snapshot keys', async () => {
    const outside = join(root, 'outside/secret.txt')
    await expect(
      vfs.loadState({ type: 'disk', files: { [outside]: new TextEncoder().encode('changed') } }),
    ).rejects.toThrow(/relative/)
    expect(await readFile(outside, 'utf8')).toBe('outside\n')
  })

  it('does not stat unreadable symlink targets during snapshot capture', async () => {
    await chmod(join(root, 'outside'), 0)
    try {
      expect(Object.keys((await vfs.getState()).files).sort()).toEqual(fixture.visible_files)
    } finally {
      await chmod(join(root, 'outside'), 0o700)
    }
  })

  it('does not report unreadable trees as absent or empty', async () => {
    await chmod(join(root, 'root/lib'), 0)
    try {
      const file = PathSpec.fromStrPath('/data/lib/a.txt', 'lib/a.txt')
      const directory = PathSpec.fromStrPath('/data/lib', 'lib')
      await expect(existsCore(vfs.client, file)).rejects.toMatchObject({
        code: 'EACCES',
        message: file.virtual,
      })
      await expect(ops(vfs).readdir(directory)).rejects.toMatchObject({
        code: 'EACCES',
        message: directory.virtual,
      })
    } finally {
      await chmod(join(root, 'root/lib'), 0o700)
    }
  })
})

describe('DiskVFS — folder versions knob', () => {
  it.each(['no', 1, null])('folderVersions must be a boolean (%s)', (value) => {
    const fresh = join(root, 'never-made')
    expect(() => new DiskVFS({ root: fresh, folderVersions: value as unknown as boolean })).toThrow(
      new VFSConfigError('disk: folder_versions: must be a boolean'),
    )
    expect(existsSync(fresh)).toBe(false)
  })
})

describe('DiskVFS — cp of a file it may not use', () => {
  // GNU (coreutils 9.7) opens the source for reading, then creates the
  // destination, and names whichever one refused.
  it.skipIf(process.getuid?.() === 0)('names the operand that refused', async () => {
    await writeFile(join(root, 'secret'), 'x\n')
    await writeFile(join(root, 'plain'), 'y\n')
    await mkdir(join(root, 'ro'))
    await chmod(join(root, 'secret'), 0)
    await chmod(join(root, 'ro'), 0o555)
    const ws = new Workspace({ '/data': [res, MountMode.WRITE] as const })
    try {
      const unreadable = await ws.shell('cp /data/secret /data/copy')
      const unwritable = await ws.shell('cp /data/plain /data/ro/x')
      expect(unreadable.exitCode).toBe(1)
      expect(DEC.decode(unreadable.stderr)).toBe(
        "cp: cannot open '/data/secret' for reading: Permission denied\n",
      )
      expect(existsSync(join(root, 'copy'))).toBe(false)
      expect(unwritable.exitCode).toBe(1)
      expect(DEC.decode(unwritable.stderr)).toBe(
        "cp: cannot create regular file '/data/ro/x': Permission denied\n",
      )
    } finally {
      await chmod(join(root, 'secret'), 0o644)
      await chmod(join(root, 'ro'), 0o755)
      await ws.close()
    }
  })
})

describe('DiskVFS — cp -r past a folder it may not open', () => {
  // GNU (coreutils 9.7): `cp: cannot access 'src/locked': Permission
  // denied`, dst/locked is made, every other entry copies, exit 1.
  it.skipIf(process.getuid?.() === 0)('names the folder and copies the rest', async () => {
    await mkdir(join(root, 'src', 'locked'), { recursive: true })
    await mkdir(join(root, 'src', 'open'))
    await writeFile(join(root, 'src', 'locked', 'x.txt'), 'x\n')
    await writeFile(join(root, 'src', 'open', 'y.txt'), 'y\n')
    await writeFile(join(root, 'src', 'z.txt'), 'z\n')
    await chmod(join(root, 'src', 'locked'), 0)
    const ws = new Workspace({ '/data': [res, MountMode.WRITE] as const })
    try {
      const io = await ws.shell('cp -r /data/src /data/dst')
      expect(io.exitCode).toBe(1)
      expect(DEC.decode(io.stderr)).toBe(
        "cp: cannot access '/data/src/locked': Permission denied\n",
      )
      expect(statSync(join(root, 'dst', 'locked')).isDirectory()).toBe(true)
      expect(await readFile(join(root, 'dst', 'open', 'y.txt'), 'utf8')).toBe('y\n')
      expect(await readFile(join(root, 'dst', 'z.txt'), 'utf8')).toBe('z\n')
    } finally {
      await chmod(join(root, 'src', 'locked'), 0o755)
      await ws.close()
    }
  })
})

describe('DiskVFS — grep of a folder it may not open', () => {
  const folders = { shut: 0, others: 0o044, mine: 0o700, listed: 0o400 }

  // Outputs from GNU grep 3.11 (debian:stable-slim), not run as root.
  it.skipIf(process.getuid?.() === 0).each([
    [
      'grep -c foo shut others a',
      'a:1\n',
      'grep: shut: Permission denied\ngrep: others: Permission denied\n',
      2,
    ],
    ['grep -cs foo shut a', 'a:1\n', '', 2],
    ['grep -L foo shut', '', 'grep: shut: Permission denied\n', 2],
    ['grep -c -d skip foo shut a', 'a:1\n', 'grep: shut: Permission denied\n', 2],
    ['grep foo shut/', '', 'grep: shut/: Permission denied\n', 2],
    [
      'grep -c foo mine listed a',
      'mine:0\nlisted:0\na:1\n',
      'grep: mine: Is a directory\ngrep: listed: Is a directory\n',
      2,
    ],
    ['grep -c -d skip foo mine listed a', 'a:1\n', '', 0],
  ])('%s', async (line, stdout, stderr, status) => {
    await writeFile(join(root, 'a'), 'foo\n')
    for (const [name, mode] of Object.entries(folders)) {
      await mkdir(join(root, name))
      await writeFile(join(root, name, 'b'), 'foo\n')
      await chmod(join(root, name), mode)
    }
    const ws = new Workspace({ '/w': [res, MountMode.READ] as const })
    try {
      await ws.shell('cd /w')
      const ran = await ws.shell(line)
      expect([ran.stdoutText, ran.stderrText, ran.exitCode]).toEqual([stdout, stderr, status])
      await expect(ws.vfs.read('/w/shut')).rejects.toMatchObject({ code: 'EACCES' })
      await expect(ws.vfs.read('/w/listed')).rejects.toMatchObject({ code: 'EISDIR' })
    } finally {
      for (const name of Object.keys(folders)) await chmod(join(root, name), 0o755)
      await ws.close()
    }
  })
})

describe('DiskVFS capacity', () => {
  it.skipIf(process.getuid?.() === 0).each([false, true])(
    'reserves actual source bytes when copying from an unlisted folder (%s)',
    async (existing) => {
      const locked = join(root, 'locked')
      await mkdir(locked)
      await writeFile(join(locked, 'source'), 'abcde')
      await writeFile(join(root, 'plain'), '12')
      const destination = join(root, 'destination')
      if (existing) await writeFile(destination, 'Z')
      const data = new DiskVFS({ root, capacity: 4 })
      const ws = new Workspace({ '/d': [data, MountMode.WRITE] })
      try {
        await chmod(locked, 0o111)
        const refused = await ws.shell('cp /d/locked/source /d/destination')
        expect(refused.exitCode).toBe(1)
        expect(refused.stderrText).toContain('Permission denied')
        if (existing) expect(await readFile(destination, 'utf8')).toBe('Z')
        else expect(existsSync(destination)).toBe(false)
        expect(await readFile(join(locked, 'source'), 'utf8')).toBe('abcde')
      } finally {
        await chmod(locked, 0o755)
        await ws.close()
      }
    },
  )

  it.skipIf(process.getuid?.() === 0).each([4, 8])(
    'reserves counted growth when moving out of an unlisted folder (%i)',
    async (limit) => {
      const locked = join(root, 'locked')
      await mkdir(locked)
      await writeFile(join(locked, 'source'), 'abcde')
      await writeFile(join(root, 'plain'), '123')
      const data = new DiskVFS({ root, capacity: limit })
      const ws = new Workspace({ '/d': [data, MountMode.WRITE] })
      try {
        await chmod(locked, 0o333)
        const moved = await ws.shell('mv /d/locked/source /d/destination')
        expect(moved.exitCode).toBe(1)
        expect(moved.stderrText).toContain('Permission denied')
        expect((await data.capacity()).used).toBe(3)
        expect(data.usage?.used).toBe(3)
        expect(data.usage?.pending).toBe(0)
        expect(await readFile(join(locked, 'source'), 'utf8')).toBe('abcde')
        expect(existsSync(join(root, 'destination'))).toBe(false)
      } finally {
        await chmod(locked, 0o755)
        await ws.close()
      }
    },
  )

  it.skipIf(process.getuid?.() === 0).each([0, 0o755])(
    'recounts bytes made visible by owner access in setattr (%i)',
    async (mode) => {
      const locked = join(root, 'locked')
      await mkdir(locked)
      await writeFile(join(locked, 'known'), 'x'.repeat(100))
      await writeFile(join(root, 'plain'), '123')
      const data = new DiskVFS({ root, capacity: 4 })
      try {
        await chmod(locked, 0o111)
        expect((await data.capacity()).used).toBe(3)
        await data.setattr(PathSpec.fromStrPath('/locked'), { mode })
        await data.unlink(PathSpec.fromStrPath('/locked/known'))
        expect(data.usage?.used).toBe(3)
        await expect(
          data.write(PathSpec.fromStrPath('/new'), new TextEncoder().encode('12')),
        ).rejects.toMatchObject({ code: 'EDQUOT' })
      } finally {
        await chmod(locked, 0o755)
        await data.close()
      }
    },
  )

  it.skipIf(process.getuid?.() === 0)(
    'does not exempt new files when a skipped directory name is reused',
    async () => {
      const locked = join(root, 'locked')
      await mkdir(locked)
      await writeFile(join(locked, 'known'), 'x'.repeat(100))
      await writeFile(join(root, 'plain'), '123')
      const data = new DiskVFS({ root, capacity: 4 })
      const ws = new Workspace({ '/d': [data, MountMode.WRITE] })
      try {
        await chmod(locked, 0o333)
        expect((await ws.shell('mv /d/locked /d/renamed; mkdir /d/locked')).exitCode).toBe(0)
        expect((await ws.shell('printf 12 > /d/locked/new')).exitCode).toBe(1)
        expect(existsSync(join(locked, 'new'))).toBe(false)
        expect((await ws.shell('printf 1 > /d/locked/new')).exitCode).toBe(0)
        expect(data.usage?.used).toBe(4)
      } finally {
        const renamed = join(root, 'renamed')
        await chmod(existsSync(renamed) ? renamed : locked, 0o755)
        await ws.close()
      }
    },
  )

  it.skipIf(process.getuid?.() === 0).each([
    [0o111, 'printf x > /d/locked/known'],
    [0o333, 'rm /d/locked/known'],
    [0o333, 'mv /d/locked/known /d/locked/other'],
    [0o333, 'mv /d/locked /d/renamed; printf x > /d/renamed/known'],
  ] as const)('never credits skipped bytes to other writes (%i, %s)', async (mode, command) => {
    const locked = join(root, 'locked')
    await mkdir(locked)
    await writeFile(join(locked, 'known'), 'x'.repeat(100))
    await writeFile(join(root, 'plain'), '123')
    const data = new DiskVFS({ root, capacity: 4 })
    const ws = new Workspace({ '/d': [data, MountMode.WRITE] })
    try {
      await chmod(locked, mode)
      const changed = await ws.shell(command)
      expect(changed.exitCode).toBe(1)
      expect(changed.stderrText).toContain('Permission denied')
      expect((await data.capacity()).used).toBe(3)
      expect(data.usage?.used).toBe(3)
      expect((await ws.shell('printf 12 > /d/new')).exitCode).toBe(1)
      expect(existsSync(join(root, 'new'))).toBe(false)
      expect((await ws.shell('printf 1 > /d/new')).exitCode).toBe(0)
      expect(data.usage?.used).toBe(4)
    } finally {
      await chmod(existsSync(locked) ? locked : join(root, 'renamed'), 0o755)
      await ws.close()
    }
  })

  it.skipIf(process.getuid?.() === 0).each([0, 0o400])(
    'counts past an unreadable folder on a capped root (%i)',
    async (mode) => {
      const locked = join(root, 'locked')
      await mkdir(locked)
      await writeFile(join(locked, 'hidden'), 'x'.repeat(100))
      const data = new DiskVFS({ root, capacity: 4 })
      const ws = new Workspace({ '/d': [data, MountMode.WRITE] })
      const debug = vi.fn()
      const stopLog = onLog('mirage.core.disk.fs.capacity', 'debug', debug)
      try {
        await chmod(locked, mode)
        const written = await ws.shell('printf hi > /d/a')
        const report = await ws.shell('df /d')
        expect([written.exitCode, report.exitCode]).toEqual([0, 0])
        expect(written.stderrText).toBe('')
        expect(report.stderrText).toBe('')
        expect(DEC.decode(report.stdout)).not.toContain(root)
        expect(debug).toHaveBeenCalledWith(expect.stringContaining(locked))
        expect(await readFile(join(root, 'a'), 'utf8')).toBe('hi')
        expect(data.usage?.used).toBe(2)
        expect((await ws.shell('printf abc > /d/b')).exitCode).toBe(1)
        const unreadable = await ws.shell('du /d')
        expect(unreadable.exitCode).toBe(1)
        expect(unreadable.stderrText).toContain('Permission denied')
        expect(unreadable.stderrText).not.toContain(root)
      } finally {
        await chmod(locked, 0o755)
        stopLog()
        await ws.close()
      }
    },
  )

  it('refuses a capacity that is not a size', () => {
    expect(() => new DiskVFS({ root: tmpRoot().root, capacity: '1.5MB' })).toThrow(
      new VFSConfigError('disk: capacity must be a size like 100MB, got "1.5MB"'),
    )
  })

  it('counts what the root holds and refuses growth', async () => {
    const root = tmpRoot().root
    await writeFile(join(root, 'pre'), 'xx')
    const data = new DiskVFS({ root, capacity: 12 })
    const ws = new Workspace({ '/d': [data, MountMode.WRITE] })
    expect((await ws.shell('printf 12345678 > /d/a')).exitCode).toBe(0)
    const refused = await ws.shell('printf 123 > /d/b')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderrText).toBe('bash: line 1: /d/b: Disk quota exceeded\n')
    expect((await ws.shell('rm /d/a; printf 1234567 > /d/b')).exitCode).toBe(0)
    expect((await ws.shell('cp /d/b /d/c')).exitCode).toBe(1)
    expect((await ws.shell('mv /d/b /d/c')).exitCode).toBe(0)
    expect((await ws.shell('truncate -s 13 /d/c')).exitCode).toBe(1)
    expect(data.usage?.used).toBe(9)
    await ws.close()
  })

  it('never passes its cap under parallel writers', async () => {
    const root = tmpRoot().root
    const data = new DiskVFS({ root, capacity: 10 })
    const ws = new Workspace({ '/d': [data, MountMode.WRITE] })
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => ws.shell(`printf 123 > /d/f${String(i)}`)),
    )
    expect(results.filter((r) => r.exitCode === 0).length).toBe(3)
    expect([data.usage?.used, data.usage?.pending]).toEqual([9, 0])
    await ws.close()
  })

  it('counts a write past mirage once the caches drop', async () => {
    const root = tmpRoot().root
    const data = new DiskVFS({ root, capacity: 10 })
    const ws = new Workspace({ '/d': [data, MountMode.WRITE] })
    expect((await ws.shell('printf 12345 > /d/a')).exitCode).toBe(0)
    await writeFile(join(root, 'native'), 'xxxxx')
    data.client.forget()
    expect((await ws.shell('printf 1 > /d/b')).exitCode).toBe(1)
    expect((await data.capacity()).used).toBe(10)
    await ws.close()
  })

  it('saves its capacity in its state only when capped', async () => {
    expect(
      (await new DiskVFS({ root: tmpRoot().root }).getState()).config?.capacity,
    ).toBeUndefined()
    expect(
      (await new DiskVFS({ root: tmpRoot().root, capacity: 10 }).getState()).config?.capacity,
    ).toBe(10)
  })
})

const SEARCHES = [
  'grep -rn needle .',
  'grep -rl needle .',
  'grep -rli NEEDLE .',
  'grep -rlw needle .',
  'grep -rc needle .',
  'grep -rL needle .',
  "grep -rn 'nee[d]le' .",
  'grep -rn absent .; echo status=$?',
  'rg -n needle',
  'rg -l needle .',
  'rg -il NEEDLE .',
  'rg -l --hidden needle .',
  'rg -n absent .; echo status=$?',
  "grep -rl --include='*.txt' needle .",
  "grep -rc --exclude='a*' needle .",
  'grep -rl --exclude-dir=d needle . d',
  'grep -rl -a needle .',
  "rg -l -g '*.txt' needle",
  "rg -l -g '!d/' needle . d",
  "rg -l -t txt -g '!b*' needle .",
  "rg -li -d 2 -t txt -g '!b*' --max-filesize 13 needle .",
  'rg -l --max-filesize 0 needle . a.txt',
  'rg -l --max-filesize 7 needle .',
  "rg -c --iglob '!D' needle .",
  'rg -l -a needle .',
  "cd d && rg -l -g '/c.txt' needle . ..",
  "cd d && rg -li -g '!/c.txt' needle . ..",
  'grep -rli --exclude-dir=d needle . d/.',
  "rg -li -g '!d' needle . d/.",
]

// A repository and a plain folder on `vfs`, each with a binary-extension file,
// and what each search answers in them: with no rule, with one that seals a
// file, and with one that seals a folder. The disk scan reads the plain folder
// and leaves the repository, with its marker, ignore file and hidden file, to
// the walk.
async function searched(vfs: VFS): Promise<[Workspace, [string, string, string, number][]]> {
  const ws = new Workspace({ '/': new RAMVFS(), '/w': vfs }, { mode: MountMode.WRITE })
  for (const top of ['repo', 'docs']) {
    const seeded = await ws.shell(
      `mkdir -p /w/${top}/d && cd /w/${top} && printf 'alpha needle\\n' > a.txt && printf 'beta\\n' > b.txt && printf 'x\\nNeedle two\\n' > d/c.txt && printf 'needle\\n' > d/e.npy`,
    )
    expect([seeded.stderrText, seeded.exitCode]).toEqual(['', 0])
  }
  const seeded = await ws.shell(
    "mkdir /w/repo/.git && cd /w/repo && printf 'needle hidden\\n' > .hidden && printf 'needle ignored\\n' > ignored.txt && printf 'ignored.txt\\n' > .gitignore",
  )
  expect([seeded.stderrText, seeded.exitCode]).toEqual(['', 0])
  for (const [session, sealed] of [
    ['sealed', 'b.txt'],
    ['walled', 'd'],
  ] as const) {
    ws.createSession(session, {
      profile: SessionProfile({
        commands: {
          '*': [
            'allow',
            {
              decision: 'deny',
              reason: session,
              paths: ['repo', 'docs'].map((top) => `/w/${top}/${sealed}`),
            },
          ],
        },
      }),
    })
  }
  const answers: [string, string, string, number][] = []
  for (const session of [undefined, 'sealed', 'walled']) {
    for (const top of ['repo', 'docs']) {
      for (const line of SEARCHES) {
        const ran = await ws.shell(
          `cd /w/${top} && ${line}`,
          session === undefined ? {} : { sessionId: session },
        )
        answers.push([line, ran.stdoutText, ran.stderrText, ran.exitCode])
      }
    }
  }
  return [ws, answers]
}

describe('searches narrowed by the disk scan', () => {
  it('answer as a full read does', async () => {
    const [ram, readAll] = await searched(new RAMVFS())
    const [disk, narrowed] = await searched(new DiskVFS({ root }))
    try {
      expect(narrowed).toEqual(readAll)
    } finally {
      await ram.close()
      await disk.close()
    }
  })

  it.each(['grep -rl needle .', 'rg -l needle .'])(
    'read only the files the scan names: %s',
    async (line) => {
      const vfs = new DiskVFS({ root })
      const [ws] = await searched(vfs)
      try {
        const read = vi.spyOn(vfs, 'read')
        const batch = vi.spyOn(vfs, 'batchRead')
        const ran = await ws.shell(`cd /w/docs && ${line}`)
        expect([ran.stderrText, ran.exitCode]).toEqual(['', 0])
        expect(ran.stdoutText).toContain('a.txt')
        const opened = new Set([
          ...read.mock.calls.map(([path]) => path.virtual),
          ...batch.mock.calls.flatMap(([paths]) => paths.map((path) => path.virtual)),
        ])
        expect(opened.has('/w/docs/b.txt')).toBe(false)
      } finally {
        await ws.close()
      }
    },
  )
})

describe('rg under a max depth', () => {
  it('scans no deeper than the walk goes', async () => {
    const vfs = new DiskVFS({ root })
    const ws = new Workspace({ '/': new RAMVFS(), '/w': vfs }, { mode: MountMode.WRITE })
    try {
      const seeded = await ws.shell(
        "mkdir -p /w/d/deep && printf 'needle\\n' > /w/d/a.txt && printf 'needle\\n' > /w/d/deep/b.txt",
      )
      expect([seeded.stderrText, seeded.exitCode]).toEqual(['', 0])
      const search = vi.spyOn(vfs, 'searchFiles')
      const shallow = await ws.shell('cd /w/d && rg -d 1 -l needle .')
      expect([shallow.stdoutText, shallow.exitCode]).toEqual(['./a.txt\n', 0])
      const deeper = await ws.shell('cd /w/d && rg -d 2 -l needle . | sort')
      expect(deeper.stdoutText).toBe('./a.txt\n./deep/b.txt\n')
      const [one, two] = search.mock.calls.map(([, query]) => query)
      if (one === undefined || two === undefined) throw new Error('missing file search query')
      expect([
        one.shouldSearchFile('a.txt'),
        one.shouldEnterDirectory('deep'),
        one.shouldSearchFile('deep/b.txt'),
      ]).toEqual([true, false, false])
      expect([two.shouldEnterDirectory('deep'), two.shouldSearchFile('deep/b.txt')]).toEqual([
        true,
        true,
      ])
      const limited = await ws.shell(
        "cd /w/d && rg -l -d 1 -t txt -g '!b*' --max-filesize 6 needle .",
      )
      expect([limited.stdoutText, limited.stderrText, limited.exitCode]).toEqual(['', '', 1])
      const bound = search.mock.calls[2]?.[1]
      if (bound === undefined) throw new Error('missing file search query')
      expect(bound.maxFilesize).toBe(6)
      expect([
        bound.shouldSearchFile('a.txt'),
        bound.shouldEnterDirectory('deep'),
        bound.shouldSearchFile('b.txt'),
        bound.shouldSearchFile('a.js'),
      ]).toEqual([true, false, false, false])
      for (const cmd of ['grep -rm0 needle .', 'rg -m0 needle .']) {
        const result = await ws.shell(`cd /w/d && ${cmd}`)
        expect([result.stdoutText, result.exitCode]).toEqual(['', 1])
      }
      // grep -m0 looks at no operand.
      expect(search).toHaveBeenCalledTimes(4)
      const filter = search.mock.calls.at(-1)?.[1]
      expect(filter?.shouldEnterDirectory('deep')).toBe(true)
      expect(filter?.shouldSearchFile('a.txt')).toBe(false)
    } finally {
      await ws.close()
    }
  })
})

it('takes no byte in a name that is not UTF-8', () => {
  // Node hands a path over as text, so the file would get another name.
  expect(new DiskVFS({ root: '/tmp' }).byteNames).toBe(false)
})
