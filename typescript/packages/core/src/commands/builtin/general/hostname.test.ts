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

it('a display option with a name is the usage block', async () => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  const io = await ws.shell('hostname -s box')
  await ws.close()
  expect([io.exitCode, io.stdoutText]).toEqual([255, ''])
  expect(io.stderrText.startsWith('Usage: hostname ')).toBe(true)
})

// Setting the name, from an operand or from -F, is the refusal an
// unprivileged user gets.
it('setting the name is refused as for an unprivileged user', async () => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  const io = await ws.shell('hostname box; echo rc=$?; hostname -F /etc/hostname; echo rc=$?')
  await ws.close()
  expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([
    'rc=1\nrc=1\n',
    'hostname: you must be root to change the host name\n'.repeat(2),
    0,
  ])
})
