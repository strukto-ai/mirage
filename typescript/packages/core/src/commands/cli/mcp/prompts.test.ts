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

import { afterEach, describe, expect, it } from 'vitest'
import {
  bearerConfig,
  type FakeMCP,
  servedMcp,
  TOOLS,
} from '../../../../tests/fixtures/mcp_server.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { mcpCli } from './index.ts'

const opened: { ws: Workspace; fake: FakeMCP }[] = []

afterEach(async () => {
  for (const { ws, fake } of opened.splice(0)) {
    await ws.close()
    await fake.close()
  }
})

async function run(line: string): Promise<[number, Uint8Array, string]> {
  const fake = await servedMcp(TOOLS, true)
  const config = bearerConfig(fake)
  const ws = new Workspace({ '/data': new RAMVFS() })
  ws.registerCli('fx', await mcpCli(config), config)
  opened.push({ ws, fake })
  const result = await ws.shell(line)
  return [result.exitCode, result.stdout, result.stderrText]
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value)

describe("an MCP server's prompts", () => {
  it('fills a prompt and prints each message', async () => {
    expect(await run('fx get-prompt summarize --arg item=pear --arg tone=brief')).toEqual([
      0,
      text('user: Summarize pear, brief.\nassistant: [image: image/png, 4 bytes]\n'),
      '',
    ])
  })

  it('lists each prompt and its arguments', async () => {
    const [code, out] = await run('fx list-prompts')
    expect(code).toBe(0)
    expect(JSON.parse(new TextDecoder().decode(out))).toEqual({
      name: 'summarize',
      description: 'Summarize an item.',
      arguments: [{ name: 'item', required: true }, { name: 'tone' }],
    })
  })

  it.each([
    [
      'fx get-prompt summarize --arg item',
      2,
      "get-prompt: --arg: expected KEY=VALUE, got 'item'\n",
    ],
    ['fx get-prompt summarize', 1, 'get-prompt: MCP server failed: '],
  ])('refuses %s', async (line, code, err) => {
    const [gotCode, out, gotErr] = await run(line)
    expect([gotCode, out]).toEqual([code, new Uint8Array()])
    expect(gotErr.startsWith(err)).toBe(true)
  })
})
