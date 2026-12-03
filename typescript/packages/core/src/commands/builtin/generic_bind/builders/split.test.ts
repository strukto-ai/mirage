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
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { FaultRAM } from '../../../../test-utils.ts'

// Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_split.py.
it.each([
  [
    [
      ['write', '/d/xaa', 'EACCES'],
      ['create', '/d/xaa', 'EACCES'],
    ],
    "mkdir d; printf 'a\\nb\\n' > f; cd d; split -l1 ../f; echo rc=$?",
    'rc=1\n',
    'split: xaa: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; split f; echo rc=$?; ls",
    'rc=1\nf\n',
    "split: cannot open 'f' for reading: Permission denied\n",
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
