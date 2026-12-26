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
import type { BackendClient } from '../../../../core/api/base.ts'
import { setMountGate } from '../../../../context/session_context.ts'
import { materialize } from '../../../../io/types.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../../types.ts'
import { eacces, enoent } from '../../../../errors/fs.ts'
import { answeringFiles, FaultRAM } from '../../../../test-utils.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import type { Files } from '../../../../workspace/files.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { BUILDER } from './rmdir.ts'

const DEC = new TextDecoder()
const TREE: Record<string, string[]> = { '/m': ['/m/empty', '/m/locked'], '/m/empty': [] }

// A mount that removes nothing unless `removed` is given, whose stat is the
// dispatcher's: it answers what the session may see.
function files(removed?: string[]): Files {
  return answeringFiles({
    readdir: (p) => TREE[p.virtual] ?? [],
    stat: (p) => {
      if (p.virtual.startsWith('/m/locked/')) throw eacces(p.virtual)
      if (TREE[p.virtual] !== undefined)
        return new FileStat({ name: p.virtual, type: FileType.DIRECTORY })
      throw enoent(p.virtual)
    },
    ...(removed === undefined
      ? {}
      : {
          rmdir: (p) => {
            removed.push(p.virtual)
            return null
          },
        }),
  })
}

async function rmdir(vfs: Files, paths: string[]): Promise<[number, string]> {
  const result = await setMountGate('/', MountMode.WRITE, async () =>
    BUILDER.fn(
      {} as BackendClient,
      paths.map((p) => PathSpec.fromStrPath(p)),
      [],
      { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/'), vfs },
    ),
  )
  if (result === null) throw new Error('rmdir returned no result')
  const [, res] = result
  return [res.exitCode, DEC.decode(await materialize(res.stderr))]
}

describe('rmdir builder', () => {
  it('stats its operand through the dispatcher', async () => {
    const removed: string[] = []
    expect(await rmdir(files(removed), ['/m/empty'])).toEqual([0, ''])
    expect(removed).toEqual(['/m/empty'])
  })

  it('reports an existing directory it cannot remove', async () => {
    expect(await rmdir(files(), ['/m/empty'])).toEqual([
      1,
      "rmdir: failed to remove '/m/empty': Operation not supported\n",
    ])
  })

  it('reports a refused stat in its own words and removes the rest', async () => {
    const removed: string[] = []
    expect(await rmdir(files(removed), ['/m/locked/sub', '/m/empty'])).toEqual([
      1,
      "rmdir: failed to remove '/m/locked/sub': Permission denied\n",
    ])
    expect(removed).toEqual(['/m/empty'])
  })
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_rmdir.py.
it.each([
  [
    'mkdir -p a/b/c; rmdir -pv a/b/c; ls',
    "rmdir: removing directory, 'a/b/c'\nrmdir: removing directory, 'a/b'\nrmdir: removing directory, 'a'\n",
    '',
    0,
  ],
  [
    'mkdir -p a/b/c; touch a/f; rmdir -p a/b/c; echo rc=$?; ls a',
    'rc=1\nf\n',
    "rmdir: failed to remove directory 'a': Directory not empty\n",
    0,
  ],
  [
    'mkdir -p a/b/c; touch a/f; rmdir -p --ignore-fail-on-non-empty a/b/c; echo rc=$?; ls a',
    'rc=0\nf\n',
    '',
    0,
  ],
  ['mkdir a; touch a/f; rmdir a', '', "rmdir: failed to remove 'a': Directory not empty\n", 1],
  ['mkdir a; touch a/f; rmdir --ignore-fail-on-non-empty a; echo rc=$?', 'rc=0\n', '', 0],
  ['touch f; rmdir f', '', "rmdir: failed to remove 'f': Not a directory\n", 1],
  ['rmdir nope', '', "rmdir: failed to remove 'nope': No such file or directory\n", 1],
  ['mkdir d; ln -s d l; rmdir l', '', "rmdir: failed to remove 'l': Not a directory\n", 1],
  ['mkdir d; rmdir -v d', "rmdir: removing directory, 'd'\n", '', 0],
  ['rmdir', '', "rmdir: missing operand\nTry 'rmdir --help' for more information.\n", 1],
  ['mkdir -p x/y; rmdir x/y/', '', '', 0],
  ['mkdir -p x/y; rmdir -p x/y/', '', '', 0],
  ['mkdir d; rmdir d/.', '', "rmdir: failed to remove 'd/.': Invalid argument\n", 1],
  [
    'mkdir a b; touch a/f; rmdir a b; echo rc=$?; ls',
    'rc=1\na\n',
    "rmdir: failed to remove 'a': Directory not empty\n",
    0,
  ],
  [
    'mkdir w; cd w; mkdir d; rmdir d/..',
    '',
    "rmdir: failed to remove 'd/..': Directory not empty\n",
    1,
  ],
  ['mkdir w; cd w; mkdir d; rmdir d/.', '', "rmdir: failed to remove 'd/.': Invalid argument\n", 1],
  [
    'mkdir w; cd w; mkdir d; rmdir -p d/.',
    '',
    "rmdir: failed to remove 'd/.': Invalid argument\n",
    1,
  ],
  ['mkdir w; cd w; mkdir d; rmdir ./d; echo rc=$?', 'rc=0\n', '', 0],
  [
    'mkdir w; cd w; mkdir -p d/e; rmdir d/e/..',
    '',
    "rmdir: failed to remove 'd/e/..': Directory not empty\n",
    1,
  ],
  [
    'rmdir missing/.; echo rc=$?',
    'rc=1\n',
    "rmdir: failed to remove 'missing/.': No such file or directory\n",
    0,
  ],
  [
    'rmdir missing/..; echo rc=$?',
    'rc=1\n',
    "rmdir: failed to remove 'missing/..': No such file or directory\n",
    0,
  ],
  [
    'printf a > f; rmdir f/.; echo rc=$?',
    'rc=1\n',
    "rmdir: failed to remove 'f/.': Not a directory\n",
    0,
  ],
  [
    'mkdir d; rmdir d/.; echo rc=$?; rmdir d/..; echo rc=$?; ls',
    'rc=1\nrc=1\nd\n',
    "rmdir: failed to remove 'd/.': Invalid argument\nrmdir: failed to remove 'd/..': Directory not empty\n",
    0,
  ],
])('answers %s as GNU coreutils does', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_rmdir.py.
it.each([
  [
    [['rmdir', '/d/e', 'EACCES']],
    'mkdir -p d/e; rmdir d/e; echo rc=$?',
    'rc=1\n',
    "rmdir: failed to remove 'd/e': Permission denied\n",
    0,
  ],
  [
    [['rmdir', '/d/e', 'EACCES']],
    'mkdir -p d/e/f; rmdir -p d/e/f; echo rc=$?; ls d',
    'rc=1\ne\n',
    "rmdir: failed to remove directory 'd/e': Permission denied\n",
    0,
  ],
  [
    [['rmdir', '/d/e', 'EACCES']],
    'mkdir -p d/e; rmdir -v d/e; echo rc=$?',
    "rmdir: removing directory, 'd/e'\nrc=1\n",
    "rmdir: failed to remove 'd/e': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/e', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d d/e; test -e .arm; rmdir d/e; echo rc=$?',
    'rc=1\n',
    "rmdir: failed to remove 'd/e': Permission denied\n",
    0,
  ],
] as const)('refuses %j for %s as GNU does', async (faults, line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new FaultRAM(faults) }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})
