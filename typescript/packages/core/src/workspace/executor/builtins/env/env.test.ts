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

import { describe, expect, it, vi } from 'vitest'
import { IOResult } from '../../../../io/types.ts'
import { JobConsole } from '../../../../shell/console/job_console.ts'
import { SessionState } from '../../../session/session.ts'
import { handleEnv } from './env.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { MountMode } from '../../../../types.ts'

describe('env', () => {
  it('runs its command where the statement writes', async () => {
    // env execs its command onto its own descriptors, so the command writes
    // into the statement's sink as it runs: `env yes | head -n1` ends once
    // head has its line, and stderr keeps its place (`2>&1`).
    const shell = vi.fn(() => Promise.resolve(new IOResult()))
    const sink = new JobConsole()
    await handleEnv(shell, ['yes'], new SessionState({ sessionId: 's1' }), null, sink)
    expect(shell).toHaveBeenCalledWith('yes', expect.objectContaining({ sink }))
  })
})

it('leaves a name that is not UTF-8 out of its command', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC })
  try {
    const io = await ws.shell("env -i A=1 $'B\\xff=2' printenv")
    expect([io.exitCode, io.stdoutText]).toEqual([0, 'A=1\n'])
  } finally {
    await ws.close()
  }
})
