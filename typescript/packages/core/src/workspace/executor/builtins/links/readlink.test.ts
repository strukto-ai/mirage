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
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace.ts'

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory: /dev/stdin links to /proc/self/fd/0 and /dev/fd/0 to what the
// descriptor has open, missing with none open.
it.each([
  [
    'printf a > f; readlink /dev/fd/0 < f; readlink /dev/stdin/ < f; echo rc=$?',
    '/data/f\nrc=1\n',
    '',
    0,
  ],
  [
    'readlink -v /dev/fd/0 <&-; echo rc=$?',
    'rc=1\n',
    'readlink: /dev/fd/0: No such file or directory\n',
    0,
  ],
  [
    "printf a > f; readlink -e /dev/stdin < f; readlink -m /dev/stdin <&- | sed 's#/proc/[0-9]*/#/proc/PID/#'",
    '/data/f\n/proc/PID/fd/0\n',
    '',
    0,
  ],
  ['readlink /dev/stdin <&-', '/proc/self/fd/0\n', '', 0],
  ['readlink /dev/fd/0 < /dev/null', '/dev/null\n', '', 0],
  ['mkdir d; readlink /dev/fd/0 < d', '/data/d\n', '', 0],
])('reads the stdin names in %s as Linux links', async (line, stdout, stderr, status) => {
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

it('walks a closed stdin under -f to the running process', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell('readlink -f /dev/stdin <&-; echo $BASHPID')
    const [walked, pid] = new TextDecoder().decode(io.stdout).split('\n')
    expect(walked).toBe(`/proc/${pid ?? ''}/fd/0`)
  } finally {
    await ws.close()
  }
})
