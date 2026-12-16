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
  LOGO,
  servedMcp,
  TOOLS,
} from '../../../../tests/fixtures/mcp_server.ts'
import { decodeBase64 } from '../../../utils/base64.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { buildCli, mcpSource } from './build.ts'
import { mcpCli } from './index.ts'

const opened: { ws?: Workspace; fake: FakeMCP }[] = []

afterEach(async () => {
  for (const { ws, fake } of opened.splice(0)) {
    await ws?.close()
    await fake.close()
  }
})

async function served(catalog = true): Promise<FakeMCP> {
  const fake = await servedMcp(TOOLS, catalog)
  opened.push({ fake })
  return fake
}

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

describe('an MCP server with resources and prompts', () => {
  it('gains four subcommands', async () => {
    const source = await mcpSource(bearerConfig(await served()))
    expect([source.resources, source.prompts]).toEqual([true, true])
    const names = buildCli(source).spec.subcommands.map((spec) => spec.name)
    expect(names.slice(-4)).toEqual([
      'list-resources',
      'read-resource',
      'list-prompts',
      'get-prompt',
    ])
  })

  it('gains none without them', async () => {
    const source = await mcpSource(bearerConfig(await served(false)))
    expect([source.resources, source.prompts]).toEqual([false, false])
    expect(buildCli(source).spec.subcommands.map((spec) => spec.name)).not.toContain(
      'list-resources',
    )
  })

  it('lets a tool keep a name a subcommand would take', () => {
    const tool = {
      name: 'read_resource',
      description: 'Read.',
      inputSchema: { type: 'object' },
      annotations: {},
    }
    const cli = buildCli({ title: 'S', tools: [tool], resources: true })
    expect(cli.spec.subcommands.map((spec) => spec.name)).toEqual([
      'read-resource',
      'list-resources',
    ])
  })

  it('makes a CLI from resources alone', () => {
    const cli = buildCli({ title: 'S', tools: [], resources: true })
    expect(cli.spec.subcommands.map((spec) => spec.name)).toEqual([
      'list-resources',
      'read-resource',
    ])
  })

  it('lists resources then templates, one a line', async () => {
    const [code, out, err] = await run('fx list-resources')
    expect([code, err]).toEqual([0, ''])
    expect(
      new TextDecoder()
        .decode(out)
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown),
    ).toEqual([
      { uri: 'items://catalog/apple.txt', name: 'apple', mimeType: 'text/plain', size: 6 },
      { uri: 'items://logo.png', name: 'logo', mimeType: 'image/png' },
      { uriTemplate: 'items://catalog/{name}.txt', name: 'item' },
    ])
  })

  it('reads text, and a lone blob as its bytes', async () => {
    expect(await run('fx read-resource items://catalog/pear.txt')).toEqual([0, text('pear!\n'), ''])
    expect(await run('fx read-resource items://logo.png')).toEqual([0, decodeBase64(LOGO), ''])
  })

  it('exits 1 naming the server error for a resource that is not there', async () => {
    const [code, out, err] = await run('fx read-resource items://nope')
    expect([code, out]).toEqual([1, new Uint8Array()])
    expect(err.startsWith('read-resource: MCP server failed: ')).toBe(true)
    expect(err.endsWith('no resource items://nope\n')).toBe(true)
    expect(err).not.toContain('Error:')
  })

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
