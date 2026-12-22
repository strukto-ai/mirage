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

import type { ByteSource } from '../../../io/types.ts'
import { describe, expect, it } from 'vitest'
import type { Handed } from '../../../vfs/types.ts'
import { fsError } from '../../../errors/fs.ts'
import { type FileStat, MountMode, type PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { depthFirst, type Nested } from './tree.ts'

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

async function* nested(
  level: number,
  depth: number,
  closed: number[],
  fails: number | null = null,
): Nested<string> {
  try {
    await Promise.resolve()
    yield `in ${String(level)}`
    if (level === fails) throw new Error(String(level))
    if (level < depth) yield nested(level + 1, depth, closed, fails)
    yield `out ${String(level)}`
  } finally {
    closed.push(level)
  }
}

describe('depthFirst', () => {
  it('runs each walk where it stands', async () => {
    const closed: number[] = []
    const found: string[] = []
    for await (const item of depthFirst(nested(0, 2, closed))) found.push(item)
    expect(found).toEqual(['in 0', 'in 1', 'in 2', 'out 2', 'out 1', 'out 0'])
    expect(closed).toEqual([2, 1, 0])
  })

  it('goes deeper than the stack', async () => {
    const found: string[] = []
    for await (const item of depthFirst(nested(0, 20000, []))) found.push(item)
    expect(found.slice(20000, 20002)).toEqual(['in 20000', 'out 20000'])
    expect(found.length).toBe(40002)
  })

  it('closes every open walk when left early', async () => {
    const closed: number[] = []
    for await (const item of depthFirst(nested(0, 5, closed))) if (item === 'in 3') break
    expect(closed).toEqual([3, 2, 1, 0])
  })

  it('closes the walks above one that fails', async () => {
    const closed: number[] = []
    const failing = async (): Promise<void> => {
      for await (const _ of depthFirst(nested(0, 5, closed, 3))) void _
    }
    await expect(failing()).rejects.toThrow('3')
    expect(closed).toEqual([3, 2, 1, 0])
  })
})

describe('a walk deeper than the stack', () => {
  it.each([
    ['grep -Rl needle deep | wc -l', '1\n'],
    ['rg -Ll needle deep | wc -l', '1\n'],
    ['ls -LR deep | wc -l', '3302\n'],
    ['tree -Ji --noreport deep | tail -c 14', ']}]}]}]}]}]}]\n'],
    ["gzip -r deep; find deep -name '*.gz' | wc -l", '1\n'],
  ])(
    'is done: %s',
    async (line, said) => {
      const vfs = new RAMVFS()
      let folder = '/deep'
      vfs.store.dirs.add(folder)
      for (let depth = 0; depth < 1100; depth++) {
        folder += '/d'
        vfs.store.dirs.add(folder)
      }
      vfs.store.files.set(`${folder}/f.txt`, new TextEncoder().encode('needle\n'))
      const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
      try {
        const out = await ws.shell(`cd /m; ${line}`)
        expect([out.stdoutText, new TextDecoder().decode(out.stderr)]).toEqual([said, ''])
      } finally {
        await ws.close()
      }
    },
    60_000,
  )
})
