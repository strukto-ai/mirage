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

import { open } from '../../../tests/fixtures/judged_lines.ts'
import { afterEach, expect, it } from 'vitest'
import { SessionProfile } from '../../policy/profile.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'

afterEach(async () => {
  for (const w of open.splice(0)) await w.close()
})

it.each(['~/secret', '~agent/secret'])(
  'reads %s as the user’s home when the line is judged',
  async (operand) => {
    // HOME is unset, so `~` is the user's home in the user database, as the
    // run expands it; the whole-line check reads the same path.
    const agent = SessionProfile({
      commands: {
        '*': 'deny',
        echo: 'allow',
        cat: [
          'allow',
          { decision: 'deny', reason: 'the secret is refused', paths: ['/home/agent/secret'] },
        ],
      },
    })
    const w = new Workspace(
      { '/data': new RAMVFS(), '/home': new RAMVFS() },
      { mode: MountMode.WRITE, profiles: { agent } },
    )
    open.push(w)
    await w.shell('mkdir -p /home/agent')
    await w.vfs.write('/home/agent/secret', new TextEncoder().encode('s\n'))
    w.createSession('a', { profile: 'agent' })
    const ran = await w.shell(`echo changed > /data/marker; cat ${operand}`, { sessionId: 'a' })
    expect(ran.exitCode).toBe(1)
    expect(await w.vfs.readdir('/data')).not.toContain('/data/marker')
  },
)
