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

import { isDeepStrictEqual } from 'node:util'
import { expect, it } from 'vitest'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { StateKey } from '@struktoai/mirage-core/workspace/snapshot/keys'
import { toStateDict } from '@struktoai/mirage-core/workspace/snapshot/state'
import type { WorkspaceStateDict } from '@struktoai/mirage-core/workspace/snapshot/types'
import { Workspace } from '@struktoai/mirage-node'
import { restoredConfig } from './restored.ts'

// What a snapshot saves that sets nothing up: what ran, what was read, and
// where the agent was.
const RECORDS: readonly string[] = [
  StateKey.MIRAGE_VERSION,
  StateKey.DEFAULT_SESSION_ID,
  StateKey.HISTORY,
  StateKey.JOBS,
  StateKey.LINES,
  StateKey.PROCESS_RECORDS,
  StateKey.FINGERPRINTS,
  StateKey.LIVE_ONLY_MOUNTS,
  StateKey.NODES,
]

async function saved(options = {}): Promise<WorkspaceStateDict> {
  const ws = new Workspace({ '/data': new RAMVFS() }, options)
  try {
    return await toStateDict(ws)
  } finally {
    await ws.close()
  }
}

/** Whether a load shows the same config whatever `key` holds. */
function unseen(state: WorkspaceStateDict, key: string): boolean {
  const shown = restoredConfig(state, undefined)
  return [2 ** 60, null].every((other) => {
    try {
      return isDeepStrictEqual(restoredConfig({ ...state, [key]: other }, undefined), shown)
    } catch {
      // It reads the key, and takes no such value there.
      return false
    }
  })
}

it('policy sees every setting a snapshot saves', async () => {
  const state = await saved()
  const kept = Object.keys(state).filter((key) => unseen(state, key))
  expect(kept.sort()).toEqual([...RECORDS].sort())
})

it('a setting an older snapshot never saved is not shown', async () => {
  const state = await saved({ codeModeLimits: { maxCalls: 8 } })
  expect(restoredConfig(state, undefined).code_mode_limits).toMatchObject({ max_calls: 8 })
  delete state.code_mode_limits
  expect(restoredConfig(state, undefined)).not.toHaveProperty('code_mode_limits')
})
