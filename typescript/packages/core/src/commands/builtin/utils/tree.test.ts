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

import { currentCaller } from '../../../context/session_context.ts'
import type { ByteSource } from '../../../io/types.ts'
import { describe, expect, it } from 'vitest'
import type { Handed } from '../../../vfs/types.ts'
import { enotdir, enotsup, fsError, walkDeclined } from '../../../errors/fs.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { MountView } from '../../../view/types.ts'
import { WALK_ROWS } from '../constants.ts'
import { WalkBudget, deferSubtrees, treeWalk } from './tree.ts'

const FILE = FileType.FILE
const DIR = FileType.DIRECTORY

function found(): Map<string, FileStat> {
  return new Map([
    ['b.txt', new FileStat({ name: 'b.txt', type: FILE, size: 2 })],
    ['a/c.txt', new FileStat({ name: 'c.txt', type: FILE, size: 3 })],
    ['e', new FileStat({ name: 'e', type: DIR })],
  ])
}

// Mirrors test_tree.py.
class Mount {
  readonly asked: string[] = []
  readonly levels: string[] = []
  readonly calls: string[] = []
  constructor(
    readonly answer: Map<string, FileStat> | null = null,
    readonly refuse?: (vfs: string, op: string, path: PathSpec) => Error,
    readonly level: Map<string, FileStat> | null = null,
  ) {}
  readTree = (
    path: PathSpec,
    _limit?: number,
    level = false,
  ): Promise<Map<string, FileStat> | null> => {
    ;(level ? this.levels : this.asked).push(path.virtual)
    if (this.refuse !== undefined) return Promise.reject(this.refuse('ram', 'read_tree', path))
    return Promise.resolve(level ? this.level : this.answer)
  }
  readdir = (path: PathSpec): Promise<string[]> => {
    this.calls.push(`readdir ${path.virtual}`)
    return Promise.resolve([])
  }
  stat = (path: PathSpec): Promise<FileStat> => {
    this.calls.push(`stat ${path.virtual}`)
    return Promise.resolve(new FileStat({ name: path.virtual, type: FILE }))
  }
  walk() {
    return treeWalk<string[], FileStat>(this.readTree, this.readdir, this.stat)
  }
}

const at = (p: string): PathSpec => PathSpec.fromStrPath(p)

describe('treeWalk', () => {
  it.each([
    [6, 6],
    [12, 12],
  ])('batches deferred siblings within the original limit %i', async (limit, bound) => {
    const calls: [string, number | undefined, boolean][] = []
    const leaf = new FileStat({ name: 'file', type: FILE, size: 2 })
    const rows = new Map([
      ['a', new FileStat({ name: 'a', type: DIR })],
      ['b', new FileStat({ name: 'b', type: DIR })],
      ['file', leaf],
    ])
    const readTree = (p: PathSpec, cap?: number, level = false) => {
      calls.push([p.virtual, cap, level])
      if (level) return Promise.resolve(rows)
      return Promise.resolve(
        new Map([
          ['a/file', leaf],
          ['b/file', leaf],
          ['file', leaf.with({ size: 9 })],
        ]),
      )
    }
    const mount = new Mount()
    const [readdir, stat] = treeWalk(deferSubtrees(readTree), mount.readdir, mount.stat)
    expect(await readdir(at('/m'), undefined, limit)).toEqual(['/m/a', '/m/b', '/m/file'])
    expect((await stat(at('/m/file'))).size).toBe(2)
    expect(calls).toEqual([['/m', limit, true]])
    for (const child of ['a', 'b']) {
      expect(await readdir(at(`/m/${child}`), undefined, 2)).toEqual([`/m/${child}/file`])
    }
    expect((await stat(at('/m/file'))).size).toBe(2)
    expect(calls).toEqual([
      ['/m', limit, true],
      ['/m', bound, false],
    ])
    expect(mount.calls).toEqual([])
  })

  it('does not retry a declined deferred batch for each child', async () => {
    const calls: [string, number | undefined, boolean][] = []
    const row = new FileStat({ name: 'file', type: FILE, size: 2 })
    const readTree = (p: PathSpec, limit?: number, level = false) => {
      calls.push([p.virtual, limit, level])
      if (!level) return Promise.reject(walkDeclined('ram', 'read_tree', p))
      if (p.virtual === '/m')
        return Promise.resolve(
          new Map(['a', 'b'].map((name) => [name, new FileStat({ name, type: DIR })])),
        )
      return Promise.resolve(new Map([['file', row]]))
    }
    const mount = new Mount()
    const [readdir, stat] = treeWalk(deferSubtrees(readTree), mount.readdir, mount.stat)
    expect(await readdir(at('/m'), undefined, 10)).toEqual(['/m/a', '/m/b'])
    for (const child of ['a', 'b']) {
      expect(await readdir(at(`/m/${child}`), undefined, 3)).toEqual([`/m/${child}/file`])
      expect((await stat(at(`/m/${child}/file`))).size).toBe(2)
    }
    expect(calls).toEqual([
      ['/m', 10, true],
      ['/m', 10, false],
      ['/m/a', 3, true],
      ['/m/b', 3, false],
      ['/m/b', 3, true],
    ])
    expect(mount.calls).toEqual([])
  })

  it('declines an oversized tree and uses a complete child batch', async () => {
    const calls: [string, number | undefined, boolean][] = []
    const leaf = new FileStat({ name: 'leaf', type: FILE, size: 2 })
    const sub = new FileStat({ name: 'sub', type: DIR })
    const mount = new Mount()
    const readTree = (path: PathSpec, limit?: number, level = false) => {
      calls.push([path.virtual, limit, level])
      if (level) return Promise.resolve(new Map([['sub', sub]]))
      if (path.virtual === '/m')
        return Promise.resolve(
          new Map([
            ['sub', sub],
            ['sub/leaf', leaf],
          ]),
        )
      return Promise.resolve(new Map([['leaf', leaf]]))
    }
    const [readdir, stat] = treeWalk(readTree, mount.readdir, mount.stat, true, undefined, 1)
    expect(await readdir(at('/m'))).toEqual(['/m/sub'])
    expect(await readdir(at('/m/sub'))).toEqual(['/m/sub/leaf'])
    expect((await stat(at('/m/sub/leaf'))).size).toBe(2)
    expect(calls).toEqual([
      ['/m', 1, false],
      ['/m', undefined, true],
      ['/m/sub', 1, false],
    ])
    expect(mount.calls).toEqual([])
  })
  it('holds no subtree past WALK_ROWS', async () => {
    const calls: [string, number | undefined, boolean][] = []
    const leaf = new FileStat({ name: 'f0', type: FILE, size: 1 })
    const rows = new Map(
      Array.from({ length: WALK_ROWS + 1 }, (_, i) => [
        `f${String(i)}`,
        new FileStat({ name: `f${String(i)}`, type: FILE, size: 1 }),
      ]),
    )
    const mount = new Mount()
    const readTree = (path: PathSpec, limit?: number, level = false) => {
      calls.push([path.virtual, limit, level])
      return Promise.resolve(level ? new Map([['f0', leaf]]) : rows)
    }
    const [readdir, stat] = treeWalk(readTree, mount.readdir, mount.stat)
    expect(await readdir(at('/m'))).toEqual(['/m/f0'])
    expect((await stat(at('/m/f0'))).size).toBe(1)
    expect(calls).toEqual([
      ['/m', WALK_ROWS, false],
      ['/m', undefined, true],
    ])
    expect(mount.calls).toEqual([])
  })

  it('lists a folder wider than WALK_ROWS whole from its level', async () => {
    // A listing is one list, so the level of a folder wider than the window
    // is read whole: every name is listed and each stat answered from it.
    const calls: [string, number | undefined, boolean][] = []
    const rows = new Map(
      Array.from({ length: WALK_ROWS + 1 }, (_, i) => [
        `f${String(i)}`,
        new FileStat({ name: `f${String(i)}`, type: FILE, size: i }),
      ]),
    )
    const mount = new Mount()
    const readTree = (path: PathSpec, limit?: number, level = false) => {
      calls.push([path.virtual, limit, level])
      return Promise.resolve(level ? rows : null)
    }
    const [readdir, stat] = treeWalk(readTree, mount.readdir, mount.stat)
    expect(await readdir(at('/m'))).toEqual(
      Array.from({ length: WALK_ROWS + 1 }, (_, i) => `/m/f${String(i)}`),
    )
    expect((await stat(at(`/m/f${String(WALK_ROWS)}`))).size).toBe(WALK_ROWS)
    expect(calls).toEqual([
      ['/m', WALK_ROWS, false],
      ['/m', undefined, true],
    ])
    expect(mount.calls).toEqual([])
  })

  it('keeps every subtree whole for a walk that reads after it walks', async () => {
    // tar and zip read once the walk has planned the archive, and their
    // read-ahead follows the subtree each file lies in.
    const calls: [string, number | undefined, boolean][] = []
    const rows = new Map(
      Array.from({ length: WALK_ROWS + 1 }, (_, i) => [
        `f${String(i)}`,
        new FileStat({ name: `f${String(i)}`, type: FILE, size: 1 }),
      ]),
    )
    const mount = new Mount()
    const readTree = (path: PathSpec, limit?: number, level = false) => {
      calls.push([path.virtual, limit, level])
      return Promise.resolve(rows)
    }
    const [readdir] = treeWalk(readTree, mount.readdir, mount.stat, true, undefined, -1)
    expect(await readdir(at('/m'))).toHaveLength(WALK_ROWS + 1)
    expect(calls).toEqual([['/m', undefined, false]])
  })

  // Released with no subtreeLimit too: what a walk holds grows with the
  // folders on its path, not with the tree.
  it.each([undefined, 2])(
    'retains ancestor stats and releases completed directories in a depth-first walk (limit %s)',
    async (subtreeLimit) => {
      const rows = new Map([['file', new FileStat({ name: 'file', type: FILE, size: 2 })]])
      const mount = new Mount(null, undefined, rows)
      const [readdir, stat] = treeWalk(
        mount.readTree,
        mount.readdir,
        mount.stat,
        false,
        undefined,
        subtreeLimit,
      )
      for (const dir of ['/m', '/m/a', '/m/ab']) await readdir(at(dir))
      expect((await stat(at('/m/file'))).size).toBe(2)
      expect((await stat(at('/m/ab/file'))).size).toBe(2)
      await stat(at('/m/a/file'))
      expect(mount.calls).toEqual(['stat /m/a/file'])
      expect(mount.asked).toEqual([])
    },
  )

  it('releases the previous subtree when the next listing is supplied', async () => {
    const rows = new Map([['file', new FileStat({ name: 'file', type: FILE })]])
    const mount = new Mount(null, undefined, rows)
    const [readdir, stat] = treeWalk(
      mount.readTree,
      mount.readdir,
      mount.stat,
      false,
      undefined,
      2,
      (path) => (path.virtual === '/m/indexed' ? [] : null),
    )
    expect(await readdir(at('/m/scan'))).toEqual(['/m/scan/file'])
    expect(await readdir(at('/m/indexed'))).toEqual([])
    await stat(at('/m/scan/file'))
    expect(mount.levels).toEqual(['/m/scan'])
    expect(mount.calls).toEqual(['stat /m/scan/file'])
  })

  it('lists and stats the whole walk from one answer', async () => {
    const mount = new Mount(found())
    const [readdir, stat] = mount.walk()
    expect(await readdir(at('/m'))).toEqual(['/m/a', '/m/b.txt', '/m/e'])
    expect(await readdir(at('/m/a'))).toEqual(['/m/a/c.txt'])
    expect(await readdir(at('/m/e'))).toEqual([])
    const implied = await stat(at('/m/a'))
    expect([implied.name, implied.type]).toEqual(['a', DIR])
    expect((await stat(at('/m/a/c.txt'))).size).toBe(3)
    expect(mount.asked).toEqual(['/m'])
    expect(mount.calls).toEqual([])
  })

  // Mirrors test_a_dotted_or_refused_operand_is_never_answered_from_an_earlier_answer.
  it('never answers a dotted or refused operand from an earlier answer', async () => {
    const mount = new Mount(found())
    const [readdir, stat] = mount.walk()
    await readdir(at('/m'))
    const dotted = PathSpec.fromStrPath('/m/x/../a', undefined, '/')
    await stat(dotted)
    await readdir(dotted)
    const refused = new PathSpec({
      virtual: '/m/e',
      directory: '/m/',
      vfsPath: 'm/e',
      walkError: 'ENOENT',
    })
    await stat(refused)
    await readdir(refused)
    expect(mount.asked).toEqual(['/m', '/m/a', '/m/e'])
    expect(mount.calls).toEqual(['stat /m/a', 'stat /m/e'])
  })

  it('lists in code point order', async () => {
    const names = ['\u{1f600}.txt', '\ue000.txt']
    const mount = new Mount(
      new Map(names.map((n) => [n, new FileStat({ name: n, type: FILE, size: 1 })])),
    )
    const [readdir] = mount.walk()
    expect(await readdir(at('/m'))).toEqual(['/m/\ue000.txt', '/m/\u{1f600}.txt'])
  })

  it('sends the root and paths the answer lacks to the mount', async () => {
    const mount = new Mount(found())
    const [readdir, stat] = mount.walk()
    await readdir(at('/m'))
    await stat(at('/m'))
    await stat(at('/m/zz'))
    expect(mount.calls).toEqual(['stat /m', 'stat /m/zz'])
  })

  it.each([
    ['none', new Mount(null)],
    ['declined', new Mount(null, walkDeclined)],
    // A subtree read stops at a link at the final name; readdir opens what it
    // leads to.
    ['a link', new Mount(null, (_vfs, _op, path) => enotdir(path))],
  ])('walks the usual way with %s and asks once', async (_label, mount) => {
    const [readdir] = mount.walk()
    for (let i = 0; i < 2; i++) await readdir(at('/m'))
    expect(mount.calls).toEqual(['readdir /m', 'readdir /m'])
    expect(mount.asked).toEqual(['/m'])
  })

  it("lists a level's directory and answers its children's stats", async () => {
    const mount = new Mount(
      null,
      undefined,
      new Map([
        ['e', new FileStat({ name: 'e', type: DIR })],
        ['b.txt', new FileStat({ name: 'b.txt', type: FILE, size: 2 })],
        ['l/x', new FileStat({ name: 'x', type: FileType.SYMLINK })],
      ]),
    )
    const [readdir, stat] = treeWalk<string[], FileStat>(
      mount.readTree,
      mount.readdir,
      mount.stat,
      false,
    )
    expect(await readdir(at('/m'))).toEqual(['/m/e', '/m/b.txt', '/m/l'])
    expect((await stat(at('/m/b.txt'))).size).toBe(2)
    await stat(at('/m/l'))
    await readdir(at('/m/e'))
    await stat(at('/m/l/x'))
    expect(mount.asked).toEqual([])
    expect(mount.levels).toEqual(['/m', '/m/e'])
    expect(mount.calls).toEqual(['stat /m/l', 'stat /m/l/x'])
  })

  it('asks a level that gives way once', async () => {
    const mount = new Mount()
    const [readdir] = treeWalk<string[], FileStat>(mount.readTree, mount.readdir, mount.stat, false)
    for (let i = 0; i < 2; i++) await readdir(at('/m'))
    expect(mount.levels).toEqual(['/m'])
    expect(mount.calls).toEqual(['readdir /m', 'readdir /m'])
  })

  it("propagates a backend's own refusal", async () => {
    const [readdir] = new Mount(null, enotsup).walk()
    await expect(readdir(at('/m'))).rejects.toMatchObject({ code: 'ENOTSUP' })
  })

  it('hands back the walk without a readTree', () => {
    const mount = new Mount()
    expect(treeWalk(undefined, mount.readdir, mount.stat)).toEqual([mount.readdir, mount.stat])
  })
})

// A RAM mount that refuses every full walk, keeping its reads. Twin of
// Python's GuardedRAM.
class GuardedRAM extends RAMVFS {
  readonly scans: string[] = []
  readonly reads: string[] = []

  override read(
    path: PathSpec,
    handed?: Handed,
    offset?: number,
    size?: number | null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    this.reads.push(path.virtual)
    return super.read(path, handed, offset, size)
  }

  override beforeFullWalk(path: PathSpec, files: number | null): Promise<void> {
    this.scans.push(path.virtual)
    return Promise.reject(new Error(`${String(files)} files in scope, narrow the path`))
  }
}

async function guarded(line: string): Promise<[GuardedRAM, string, string, number]> {
  const vfs = new GuardedRAM()
  for (const dir of ['/d', '/d/sub', '/e']) vfs.store.dirs.add(dir)
  const enc = new TextEncoder()
  vfs.store.files.set('/d/a.txt', enc.encode('ada\n'))
  vfs.store.files.set('/d/sub/b.txt', enc.encode('bob\n'))
  vfs.store.files.set('/e/a.txt', enc.encode('x\n'))
  const ws = new Workspace({ '/g': vfs, '/out': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const out = await ws.shell(line)
    const dec = new TextDecoder()
    return [vfs, dec.decode(out.stdout), dec.decode(out.stderr), out.exitCode]
  } finally {
    await ws.close()
  }
}

describe('a whole-directory read asks the mount first', () => {
  // Twin of test_a_command_reading_a_whole_directory_asks_first.
  it.each([
    'tar -cf /out/a.tar /g/d',
    'tar -cf - /g/d',
    'zip -qr /out/a.zip /g/d',
    'cp -r /g/d /out/c',
    'cp -r /g/d /g/c',
    'mv /g/d /out/m',
    'diff -r /g/d /g/e',
    'rm -r /g/d',
  ])('%s is refused before it reads', async (line) => {
    const [vfs, , stderr, code] = await guarded(line)
    expect(vfs.scans.length).toBeGreaterThan(0)
    expect(vfs.reads).toEqual([])
    expect(stderr).toBe(`${line.split(' ')[0] ?? ''}: 2 files in scope, narrow the path\n`)
    expect(code).not.toBe(0)
  })

  // Twin of test_a_refused_tree_copy_leaves_the_destination_alone.
  it.each([
    ['printf x > /out/t; cp -rb -T /g/d /out/t; cat /out/t; ls /out', 'xt\n'],
    ['mkdir /out/t; mv -T /g/d /out/t; ls -d /out/t', '/out/t\n'],
    ['rm -rf /g/d; ls /g/d', 'a.txt\nsub\n'],
  ])('%s leaves the destination alone', async (line, out) => {
    const [, stdout, stderr] = await guarded(line)
    expect(stdout).toBe(out)
    expect(stderr).toMatch(/2 files in scope, narrow the path\n$/)
  })

  // Twin of test_a_command_reading_named_files_asks_nothing.
  it.each([
    'cat /g/d/a.txt',
    'find /g/d',
    'ls -R /g/d',
    'du -a /g/d',
    'cp /g/d/a.txt /out/a.txt',
    'zip -q /out/a.zip /g/d/a.txt',
    'grep ada /g/d/a.txt',
    'rg --files --sort path /g/d /out',
  ])('%s asks nothing', async (line) => {
    const [vfs, , stderr, code] = await guarded(line)
    expect([vfs.scans, stderr, code]).toEqual([[], '', 0])
  })

  // Twin of test_a_search_stops_at_the_limit_rather_than_asking.
  it.each(['grep -r ada /g/d', 'rg ada /g/d', 'rg --sort modified ada /g/d /out'])(
    '%s walks without asking',
    async (line) => {
      const [vfs, stdout, stderr, code] = await guarded(line)
      expect([vfs.scans, stdout, stderr, code]).toEqual([[], '/g/d/a.txt:ada\n', '', 0])
    },
  )
})

// The mounts a scan budget charges, each root to its walk_limit.
function limits(table: Record<string, number>): MountView {
  const rootOf = (path: string): string =>
    Object.keys(table)
      .filter((root) => `${path.replace(/\/+$/, '')}/`.startsWith(root))
      .reduce((a, b) => (b.length > a.length ? b : a), '')
  return {
    descendants: () => [],
    visibleDescendants: () => [],
    isRoot: () => false,
    rootOf,
    answers: () => false,
    searchable: () => null,
    walkLimit: (path) => table[rootOf(path)] ?? -1,
  }
}

const stop = (n: number): string => `stopped after ${String(n)} files (walk_limit); narrow the path`

const fortyNames = (path: PathSpec): Promise<string[]> =>
  Promise.resolve(Array.from({ length: 40 }, (_, i) => `${path.virtual}/${String(i)}`))

// Twins of the scan budget tests in test_tree.py.
describe('WalkBudget', () => {
  it('stops once spent and opens nothing more', () => {
    const budget = new WalkBudget(at('/m/d'), limits({ '/m/': 2 }))
    expect([0, 1, 2].map(() => budget.spend('/m/d'))).toEqual([true, true, false])
    expect(budget.opens('/m/d/sub')).toBe(false)
    expect(budget.stopped).toEqual([`/m/d: ${stop(2)}`])
  })

  it('charges each mount under its own root', () => {
    const budget = new WalkBudget(at('/'), limits({ '/': -1, '/m/': 2, '/n/': 3 }))
    expect(Array.from({ length: 50 }, () => budget.spend('/')).every(Boolean)).toBe(true)
    expect([0, 1, 2].map(() => budget.spend('/m/d'))).toEqual([true, true, false])
    expect([0, 1, 2].map(() => budget.spend('/n')).every(Boolean)).toBe(true)
    expect(budget.stopped).toEqual([`/m: ${stop(2)}`])
  })

  it('shares indexed charges only within the same mount', () => {
    const root = at('/db')
    const one = at('/db/one')
    const two = at('/db/two')
    const nested = at('/db/nested')
    const budget = new WalkBudget(root, limits({ '/db/': 1, '/db/nested/': 1 }))
    budget.chargeRead(one.virtual, one, 2, 0, false, true)
    budget.chargeRead(two.virtual, two, 2, 0, false, true)
    const message = '/db: stopped after 2 files (search_limit); narrow the path'
    for (let i = 0; i < 2; i++) {
      expect(() => {
        budget.chargeRead(two.virtual, two, 2, 1, false, true)
      }).toThrow(message)
    }
    expect(budget.stopped).toEqual([message])
    expect(budget.stoppedAt(root.virtual)).toBe(false)
    expect(budget.fileCharge('/db/file').chargeHandler(1)).toBe(true)
    budget.chargeRead(nested.virtual, nested, 1, 0, false, true)
    expect(() => {
      budget.chargeRead(nested.virtual, nested, 1, 1, false, true)
    }).toThrow('/db/nested: stopped after 1 files (search_limit); narrow the path')
  })

  it('preserves a stricter native scope limit', () => {
    const budget = new WalkBudget(at('/m/d'), limits({ '/m/': 2 }))
    const scope = at('/m/d/native')
    budget.chargeRead(scope.virtual, scope, 1, 0)
    expect(() => {
      budget.chargeRead(scope.virtual, scope, 1, 1)
    }).toThrow(`/m/d/native: ${stop(1)}`)
    expect(budget.spend('/m/d/split')).toBe(true)
    expect(() => {
      budget.chargeRead(scope.virtual, scope, 2, 0, true)
    }).toThrow(`/m/d: ${stop(2)}`)
  })

  it.each([
    ['d', 'd'],
    ['', '.'],
  ])('names the operand as typed (%j)', (raw, shown) => {
    const operand = new PathSpec({
      virtual: '/m/d',
      directory: '/m/d',
      vfsPath: 'm/d',
      rawPath: raw,
    })
    const budget = new WalkBudget(operand, limits({ '/m/': 0 }))
    expect(budget.spend('/m/d')).toBe(false)
    expect(budget.stopped).toEqual([`${shown}: ${stop(0)}`])
  })

  it('cuts one listing and skips the next', async () => {
    const asked: [string, number | undefined][] = []
    const readdir = (path: PathSpec, _nofollow?: boolean, limit?: number): Promise<string[]> => {
      asked.push([path.virtual, limit])
      return Promise.resolve([0, 1, 2].map((i) => `${path.virtual}/${String(i)}`))
    }
    const budget = new WalkBudget(at('/m'), limits({ '/m/': 2 }))
    expect(await budget.listing(readdir, at('/m'))).toEqual(['/m/0', '/m/1'])
    expect(await budget.listing(readdir, at('/m/0'))).toEqual([])
    expect(asked).toEqual([['/m', 3]])
    expect(budget.stopped).toEqual([`/m: ${stop(2)}`])
  })

  it('asks the mount table once a listing', async () => {
    const asked: string[] = []
    const mounts = limits({ '/m/': 100 })
    const walkLimit = (path: string): number => {
      asked.push(path)
      return mounts.walkLimit?.(path) ?? -1
    }
    const budget = new WalkBudget(at('/m'), { ...mounts, walkLimit })
    for (const directory of ['/m', '/m/a']) {
      expect(await budget.listing(fortyNames, at(directory))).toHaveLength(40)
    }
    expect(asked).toEqual(['/m', '/m/a'])
    expect(budget.spent).toEqual(new Map([['/m', 80]]))
  })
})

class SealedRAM extends RAMVFS {
  override readTree(): Promise<Map<string, FileStat> | null> {
    return Promise.resolve(null)
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    if (path.virtual.replace(/\/$/, '').split('/').pop() === 'locked')
      return Promise.reject(fsError(path, 'EACCES', 'Permission denied'))
    return super.readdir(path)
  }
}

// The guard leaves a directory it cannot list to the command's own walk,
// which names it in GNU's words (tar 1.35 and coreutils 9.7 over a mode 000
// directory on debian:stable-slim). A move across mounts lists the tree
// before it touches the destination, so the empty directory there and the
// source both stay. Twin of
// test_a_directory_the_mount_cannot_list_is_the_walks_to_report.
describe('a directory the mount cannot list', () => {
  it.each([
    [
      'cd /s && tar -cf /out/t.tar locked',
      'tar: locked: Cannot open: Permission denied\n' +
        'tar: Exiting with failure status due to previous errors\n',
      2,
    ],
    ['cd /s && cp -r locked /out/c', "cp: cannot access 'locked': Permission denied\n", 1],
    [
      'mkdir /out/c && cd /s && mv -T locked /out/c',
      "mv: cannot access 'locked': Permission denied\n",
      1,
    ],
    [
      'mkdir /out/c && cd /s && mv locked /out/c',
      "mv: cannot access 'locked': Permission denied\n",
      1,
    ],
  ])("is the walk's to report: %s", async (line, said, code) => {
    const vfs = new SealedRAM()
    vfs.store.dirs.add('/locked')
    vfs.store.files.set('/locked/x.txt', new TextEncoder().encode('x\n'))
    const ws = new Workspace({ '/s': vfs, '/out': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const out = await ws.shell(line)
      expect([new TextDecoder().decode(out.stderr), out.exitCode]).toEqual([said, code])
      if (line.startsWith('mkdir')) {
        const kept = await ws.shell('ls -A /out /out/c /s/locked/x.txt')
        expect(kept.stdoutText).toBe('/s/locked/x.txt\n\n/out:\nc\n\n/out/c:\n')
      }
    } finally {
      await ws.close()
    }
  })
})

it('returns the first directory before a stalled sibling and aborts the wait for it', async () => {
  const mount = new Mount()
  const controller = new AbortController()
  let stopped = false
  let stalled = false
  const read = async (path: PathSpec): Promise<Map<string, FileStat>> => {
    if (path.virtual === '/m')
      return new Map(['a', 'b'].map((name) => [name, new FileStat({ name, type: DIR })]))
    if (path.virtual === '/m/b') {
      const signal = currentCaller().fileSignal
      if (!signal) throw new Error('missing walk signal')
      stalled = true
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            stopped = true
            resolve()
          },
          { once: true },
        )
      })
    }
    return new Map([['leaf', new FileStat({ name: 'leaf', type: FILE })]])
  }
  const [list] = treeWalk(
    read,
    mount.readdir,
    mount.stat,
    false,
    controller.signal,
    undefined,
    undefined,
    () => 2,
  )
  await list(at('/m'))
  expect(await list(at('/m/a'))).toEqual(['/m/a/leaf'])
  expect(stalled).toBe(true)
  const next = list(at('/m/b'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  controller.abort()
  await expect(next).rejects.toThrow()
  expect(stopped).toBe(true)
}, 1500)
