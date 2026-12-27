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

import { onLog } from '../../../../test-utils.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GIT } from './index.ts'

it('tells the parents of what is no commit at debug', async () => {
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  const debug = vi.fn()
  const stop = onLog('mirage.commands.cli.builtin.git.revparse', 'debug', debug)
  await ws.shell("git init -q /repo && git -C /repo log 'nosuch^!'")
  stop()
  await ws.close()
  expect(debug.mock.calls.map(([message]: unknown[]) => message)).toEqual([
    "'nosuch' names no commit, so 'nosuch^!' is one name",
  ])
})
