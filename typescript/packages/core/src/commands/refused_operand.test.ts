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
import { FaultRAM } from '../test-utils.ts'
import { MountMode } from '../types.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'

const FILES = "printf 'a\\n' > a; printf 'b\\n' > b; printf 'c\\n' > c; mkdir out; "
const FOLDERS = 'mkdir -p a b c out; printf x > a/f; printf x > b/f; printf x > c/f; '

type Fault = readonly [op: string, path: string, code: string]

// One operand of several is refused, each time for a reason Python has no
// builtin class for, or on ln, which words them itself. The lines are the
// real tools' (debian:stable-slim: a mount point, a read-only and a full
// mount) with the refusal's own phrase; no real read is busy, so those rows
// pin only that the other operands go on. Mirrors Python's
// tests/commands/test_refused_operand.py.
const REFUSED: readonly [string, readonly Fault[], string, string, string, string][] = [
  [
    'cp',
    [
      ['write', '/out/b', 'EBUSY'],
      ['create', '/out/b', 'EBUSY'],
      ['copy_to', '/out/b', 'EBUSY'],
      ['append', '/out/b', 'EBUSY'],
    ],
    FILES,
    'cp a b c out; echo rc=$?; ls out',
    'rc=1\na\nc\n',
    "cp: cannot create regular file 'out/b': Device or resource busy\n",
  ],
  [
    'cp -r',
    [['mkdir', '/out/b', 'EBUSY']],
    FOLDERS,
    'cp -r a b c out; echo rc=$?; ls out',
    'rc=1\na\nc\n',
    "cp: cannot create directory 'out/b': Device or resource busy\n",
  ],
  [
    'mv',
    [['rename', '/b', 'EBUSY']],
    FILES,
    'mv a b c out; echo rc=$?; ls out',
    'rc=1\na\nc\n',
    "mv: cannot move 'b' to 'out/b': Device or resource busy\n",
  ],
  [
    'mkdir',
    [['mkdir', '/b', 'EBUSY']],
    '',
    'mkdir a b c; echo rc=$?; ls',
    'rc=1\na\nc\n',
    "mkdir: cannot create directory 'b': Device or resource busy\n",
  ],
  [
    'touch',
    [
      ['write', '/b', 'EBUSY'],
      ['create', '/b', 'EBUSY'],
      ['append', '/b', 'EBUSY'],
    ],
    '',
    'touch a b c; echo rc=$?; ls',
    'rc=1\na\nc\n',
    "touch: cannot touch 'b': Device or resource busy\n",
  ],
  [
    'truncate',
    [['truncate', '/b', 'EBUSY']],
    FILES,
    'truncate -s 0 a b c; echo rc=$?; wc -c a b c',
    'rc=1\n0 a\n2 b\n0 c\n2 total\n',
    "truncate: cannot open 'b' for writing: Device or resource busy\n",
  ],
  [
    'cat',
    [['read', '/b', 'EBUSY']],
    FILES,
    'cat a b c; echo rc=$?',
    'a\nc\nrc=1\n',
    'cat: b: Device or resource busy\n',
  ],
  [
    'grep',
    [['read', '/b', 'EBUSY']],
    FILES,
    'grep . a b c; echo rc=$?',
    'a:a\nc:c\nrc=2\n',
    'grep: b: Device or resource busy\n',
  ],
  [
    'head',
    [['read', '/b', 'EBUSY']],
    FILES,
    'head -n1 a b c; echo rc=$?',
    '==> a <==\na\n\n==> c <==\nc\nrc=1\n',
    "head: cannot open 'b' for reading: Device or resource busy\n",
  ],
  [
    'stat',
    [['stat', '/b', 'EBUSY']],
    FILES,
    'stat -c %n a b c; echo rc=$?',
    'a\nc\nrc=1\n',
    "stat: cannot statx 'b': Device or resource busy\n",
  ],
  [
    'tar -x',
    [
      ['write', '/b', 'EBUSY'],
      ['create', '/b', 'EBUSY'],
      ['copy_to', '/b', 'EBUSY'],
      ['append', '/b', 'EBUSY'],
    ],
    `${FILES}tar -cf t a b c; rm a b c`,
    'tar -xf t; echo rc=$?; ls',
    'rc=2\na\nc\nout\nt\n',
    'tar: b: Cannot open: Device or resource busy\ntar: Exiting with failure status due to previous errors\n',
  ],
  [
    'ln',
    [
      ['write', '/out/b', 'EBUSY'],
      ['create', '/out/b', 'EBUSY'],
      ['copy_to', '/out/b', 'EBUSY'],
      ['append', '/out/b', 'EBUSY'],
    ],
    FILES,
    'ln a b c out; echo rc=$?; ls out',
    'rc=1\na\nc\n',
    "ln: failed to create hard link 'out/b' => 'b': Device or resource busy\n",
  ],
  [
    'ln on a full disk',
    [
      ['write', '/out/b', 'EDQUOT'],
      ['create', '/out/b', 'EDQUOT'],
      ['copy_to', '/out/b', 'EDQUOT'],
      ['append', '/out/b', 'EDQUOT'],
    ],
    FILES,
    'ln a b c out; echo rc=$?; ls out',
    'rc=1\na\nc\n',
    "ln: failed to create hard link 'out/b': Disk quota exceeded\n",
  ],
  [
    'ln refused',
    [
      ['write', '/out/b', 'EACCES'],
      ['create', '/out/b', 'EACCES'],
      ['copy_to', '/out/b', 'EACCES'],
      ['append', '/out/b', 'EACCES'],
    ],
    FILES,
    'ln a b c out; echo rc=$?; ls out',
    'rc=1\na\nc\n',
    "ln: failed to create hard link 'out/b' => 'b': Permission denied\n",
  ],
  [
    'ln -f over it',
    [['unlink', '/b', 'EBUSY']],
    FILES,
    'ln -f a b; echo rc=$?; cat b',
    'rc=1\nb\n',
    "ln: failed to create hard link 'b' => 'a': Device or resource busy\n",
  ],
  [
    'ln -sf over it',
    [['unlink', '/b', 'EBUSY']],
    FILES,
    'ln -sf a b; echo rc=$?; cat b',
    'rc=1\nb\n',
    "ln: failed to create symbolic link 'b': Device or resource busy\n",
  ],
  [
    'cd in a loop',
    [['stat', '/b', 'EBUSY']],
    'mkdir a b c',
    'for d in a b c; do (cd $d && pwd); done; echo rc=$?',
    '/data/a\n/data/c\nrc=0\n',
    'bash: line 1: cd: b: Device or resource busy\n',
  ],
  [
    'test in a loop',
    [['stat', '/b', 'EBUSY']],
    FILES,
    'for f in a b c; do test -e $f; echo $?; done',
    '0\n1\n0\n',
    '',
  ],
  [
    'source',
    [['read', '/b', 'EBUSY']],
    "echo 'echo A' > a; echo 'echo B' > b; echo 'echo C' > c",
    '. ./a; . ./b; . ./c; echo rc=$?',
    'A\nC\nrc=0\n',
    'bash: line 1: ./b: Device or resource busy\n',
  ],
  [
    'mv across devices',
    [['rename', '/b', 'EXDEV']],
    FILES,
    'mv a b c out; echo rc=$?; ls out',
    'rc=1\na\nc\n',
    "mv: cannot move 'b' to 'out/b': Invalid cross-device link\n",
  ],
  [
    'mv onto a full folder',
    [['rename_to', '/out/b', 'ENOTEMPTY']],
    FOLDERS,
    'mv a b c out; echo rc=$?; ls out',
    'rc=1\na\nc\n',
    "mv: cannot move 'b' to 'out/b': Directory not empty\n",
  ],
  [
    'cat of a missing device',
    [['read', '/b', 'ENXIO']],
    FILES,
    'cat a b c; echo rc=$?',
    'a\nc\nrc=1\n',
    'cat: b: No such device or address\n',
  ],
]

describe('a refused operand ends only itself', () => {
  it.each(REFUSED)('%s', async (_name, faults, setup, line, stdout, stderr) => {
    // The arm holds the refusals back until the setup has run.
    const vfs = new FaultRAM([...faults, ['arm', '/.arm', 'ENOENT']])
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.shell(`cd /data; ${setup}`)
      await ws.shell('test -e .arm')
      const io = await ws.shell(line)
      const dec = new TextDecoder()
      expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
        stdout,
        stderr,
        0,
      ])
    } finally {
      await ws.close()
    }
  })
})
