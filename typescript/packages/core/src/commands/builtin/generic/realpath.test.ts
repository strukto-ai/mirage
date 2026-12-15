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

import { expect, it } from 'vitest'
import { MountMode } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { FaultRAM } from '../../../test-utils.ts'

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_realpath.py.
it.each([
  [
    'realpath /data/bar/../baz; echo rc=$?; mkdir -p /data/bar; realpath /data/bar/../baz',
    'rc=1\n/data/baz\n',
    'realpath: /data/bar/../baz: No such file or directory\n',
    0,
  ],
  [
    "bash -c 'mkdir -p /data/sub && echo hi > /data/f.txt'; realpath -e /data/sub/../f.txt",
    '/data/f.txt\n',
    '',
    0,
  ],
  ['realpath -e /data/nope.txt', '', 'realpath: /data/nope.txt: No such file or directory\n', 1],
  ['printf a > f; realpath f', '/data/f\n', '', 0],
  ['mkdir -p d/e; realpath d/e/../e', '/data/d/e\n', '', 0],
  ['realpath -m nope/x', '/data/nope/x\n', '', 0],
  ['realpath -e nope; echo rc=$?', 'rc=1\n', 'realpath: nope: No such file or directory\n', 0],
  ['mkdir -p d/e; realpath --relative-to=d d/e', 'e\n', '', 0],
  ['mkdir -p d/e; realpath --relative-base=d d/e /', 'e\n/\n', '', 0],
  ['mkdir d; ln -s d l; realpath -s l', '/data/l\n', '', 0],
  ['mkdir d; ln -s d l; realpath l', '/data/d\n', '', 0],
  ['realpath nope; echo rc=$?', '/data/nope\nrc=0\n', '', 0],
  [
    'printf a > f; realpath -e nope; echo rc=$?',
    'rc=1\n',
    'realpath: nope: No such file or directory\n',
    0,
  ],
  ['printf a > f; realpath -m nope/x', '/data/nope/x\n', '', 0],
  ['printf a > f; realpath -s f', '/data/f\n', '', 0],
  [
    'mkdir d; printf a > d/f; ln -s d/f l; realpath l; realpath -s l',
    '/data/d/f\n/data/l\n',
    '',
    0,
  ],
  ['mkdir d; printf a > d/f; realpath --relative-to=d f', '../f\n', '', 0],
  ['mkdir d; printf a > d/f; realpath --relative-base=/data d/f /etc', 'd/f\n/etc\n', '', 0],
  [
    'printf a > f; realpath -z f | od -c | head -1',
    '0000000   /   d   a   t   a   /   f  \\0\n',
    '',
    0,
  ],
  ['printf a > f; realpath -q nope; echo rc=$?', '/data/nope\nrc=0\n', '', 0],
  [
    'printf a > f; ln -s l1 l2; ln -s l2 l1; realpath l1; echo rc=$?',
    'rc=1\n',
    'realpath: l1: Too many levels of symbolic links\n',
    0,
  ],
  ['printf a > f; realpath -L f', '/data/f\n', '', 0],
  ['printf a > f; realpath -P f', '/data/f\n', '', 0],
  ['printf a > f; realpath /dev/stdin < f', '/data/f\n', '', 0],
  ['realpath /dev/stdin < /dev/null', '/dev/null\n', '', 0],
  ['mkdir d; realpath /dev/fd/0 < d', '/data/d\n', '', 0],
  [
    'realpath -e /dev/stdin <&-; echo rc=$?',
    'rc=1\n',
    'realpath: /dev/stdin: No such file or directory\n',
    0,
  ],
  ["realpath /dev/stdin <&- | sed 's#/proc/[0-9]*/#/proc/PID/#'", '/proc/PID/fd/0\n', '', 0],
  ["realpath -m /dev/fd/0/x <&- | sed 's#/proc/[0-9]*/#/proc/PID/#'", '/proc/PID/fd/0/x\n', '', 0],
  ['realpath -s /dev/stdin', '/dev/stdin\n', '', 0],
  [
    "echo hi | realpath /dev/stdin | sed 's#/proc/[0-9]*/#/proc/PID/#; s#pipe:\\[[0-9]*\\]#pipe:[N]#'",
    '/proc/PID/fd/pipe:[N]\n',
    '',
    0,
  ],
  ["realpath /dev/fd < /dev/null | sed 's#/proc/[0-9]*/#/proc/PID/#'", '/proc/PID/fd\n', '', 0],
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
// refusals; here the mount refuses the same calls instead. Mirrors test_realpath.py.
it.each([
  [
    [
      ['stat', '/d/e', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d d/e; test -e .arm; realpath d/e; echo rc=$?',
    'rc=1\n',
    'realpath: d/e: Permission denied\n',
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

it('walks a closed stdin to the running process descriptor', async () => {
  // /proc/self names the process running the command, $BASHPID, and its
  // descriptor 0 is missing with none open, in a folder that is there.
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell('realpath /dev/stdin <&-; echo $BASHPID')
    const [walked, pid] = new TextDecoder().decode(io.stdout).split('\n')
    expect(walked).toBe(`/proc/${pid ?? ''}/fd/0`)
    expect(pid).not.toBe('0')
  } finally {
    await ws.close()
  }
})
