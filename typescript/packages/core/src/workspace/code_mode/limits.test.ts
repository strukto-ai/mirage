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
import { CLI } from '../../commands/cli/types.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { QuickJsRuntime } from '../../runtime/js/quickjs/runtime.ts'
import { MontyRuntime } from '../../runtime/python/monty/runtime.ts'
import { ScriptSource } from '../../runtime/types.ts'
import { MountMode } from '../../types.ts'
import { codeMode } from '../agent/operations.ts'
import { Workspace } from '../workspace/workspace.ts'
import { CodeModeLimits } from './config.ts'
import { ProgramBudget } from './limits.ts'

it('charges only accepted calls and delivered values', () => {
  const notes: string[] = []
  const budget = new ProgramBudget(
    new CodeModeLimits({
      maxConcurrentCalls: 1,
      maxCalls: 2,
      maxRequestBytes: 3,
      maxResponseBytes: 4,
      maxTotalRequestBytes: 5,
      maxTotalResponseBytes: 6,
    }),
    (kind) => {
      notes.push(kind)
      return undefined
    },
  )
  for (let i = 0; i < 2; i++)
    expect(() => {
      budget.admit('a', 4, 0)
    }).toThrow(/REQUEST_BYTES_EXCEEDED/)
  expect(notes).toEqual(['limit'])
  budget.admit('a', 3, 0)
  expect(() => {
    budget.admit('b', 2, 1)
  }).toThrow(/CONCURRENT_CALLS_EXCEEDED/)
  expect(() => {
    budget.admit('b', 3, 0)
  }).toThrow(/TOTAL_REQUEST_BYTES_EXCEEDED/)
  budget.admit('b', 2, 0)
  expect(() => {
    budget.admit('c', 1, 0)
  }).toThrow(/TOTAL_CALLS_EXCEEDED/)
  expect(() => {
    budget.reply('a', 5)
  }).toThrow(/RESPONSE_BYTES_EXCEEDED/)
  budget.reply('b', 4)
  expect(() => {
    budget.reply('c', 3)
  }).toThrow(/TOTAL_RESPONSE_BYTES_EXCEEDED/)
  budget.reply('c', 2)
  expect(notes).toHaveLength(6)
})

for (const runtime of ['monty', 'quickjs'] as const) {
  const js = runtime === 'quickjs'
  it.skipIf(js && !process.env.MIRAGE_QUICKJS_HOME)(
    `charges failed CLI responses against the ${runtime} program budget`,
    async () => {
      const ws = new Workspace(
        {},
        {
          mode: MountMode.EXEC,
          machines: js ? [new MontyRuntime(), new QuickJsRuntime()] : [new MontyRuntime()],
          codeMode: 'claude_code',
          codeModeLimits: { maxCalls: 3, maxResponseBytes: 4, maxTotalResponseBytes: 4 },
        },
      )
      try {
        ws.registerCli(
          'fail',
          new CLI({
            spec: new CommandSpec({ name: 'fail' }),
            script: new ScriptSource('raise SystemExit(argv[1])'),
          }),
        )
        const code = js
          ? `for (const message of ['x'.repeat(128), 'π', 'π', 'π']) {
  try { await tools.mcp__fail__fail({args: [message]}) }
  catch (error) { log(error.message) }
}`
          : `for message in ['x' * 128, 'π', 'π', 'π']:
    try:
        await tools['mcp__fail__fail'](args=[message])
    except RuntimeError as error:
        print(error)`
        const result = await codeMode(ws, runtime).execute({ code })
        expect(result.isError).toBeFalsy()
        const text = result.content.map((item) => item.text).join('')
        expect(text).not.toContain('x'.repeat(128))
        expect(text.trimEnd().split('\n')).toEqual([
          'mcp__fail__fail: RESPONSE_BYTES_EXCEEDED (130 > 4). Call ran but its response was withheld. Verify writes before retrying.',
          'π',
          'mcp__fail__fail: TOTAL_RESPONSE_BYTES_EXCEEDED (8 > 4). Call ran but its response was withheld. Verify writes before retrying.',
          'mcp__fail__fail: TOTAL_CALLS_EXCEEDED (4 > 3). Call never started. Continue remaining work in a new execution.',
        ])
      } finally {
        await ws.close()
      }
    },
  )
  it.skipIf(js && !process.env.MIRAGE_QUICKJS_HOME)(
    `reports caught ${runtime} errors and applies workspace budgets`,
    async () => {
      const code = js
        ? `try {
  for (let i=0; i<2; i++) await tools.tool_search({ query: 'π' })
} catch (error) { text('caught') }`
        : `try:
    for i in range(2):
        await tools['tool_search'](query='π')
except RuntimeError:
    print('caught')`
      for (const [codeModeLimits, message] of [
        [{ maxCalls: 1 }, 'TOTAL_CALLS_EXCEEDED (2 > 1). Call never started'],
        [{ maxCalls: 2, maxRequestBytes: 13 }, 'REQUEST_BYTES_EXCEEDED (14 > 13)'],
        [
          { maxCalls: 2, maxRequestBytes: 14, maxResponseBytes: 11 },
          'RESPONSE_BYTES_EXCEEDED (12 > 11). Call ran but its response was withheld',
        ],
        [{ maxCalls: 2, maxRequestBytes: 14, maxResponseBytes: 12 }, ''],
      ] as const) {
        const ws = new Workspace(
          {},
          {
            mode: MountMode.EXEC,
            machines: [js ? new QuickJsRuntime() : new MontyRuntime()],
            codeModeLimits,
          },
        )
        try {
          const tool = codeMode(ws)
          if (codeModeLimits.maxCalls === 1) expect(tool.description).toContain('limited to 1,')
          const result = await tool.execute({ code })
          expect(result.isError).toBeFalsy()
          const text = result.content.map((item) => item.text).join('')
          if (message) {
            expect(text).toContain('caught\ntool_search: ' + message)
            expect(text.match(/EXCEEDED/g)).toHaveLength(1)
          } else expect(text).toBe('')
        } finally {
          await ws.close()
        }
      }
    },
  )
}
