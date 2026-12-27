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
import { CodeModeLimits } from './config.ts'

it('uses the default limits for an omitted or null config block', () => {
  const defaults = new CodeModeLimits()
  expect(CodeModeLimits.fromConfig(undefined)).toEqual(defaults)
  expect(CodeModeLimits.fromConfig(null)).toEqual(defaults)
})

it('requires a mapping of known wire keys for Code Mode limits', () => {
  expect(() => CodeModeLimits.fromConfig([])).toThrow('code_mode_limits must be a mapping')
  expect(() => CodeModeLimits.fromConfig({ maxCalls: 8 })).toThrow(
    'unknown code_mode_limits key: maxCalls',
  )
})

it('preserves Code Mode limits from config through a snapshot', async () => {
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
    const expected = new CodeModeLimits({ maxCalls: 8, maxRequestBytes: 200 })
    expect(ws.codeMode).toBe('claude_code')
    expect(ws.codeModeLimits).toEqual(expected)
    expect(ws.codeModeLimits.maxTotalRequestBytes).toBe(8388608)
    expect((await ws.session('agent')).codeModeLimits).toEqual(expected)
    const copy = await ws.copy()
    try {
      expect(copy.codeMode).toBe('claude_code')
      expect(copy.codeModeLimits).toEqual(expected)
    } finally {
      await copy.close()
    }
  } finally {
    await ws.close()
  }
})

it('rejects an invalid mode or unknown limits at construction', () => {
  expect(() => new Workspace({}, { codeMode: 'other' as 'codex' })).toThrow(/code_mode/)
  const limits = { maxCalls: 10, unknown: 10 }
  expect(() => new Workspace({}, { codeModeLimits: limits })).toThrow(/unknown/)
})

it.each([0, -1, true, '12', 1.5, 2 ** 53, null])('rejects invalid budgets (%j)', (bad) => {
  expect(() => loadWorkspaceConfig({ mounts: {}, code_mode_limits: { max_calls: bad } })).toThrow()
  expect(() => new Workspace({}, { codeModeLimits: { maxCalls: bad as number } })).toThrow()
})
