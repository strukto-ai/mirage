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
import { ManualClock } from '../../../../utils/clock.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace.ts'

import type * as FilesModule from '../../../files.ts'
import { FaultRAM } from '../../../../test-utils.ts'

const seenClocks = vi.hoisted(() => [] as unknown[])

vi.mock('../../../files.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof FilesModule>()
  class ClockSeen extends mod.Files {
    constructor(...args: ConstructorParameters<typeof mod.Files>) {
      super(...args)
      if (args[3]?.logOps !== false) seenClocks.push(args[3]?.clock)
    }
  }
  return { ...mod, Files: ClockSeen }
})

it('a test reads links on the workspace clock', async () => {
  seenClocks.length = 0
  const clock = new ManualClock()
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE, clock })
  try {
    await ws.shell('[ -e /data ]')
  } finally {
    await ws.close()
  }
  expect(seenClocks.length).toBeGreaterThan(0)
  expect(seenClocks.every((c) => c === clock)).toBe(true)
})

it.each([
  ['[[ $x == *zzz* ]]', 1],
  ['[[ $x == *ZZZ ]]', 1],
  ['[[ $x != *zzz* ]]', 0],
  ['[[ $x == a*+(b) ]]', 0],
  ['[[ $x =~ a{0,3000}b$ ]]', 0],
  ['shopt -s nocasematch; [[ $x == A*B ]]', 0],
  ['case $x in *zzz*) false;; a*b) true;; *) false;; esac', 0],
])('matches a long value whole: %s', async (test, exitCode) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const line = `printf -v x '%0100000d' 0; x=\${x//0/a}b; ${test}`
    expect((await ws.shell(line)).exitCode).toBe(exitCode)
  } finally {
    await ws.close()
  }
})

// Outputs from GNU bash 5.2 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_test.py.
it.each([
  [
    [
      ['stat', '/d/e', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d d/e; test -e .arm; test -d d/e; echo rc=$?',
    'rc=1\n',
    '',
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

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory: /dev/stdin is root's link to /proc/self/fd/0, and /dev/fd/0 the
// owner's link to what the descriptor has open, gone with none open.
it.each([
  ['test -L /dev/stdin; echo rc=$?', 'rc=0\n', '', 0],
  ['test -L /dev/fd/0 < /dev/null; echo rc=$?', 'rc=0\n', '', 0],
  ['test -L /dev/fd/0 <&-; echo rc=$?', 'rc=1\n', '', 0],
  ['test -h /dev/stdin <&-; echo rc=$?', 'rc=0\n', '', 0],
  ['test -L /missing/../dev/stdin; echo rc=$?', 'rc=1\n', '', 0],
  ['test -L /dev/stdin/.; echo rc=$?', 'rc=1\n', '', 0],
  ['ln -s x lnk; test -L missing/../lnk; echo rc=$?', 'rc=1\n', '', 0],
  ['ln -s x lnk; test -L ./lnk; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir d; ln -s x lnk; test -L d/../lnk; echo rc=$?', 'rc=0\n', '', 0],
  ['ln -s . lnk; test -L lnk/.; echo rc=$?', 'rc=1\n', '', 0],
  ['printf a > f; ln -s x lnk; test -L f/../lnk; echo rc=$?', 'rc=1\n', '', 0],
  ['printf a > f; test -f /missing/../dev/stdin < f; echo rc=$?', 'rc=1\n', '', 0],
  ['printf a > f; test -e /dev/stdin/. < f; echo rc=$?', 'rc=1\n', '', 0],
  ['mkdir d; test -d /dev/stdin/. < d; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir d; test -L /dev/stdin/. < d; echo rc=$?', 'rc=1\n', '', 0],
  ['mkdir d; ln -s d l; test -L l/../l; echo rc=$?', 'rc=0\n', '', 0],
] as [string, string, string, number][])(
  'test sees the stdin names in %s as Linux links',
  async (line, stdout, stderr, status) => {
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
  },
)
