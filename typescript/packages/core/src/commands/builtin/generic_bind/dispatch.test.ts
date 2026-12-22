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

import { expect, it, vi } from 'vitest'
import { CacheManager } from '../../../cache/manager.ts'
import { commandStarted, commandScope } from '../../../cache/index/scope.ts'
import { command } from '../../config.ts'
import { SPECS } from '../../spec/index.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { setMountGate } from '../../../context/session_context.ts'
import { BUILDERS } from './builders/index.ts'
import { ALL_COMMANDS } from '../../../policy/builtin/output_cap.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { runDispatch } from './dispatch.ts'
import { FileStat, FileType, Limit, MetadataFields, MountMode, PathSpec } from '../../../types.ts'
import { BaseVFS } from '../../../vfs/base.ts'
import type { Handed, ReadDirOptions } from '../../../vfs/types.ts'
import { eacces, enoent } from '../../../errors/fs.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Policy } from '../../../policy/base.ts'
import { SESSION_SCOPED, type SessionScopedMixin } from '../../../policy/mixin.ts'
import { SessionProfile } from '../../../policy/profile.ts'

it('reads the output inside the running command', async () => {
  // A fresh mount trusts only the listings the running command made, so a
  // walk read lazily after the command ended was served stale ones.
  const seen: (number | null)[] = []
  async function* walk(): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    seen.push(commandStarted())
    yield new TextEncoder().encode('hit\n')
  }
  const dispatch = (() => Promise.reject(new Error('no op'))) as unknown as DispatchFn
  const [started, stdout] = await commandScope(async () => [
    commandStarted(),
    (
      await runDispatch(
        { name: 'grep', fn: () => [walk(), new IOResult()] },
        [],
        [],
        {},
        dispatch,
        '/',
      )
    )[0],
  ])
  expect([new TextDecoder().decode(stdout as Uint8Array), seen]).toEqual(['hit\n', [started]])
})

class CachedRAM extends RAMVFS {
  override readonly cachesReads = true
}

it.each([false, true])(
  'caches relayed inputs and replacements (overwrite=%s)',
  async (overwrite) => {
    const enc = new TextEncoder()
    const left = new CachedRAM()
    const right = new CachedRAM()
    left.loadState({ type: 'ram', files: { '/input': enc.encode('z\na\n') } })
    right.loadState({ type: 'ram', files: { '/input': enc.encode('m\n') } })
    const ws = new Workspace({ '/a': left, '/b': right }, { cache: {}, mode: MountMode.WRITE })
    const command = 'sort /a/input /b/input'
    try {
      const result = await ws.shell(command + (overwrite ? ' -o /a/input' : ''))
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toEqual(enc.encode(overwrite ? '' : 'a\nm\nz\n'))
      expect(await ws.cache.get('/a/input')).toEqual(enc.encode(overwrite ? 'a\nm\nz\n' : 'z\na\n'))
      expect(await ws.cache.get('/b/input')).toEqual(enc.encode('m\n'))
      left.loadState({ type: 'ram', files: { '/input': enc.encode('changed\n') } })
      const again = await ws.shell(overwrite ? 'cat /a/input' : command)
      expect(again.stdout).toEqual(enc.encode('a\nm\nz\n'))
    } finally {
      await ws.close()
    }
  },
)

it('charges each mount its own limit in a du walk', async () => {
  // A du that reports no measurement leaves the line to this walk.
  const enc = new TextEncoder()
  const outer = new RAMVFS()
  const inner = new RAMVFS()
  for (let i = 0; i < 4; i++) outer.store.files.set(`/f${String(i)}`, enc.encode('x'))
  for (let i = 0; i < 3; i++) inner.store.files.set(`/g${String(i)}`, enc.encode('y'))
  const ws = new Workspace(
    {
      '/a': [outer, MountMode.WRITE, { [ALL_COMMANDS]: new Limit({ walkLimit: -1 }) }],
      '/a/b': [inner, MountMode.WRITE, { [ALL_COMMANDS]: new Limit({ walkLimit: 2 }) }],
    },
    { mode: MountMode.WRITE },
  )
  const spec = SPECS.du
  if (spec === undefined) throw new Error('Missing spec: du')
  for (const cmd of command({
    name: 'du',
    vfs: 'ram',
    spec,
    fn: (_accessor, paths) => [enc.encode(`0\t${paths[0]?.rawPath ?? ''}\n`), new IOResult()],
  }))
    ws.registry.mountFor('/a/b/x').register(cmd)
  try {
    const result = await ws.shell('du -a -b /a')
    const rows = new TextDecoder().decode(result.stdout).split('\n')
    expect(rows.filter((r) => r.includes('/a/f'))).toEqual(
      [0, 1, 2, 3].map((i) => `1\t/a/f${String(i)}`),
    )
    expect(rows.filter((r) => r.includes('/a/b/g'))).toHaveLength(2)
    expect(new TextDecoder().decode(result.stderr)).toBe(
      'du: /a/b: stopped after 2 files (walk_limit); narrow the path\n',
    )
    expect(result.exitCode).toBe(1)
  } finally {
    await ws.close()
  }
})

class RefusedListing extends RAMVFS {
  override readdir(path: PathSpec): Promise<FileStat[]> {
    return Promise.reject(eacces(path))
  }
}

it('du -x never lists a mount below the operand', async () => {
  const ws = new Workspace(
    { '/a': new RAMVFS(), '/a/b': new RefusedListing(), '/c': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  try {
    await ws.shell('echo aa > /a/f; echo d > /c/h')
    const result = await ws.shell('du -x /a /c')
    expect(new TextDecoder().decode(result.stdout)).toBe('8\t/a\n8\t/c\n')
    expect(new TextDecoder().decode(result.stderr)).toBe('')
    expect(result.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
})

// A RAM mount that answers the read stand-ins on its own. Mirrors `_Lines`
// in test_dispatch.py.
class Lines extends RAMVFS {
  readonly asked: string[] = []

  override firstLines(_path: PathSpec, n: number, _handed?: Handed): Promise<Uint8Array> {
    this.asked.push(`firstLines ${String(n)}`)
    return Promise.resolve(new TextEncoder().encode('first\n'.repeat(n)))
  }

  override lastLines(_path: PathSpec, n: number, _handed?: Handed): Promise<Uint8Array> {
    this.asked.push(`lastLines ${String(n)}`)
    return Promise.resolve(new TextEncoder().encode('last\n'.repeat(n)))
  }

  override lineCount(_path: PathSpec, _handed?: Handed): Promise<number> {
    this.asked.push('lineCount')
    return Promise.resolve(42)
  }
}

class CachedLines extends Lines {
  override readonly cachesReads = true
}

function lines<T extends Lines>(vfs: T): T {
  vfs.loadState({ type: 'ram', files: { '/f': new TextEncoder().encode('a\nb\nc\n') } })
  return vfs
}

it('asks the mount for head, tail and wc through the dispatcher', async () => {
  const vfs = lines(new Lines())
  const ws = new Workspace({ '/m': vfs })
  const dec = new TextDecoder()
  try {
    const out = [
      dec.decode((await ws.shell('head -n 2 /m/f')).stdout),
      dec.decode((await ws.shell('tail -n 1 /m/f')).stdout),
      dec.decode((await ws.shell('wc -l /m/f')).stdout),
    ]
    expect(out).toEqual(['first\nfirst\n', 'last\n', '42 /m/f\n'])
    expect(vfs.asked).toEqual(['firstLines 2', 'lastLines 1', 'lineCount'])
  } finally {
    await ws.close()
  }
})

it('refuses the stand-ins through a link to a sealed file', async () => {
  const vfs = lines(new Lines())
  const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
  try {
    expect((await ws.shell('ln -s /m/f /m/l')).exitCode).toBe(0)
    await ws.setSessionProfile(
      ws.defaultSessionId,
      SessionProfile({
        commands: { '*': { decision: 'deny', reason: 'sealed', paths: ['/m/f'] } },
      }),
    )
    for (const line of ['head -n 2 /m/l', 'tail -n 1 /m/l', 'wc -l /m/l']) {
      const refused = await ws.shell(line)
      expect(refused.exitCode).toBe(1)
      expect(new TextDecoder().decode(refused.stderr)).toContain('Permission denied')
    }
    expect(vfs.asked).toEqual([])
  } finally {
    await ws.close()
  }
})

it('reads a cached file from the cache instead', async () => {
  const vfs = lines(new CachedLines())
  const ws = new Workspace({ '/m': vfs }, { cache: {} })
  const dec = new TextDecoder()
  try {
    await ws.shell('cat /m/f')
    const out = [
      dec.decode((await ws.shell('head -n 2 /m/f')).stdout),
      dec.decode((await ws.shell('tail -n 1 /m/f')).stdout),
      dec.decode((await ws.shell('wc -l /m/f')).stdout),
    ]
    expect(out).toEqual(['a\nb\n', 'c\n', '3 /m/f\n'])
    expect(vfs.asked).toEqual([])
  } finally {
    await ws.close()
  }
})

// Uncached stat/readdir only. One file has no measured size or date.
class SparseVFS extends BaseVFS {
  override readonly indexTtl = 0
  readonly sizes = new Map([
    ['empty', 0],
    ['large', 12],
    ['unknown', null],
  ])
  readonly listings: MetadataFields[] = []
  readonly stats: [string, MetadataFields][] = []

  constructor() {
    super({ name: 'sparse' })
  }

  override supportsMetadataProjection(): boolean {
    return true
  }

  protected file(key: string, fields: MetadataFields): FileStat {
    return new FileStat({
      name: key,
      type: FileType.FILE,
      size: fields & MetadataFields.SIZE ? (this.sizes.get(key) ?? null) : null,
      modified: key === 'empty' && fields & MetadataFields.MODIFIED ? '2020-01-01T00:00:00Z' : null,
      nlink: key === 'empty' && fields & MetadataFields.NLINK ? 3 : null,
      blocks: key === 'large' && fields & MetadataFields.BLOCKS ? 2 : null,
    })
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    const key = path.vfsPath
    if (!key) return Promise.resolve(new FileStat({ name: '/', type: FileType.DIRECTORY }))
    if (!this.sizes.has(key)) return Promise.reject(enoent(path))
    const fields = handed?.metadataFields ?? MetadataFields.ALL
    this.stats.push([key, fields])
    return Promise.resolve(this.file(key, fields))
  }

  override readdir(path: PathSpec, options?: ReadDirOptions): Promise<FileStat[]> {
    if (path.vfsPath) return Promise.reject(enoent(path))
    const fields = options?.metadataFields ?? MetadataFields.ALL
    this.listings.push(fields)
    return Promise.resolve(Array.from(this.sizes.keys(), (key) => this.file(key, fields)))
  }
}

const BASIC = MetadataFields.BASIC
const SIZED = BASIC | MetadataFields.SIZE
const NAMES = '/m/empty\n/m/large\n/m/unknown\n'

it.each([
  ['find /m -type f', BASIC, NAMES],
  ['find /m -size +0c -type f', SIZED, '/m/large\n'],
  ['find /m -type f -empty', SIZED, '/m/empty\n'],
  [
    'find /m -type f \\( -size +0c -o -mtime +1 \\)',
    SIZED | MetadataFields.MODIFIED,
    '/m/empty\n/m/large\n',
  ],
  ['find /m -type f -print', MetadataFields.ALL, NAMES],
  ['ls -1 /m', BASIC, 'empty\nlarge\nunknown\n'],
  ['tree -i --noreport /m', BASIC | MetadataFields.EXTRA, '/m\nempty\nlarge\nunknown\n'],
  ['du -sb /m', SIZED, '12\t/m\n'],
  ['du -s /m', SIZED | MetadataFields.BLOCKS, '5\t/m\n'],
  ['rg --files --no-ignore --sort path /m', BASIC, NAMES],
  ['rg --files --no-ignore --max-filesize 1 /m', SIZED, '/m/empty\n/m/unknown\n'],
])('uncached walk projects metadata for %s', async (line, fields, stdout) => {
  const vfs = new SparseVFS()
  const ws = new Workspace({ '/m': vfs })
  const dec = new TextDecoder()
  try {
    const result = await ws.shell(line)
    expect([result.exitCode, dec.decode(result.stdout), dec.decode(result.stderr)]).toEqual([
      0,
      stdout,
      '',
    ])
    expect(vfs.listings).toEqual([fields])
    // An unknown size is a valid answer, so -empty must neither match
    // it nor retry with a full stat.
    if (line === 'find /m -type f -empty') {
      expect(vfs.stats).toEqual(Array.from(vfs.sizes.keys(), (key) => [key, fields]))
    }
  } finally {
    await ws.close()
  }
})

it.each([
  ['-c %s /m/large', SIZED, '12\n'],
  ["-c '%n %s' /m/empty /m/unknown", SIZED, '/m/empty 0\n/m/unknown -\n'],
  ['-c %h /m/empty', BASIC | MetadataFields.NLINK, '3\n'],
  ['-c %Y /m/empty', BASIC | MetadataFields.MODIFIED, '1577836800\n'],
  ['-c %06s /m/large', MetadataFields.ALL, '000012\n'],
  ["-c '%s %q' /m/large", MetadataFields.ALL, '12 ?\n'],
  ['--printf %s /m/large', MetadataFields.ALL, '12'],
  ['-L -c %s /m/large', MetadataFields.ALL, '12\n'],
  ['-f -c %s /m/large', MetadataFields.ALL, '?\n'],
])('stat projects only simple formats for %s', async (args, fields, stdout) => {
  const vfs = new SparseVFS()
  const ws = new Workspace({ '/m': vfs })
  const dec = new TextDecoder()
  try {
    const result = await ws.shell('stat ' + args)
    expect([result.exitCode, dec.decode(result.stdout), dec.decode(result.stderr)]).toEqual([
      0,
      stdout,
      '',
    ])
    expect(new Set(vfs.stats.map(([, mask]) => mask))).toEqual(new Set([fields]))
  } finally {
    await ws.close()
  }
})

it('gives a policy installed during cache sizing a full stat', async () => {
  class Cached extends SparseVFS {
    override readonly cachesReads = true
  }
  const vfs = new Cached()
  const ws = new Workspace({ '/m': vfs }, { cache: {} })
  const seen: (number | null)[] = []
  const lookup = vi.spyOn(CacheManager.prototype, 'cachedSizes').mockImplementation((paths) => {
    ws.policies.add({
      postVfs(ctx) {
        if (
          ctx.call.name === 'stat' &&
          ctx.path.virtual === '/m/empty' &&
          ctx.result instanceof FileStat
        )
          seen.push(ctx.result.nlink)
        return null
      },
    })
    return Promise.resolve(paths.map(() => null))
  })
  try {
    const result = await ws.shell('stat -c %n /m/empty')
    expect([result.exitCode, result.stdoutText]).toEqual([0, '/m/empty\n'])
    expect(seen).toEqual([3])
    expect(vfs.stats).toEqual([
      ['empty', MetadataFields.BASIC],
      ['empty', MetadataFields.ALL],
    ])
  } finally {
    lookup.mockRestore()
    await ws.close()
  }
})

it.each([false, true])(
  'checks the session once for a projected stat (install observer=%s)',
  async (install) => {
    const vfs = new SparseVFS()
    const ws = new Workspace({ '/m': vfs })
    const seen: (number | null)[] = []
    const observer: Policy = {
      postVfs(ctx) {
        if (
          ctx.call.name === 'stat' &&
          ctx.path.virtual === '/m/empty' &&
          ctx.result instanceof FileStat
        )
          seen.push(ctx.result.nlink)
        return null
      },
    }
    let checks = 0
    const dormant: Policy & SessionScopedMixin = {
      [SESSION_SCOPED]: true,
      async wantsFor(method) {
        if (method === 'postVfs' && vfs.stats.at(-1)?.[1] === BASIC) {
          checks++
          if (install && checks === 1) {
            // Add an observer while this scope check is suspended.
            await Promise.resolve().then(() => {
              ws.policies.add(observer)
            })
          }
        }
        return false
      },
      postVfs() {
        return null
      },
    }
    ws.policies.add(dormant)
    try {
      const result = await ws.shell('stat -c %n /m/empty')
      expect([result.exitCode, result.stdoutText]).toEqual([0, '/m/empty\n'])
      expect(checks).toBe(1)
      expect(seen).toEqual(install ? [3] : [])
      const expected: [string, MetadataFields][] = [['empty', BASIC]]
      if (install) expected.push(['empty', MetadataFields.ALL])
      expect(vfs.stats).toEqual(expected)
    } finally {
      await ws.close()
    }
  },
)

it('falls back only for an omitted metadata batch path', async () => {
  const batches: [number | undefined, MetadataFields][] = []
  class Batched extends SparseVFS {
    override async *readMany(
      paths: readonly PathSpec[],
      {
        firstLines,
        metadataFields = MetadataFields.ALL,
      }: { firstLines?: number; metadataFields?: MetadataFields },
    ) {
      batches.push([firstLines, metadataFields])
      await Promise.resolve()
      for (const path of [...paths].reverse()) {
        if (path.vfsPath && path.vfsPath !== 'large') {
          yield { path, data: new Uint8Array(), stat: this.file(path.vfsPath, metadataFields) }
        }
      }
    }
  }
  const vfs = new Batched()
  const ws = new Workspace({ '/m': vfs })
  try {
    const result = await ws.shell('stat -c %s /m/empty /m/large /m/unknown /m/empty')
    expect([result.exitCode, result.stdoutText]).toEqual([0, '0\n12\n-\n0\n'])
    const fields = MetadataFields.BASIC | MetadataFields.SIZE
    expect(batches).toEqual([[0, fields]])
    expect(vfs.stats).toEqual([['large', fields]])
  } finally {
    await ws.close()
  }
})

// A RAM mount that counts its listings. Mirrors `_Counted` in test_dispatch.py.
class Counted extends RAMVFS {
  trees = 0
  listings = 0

  override readTree(path: PathSpec): Promise<Map<string, FileStat> | null> {
    this.trees += 1
    return super.readTree(path)
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    this.listings += 1
    return super.readdir(path)
  }
}

// A RAM mount without readTree: every walk lists each directory.
class Untreed extends RAMVFS {}
// eslint-disable-next-line @typescript-eslint/unbound-method
Object.defineProperty(Untreed.prototype, 'readTree', { value: BaseVFS.prototype.readTree })

const WALKS = [
  'find /m',
  'find /m -maxdepth 1',
  'find /m -type d',
  'find /m -empty',
  'du -a /m',
  'du -s /m/a',
  'ls -R /m',
  'ls -lR /m/a',
  'tree /m',
  'tree -L 1 /m',
  'grep -r ada /m',
  'rg ada /m',
  'cp -r /m/a /m/copy && find /m/copy',
]

const DIRS = ['/a', '/a/b', '/a/b/c', '/a/empty']

async function walks(vfs: RAMVFS): Promise<[number, string, string][]> {
  const enc = new TextEncoder()
  vfs.loadState({
    type: 'ram',
    files: {
      '/a/x.txt': enc.encode('ada\n'),
      '/a/b/y.py': enc.encode('print(1)\n'),
      '/a/b/c/z.md': enc.encode('ada lovelace\n'),
      '/top': enc.encode('t\n'),
    },
    // A folder no write dated shows when its store was made, and the two
    // stores compared are made a walk apart, which may be a minute apart.
    modified: Object.fromEntries(DIRS.map((dir) => [dir, '2024-01-15T10:00:00+00:00'])),
  })
  for (const dir of DIRS) vfs.store.dirs.add(dir)
  const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
  const dec = new TextDecoder()
  try {
    const out: [number, string, string][] = []
    for (const line of WALKS) {
      const r = await ws.shell(line)
      out.push([r.exitCode, dec.decode(r.stdout), dec.decode(r.stderr)])
    }
    return out
  } finally {
    await ws.close()
  }
}

it('reads a walked tree in one call and prints the same', async () => {
  const counted = new Counted()
  expect(await walks(counted)).toEqual(await walks(new Untreed()))
  expect(counted.trees).toBeGreaterThan(0)
  // find -maxdepth 1 and tree -L 1 each list their one level.
  expect(counted.listings).toBe(2)
})

// The operand's own part runs on the implicit root RAM, which answers
// readTree, and its walk reaches the mounts below through the dispatcher's
// listing; those answer none, so each is walked rather than refused ENOTSUP.
it.each([
  ['find /repo -name x.txt', '/repo/dev/x.txt\n/repo/main/x.txt\n'],
  ['find /repo', '/repo\n/repo/dev\n/repo/dev/x.txt\n/repo/main\n/repo/main/x.txt\n'],
  [
    'du -a /repo',
    '4\t/repo/dev/x.txt\n8\t/repo/dev\n4\t/repo/main/x.txt\n8\t/repo/main\n20\t/repo\n',
  ],
])('%s walks mounts without readTree under a synthetic directory', async (line, stdout) => {
  const enc = new TextEncoder()
  const mounts: Record<string, Untreed> = {}
  for (const name of ['main', 'dev']) {
    const vfs = new Untreed()
    vfs.loadState({ type: 'ram', files: { '/x.txt': enc.encode('ada\n') } })
    mounts[`/repo/${name}`] = vfs
  }
  const ws = new Workspace(mounts, { mode: MountMode.WRITE })
  try {
    const r = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(r.stdout), dec.decode(r.stderr), r.exitCode]).toEqual([stdout, '', 0])
  } finally {
    await ws.close()
  }
})

// A link above the subtree leads the dispatcher onto another mount, so the
// walk asks that mount, not the one at the path as spelled: `/repo/a/sub`
// stands on the root RAM by name and on the mount at /data/dev by its
// links.
it('a walk following a link onto a mount without readTree walks it', async () => {
  const enc = new TextEncoder()
  const main = new Untreed()
  main.loadState({ type: 'ram', files: { '/x.txt': enc.encode('ada\n') } })
  const dev = new Untreed()
  dev.loadState({ type: 'ram', dirs: ['/', '/sub'], files: {} })
  const ws = new Workspace({ '/repo/main': main, '/data/dev': dev }, { mode: MountMode.WRITE })
  try {
    await ws.shell('ln -s /data/dev /repo/a')
    const r = await ws.shell('du -aL /repo')
    const dec = new TextDecoder()
    expect([dec.decode(r.stdout), dec.decode(r.stderr), r.exitCode]).toEqual([
      '4\t/repo/a/sub\n8\t/repo/a\n4\t/repo/main/x.txt\n8\t/repo/main\n20\t/repo\n',
      '',
      0,
    ])
  } finally {
    await ws.close()
  }
})

// A run across mounts reads as served by no mount, even while a mount's scope
// is bound (another task's: there is no task isolation), so its walk descends.
it('walks across mounts as a run across them, even inside a mount scope', async () => {
  const ws = new Workspace({ '/a': new RAMVFS(), '/a/b': new RAMVFS() }, { mode: MountMode.WRITE })
  const run = (name: string, flags: Record<string, boolean> = {}): Promise<string> =>
    setMountGate('/a/', MountMode.WRITE, async () => {
      const builder = BUILDERS.find((b) => b.name === name)
      if (builder === undefined) throw new Error(`missing builder ${name}`)
      const at = [PathSpec.fromStrPath('/a')]
      const [out] = await runDispatch(builder, at, [], flags, ws.vfs.dispatch, '/', ws.vfs)
      return new TextDecoder().decode(await materialize(out))
    })
  try {
    await ws.shell('echo aa > /a/f; echo bbbb > /a/b/g')
    expect(await run('find')).toBe('/a\n/a/b\n/a/b/g\n/a/f\n')
    expect(await run('du', { bytes: true })).toBe('5\t/a/b\n8\t/a\n')
  } finally {
    await ws.close()
  }
})
