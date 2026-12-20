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
