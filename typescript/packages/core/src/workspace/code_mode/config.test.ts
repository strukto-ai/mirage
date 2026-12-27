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
import { loadWorkspaceConfig } from '../../config.ts'
import { Workspace } from '../workspace/workspace.ts'
import { CodeModeLimits, WorkspaceSettings } from './config.ts'

it('merges, resets and snapshots workspace settings and announces changes', async () => {
  const source = loadWorkspaceConfig({
    mounts: {},
    code_mode: 'claude_code',
    code_mode_limits: { max_calls: 8, max_request_bytes: 200 },
  })
  const ws = new Workspace(
    {},
    {
      codeMode: source.codeMode ?? 'codex',
      codeModeLimits: source.codeModeLimits ?? {},
    },
  )
  try {
    const notices: number[] = []
    ws.onToolsChanged(() => notices.push(ws.codeModeLimits.maxCalls))
    expect(ws.codeMode).toBe('claude_code')
    expect(ws.codeModeLimits.maxCalls).toBe(8)
    expect(ws.codeModeLimits.maxTotalRequestBytes).toBe(8388608)
    const changed = await ws.updateSettings({
      codeMode: null,
      codeModeLimits: { maxCalls: null, maxConcurrentCalls: 5 },
    })
    expect(changed).toEqual(
      new WorkspaceSettings(
        'codex',
        new CodeModeLimits({ maxRequestBytes: 200, maxConcurrentCalls: 5 }),
      ),
    )
    expect(notices).toEqual([256])
    expect(await ws.updateSettings({})).toEqual(changed)
    await expect(
      ws.updateSettings({ codeMode: 'claude_code', codeModeLimits: { maxCalls: 0 } }),
    ).rejects.toThrow()
    expect(await ws.getSettings()).toEqual(changed)
    expect(notices).toEqual([256])
    const copy = await ws.copy()
    try {
      expect(await copy.getSettings()).toEqual(changed)
      expect(await copy.updateSettings({ codeModeLimits: null })).toEqual(new WorkspaceSettings())
      expect(await ws.getSettings()).toEqual(changed)
    } finally {
      await copy.close()
    }
  } finally {
    await ws.close()
  }
  await expect(ws.updateSettings({ codeModeLimits: null })).rejects.toThrow(/closed/)
})

it.each([0, -1, true, '12', 1.5, 2 ** 53, null])('rejects invalid budgets (%j)', (bad) => {
  expect(() => loadWorkspaceConfig({ mounts: {}, code_mode_limits: { max_calls: bad } })).toThrow()
})
