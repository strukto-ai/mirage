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

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  bearerConfig,
  type FakeMCP,
  opens,
  servedMcp,
  TOKEN,
} from '../../../../tests/fixtures/mcp_server.ts'
import type { CallToolResult } from '@modelcontextprotocol/client'
import type * as constants from '../../../core/mcp/constants.ts'
import { MAX_REPLY } from '../../../core/mcp/constants.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { buildCli, mcpSource } from './build.ts'
import { causes, render } from './call.ts'
import { mcpCli } from './index.ts'

const limits = vi.hoisted(() => ({ timeout: 0 }))

vi.mock('../../../core/mcp/constants.ts', async (importOriginal) => {
  const real = await importOriginal<typeof constants>()
  return {
    ...real,
    get TIMEOUT() {
      return limits.timeout || real.TIMEOUT
    },
  }
})

const opened: { ws: Workspace; fake: FakeMCP }[] = []

const FREE_FORM = { type: 'object', additionalProperties: true }

async function installed(): Promise<{ ws: Workspace; fake: FakeMCP }> {
  const fake = await servedMcp()
  const config = bearerConfig(fake)
  const source = await mcpSource(config)
  const tools = source.tools.map((tool) =>
    ['echo_args', 'fail_always'].includes(tool.name) ? { ...tool, inputSchema: FREE_FORM } : tool,
  )
  const ws = new Workspace({ '/data': new RAMVFS() })
  ws.registerCli('fx', buildCli({ ...source, tools }), config)
  opened.push({ ws, fake })
  return { ws, fake }
}

afterEach(async () => {
  limits.timeout = 0
  for (const { ws, fake } of opened.splice(0)) {
    await ws.close()
    await fake.close()
  }
})

describe('an MCP tool call', () => {
  it('passes the arguments verbatim', async () => {
    const { ws } = await installed()
    const result = await ws.shell(`fx echo-args '{"b": 1, "a": [1, 2]}'`)
    const empty = await ws.shell('fx echo-args')
    expect([result.exitCode, result.stdoutText]).toEqual([0, '{"a": [1, 2], "b": 1}\n'])
    expect(empty.stdoutText).toBe('{}\n')
  })

  it('prints text blocks as text', async () => {
    const { ws } = await installed()
    expect((await ws.shell('fx list-items')).stdoutText).toBe('apple\nbanana\n')
  })

  it.each([
    ["'{nope'", 'echo-args: invalid JSON\n'],
    ['\'{"n": 1e400}\'', 'echo-args: invalid JSON\n'],
    ["'[1]'", 'echo-args: JSON must be an object\n'],
    ["'null'", 'echo-args: JSON must be an object\n'],
    ["'{}' '{}'", 'echo-args: takes one JSON object\n'],
  ])('exits 2 for operands that are not one JSON object (%s)', async (operands, stderr) => {
    const { ws, fake } = await installed()
    const before = fake.requests.length
    const result = await ws.shell(`fx echo-args ${operands}`)
    expect([result.exitCode, result.stderrText]).toEqual([2, stderr])
    expect(fake.requests.length).toBe(before)
  })

  it('exits 1 with the text on stderr for a tool error', async () => {
    const { ws } = await installed()
    const result = await ws.shell('fx fail-always')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([1, '', 'boom\n'])
  })

  it('says a tool error that has no text', async () => {
    const { ws } = await installed()
    const result = await ws.shell(`fx fail-always '{"quiet": true}'`)
    expect([result.exitCode, result.stderrText]).toEqual([
      1,
      'fail-always: the tool reported an error\n',
    ])
  })

  it('exits 1 without the token when the server is gone', async () => {
    const fake = await servedMcp()
    const config = bearerConfig(fake)
    const cli = await mcpCli(config)
    await fake.close()
    const ws = new Workspace({ '/data': new RAMVFS() })
    ws.registerCli('fx', cli, config)
    try {
      const result = await ws.shell('fx list-items')
      expect(result.exitCode).toBe(1)
      expect(result.stderrText.startsWith('list-items: MCP server failed: ')).toBe(true)
      expect(result.stderrText).not.toContain(TOKEN)
    } finally {
      await ws.close()
    }
  })

  it('exits 1 and says so for a call past the timeout, dropping the client', async () => {
    const { ws, fake } = await installed()
    limits.timeout = 1
    const result = await ws.shell('fx wait-forever')
    expect([result.exitCode, result.stderrText]).toEqual([
      1,
      'wait-forever: MCP server timed out\n',
    ])
    const before = opens(fake)
    expect((await ws.shell('fx list-items')).stdoutText).toBe('apple\nbanana\n')
    expect(opens(fake)).toBe(before + 1)
  })

  it('exits 1 and says so for a server that never opens a session', async () => {
    const { ws, fake } = await installed()
    limits.timeout = 1
    fake.stalling = true
    const result = await ws.shell('fx list-items')
    expect([result.exitCode, result.stderrText]).toEqual([1, 'list-items: MCP server timed out\n'])
  })
})

describe('a reply past the cap', () => {
  it.each(['application/json', 'text/event-stream'])(
    'exits 1 and says so for %s, and the next call answers',
    async (contentType) => {
      const { ws, fake } = await installed()
      limits.timeout = 20
      fake.oversized['tools/call'] = contentType
      const result = await ws.shell('fx list-items')
      delete fake.oversized['tools/call']
      const after = await ws.shell('fx list-items')
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        1,
        '',
        `list-items: MCP server reply exceeds ${String(MAX_REPLY)} bytes\n`,
      ])
      expect(after.stdoutText).toBe('apple\nbanana\n')
    },
  )

  it('reads a compressed reply', async () => {
    const { ws, fake } = await installed()
    fake.encoding = 'gzip'
    const result = await ws.shell('fx list-items')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([0, 'inflated\n', ''])
  })

  it('holds a compressed reply to the cap once inflated', async () => {
    const { ws, fake } = await installed()
    fake.encoding = 'gzip'
    fake.padding = MAX_REPLY
    const result = await ws.shell('fx list-items')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      1,
      '',
      `list-items: MCP server reply exceeds ${String(MAX_REPLY)} bytes\n`,
    ])
  })
})

describe('causes', () => {
  it('names each leaf error inside an aggregate, and a thrown non-error as it is', () => {
    const nested = new AggregateError([
      new TypeError('a'),
      new AggregateError([new RangeError('b')]),
    ])
    expect(causes(nested)).toEqual(['TypeError: a', 'RangeError: b'])
    expect(causes('plain')).toEqual(['plain'])
  })
})

describe('render', () => {
  const text = (value: string) => ({ type: 'text' as const, text: value })
  const image = { type: 'image' as const, data: 'AAE=', mimeType: 'image/png' }
  const blob = (uri: string, data: string, mimeType?: string) => ({
    type: 'resource' as const,
    resource: { uri, blob: data, ...(mimeType === undefined ? {} : { mimeType }) },
  })
  const bytes = (value: string) => [...new TextEncoder().encode(value)]
  it.each<[CallToolResult['content'], Record<string, unknown> | undefined, number[]]>([
    [[], undefined, []],
    [[text('a\n')], undefined, bytes('a\n')],
    [[text('a'), text('b')], undefined, bytes('a\nb\n')],
    [[text('a')], { n: 1 }, bytes('a\n')],
    [[], { n: 1 }, bytes('{"n":1}\n')],
    [[image], undefined, [0, 1]],
    [[text('see'), image], undefined, bytes('see\n[image: image/png, 2 bytes]\n')],
    [[blob('file:///a.pdf', 'AAE', 'application/pdf')], undefined, [0, 1]],
    [
      [
        text('x'),
        blob('file:///a.pdf', 'AAE='),
        { type: 'resource' as const, resource: { uri: 'file:///a.md', text: '# A' } },
      ],
      undefined,
      bytes('x\n[resource: file:///a.pdf, 2 bytes]\n# A\n'),
    ],
    [
      [{ type: 'image' as const, data: '*', mimeType: 'image/png' }],
      undefined,
      bytes('{"type":"image","data":"*","mimeType":"image/png"}\n'),
    ],
  ])('renders %j with structured %j', (content, structuredContent, out) => {
    expect([...render({ content, ...(structuredContent ? { structuredContent } : {}) })]).toEqual(
      out,
    )
  })
})

describe('a flag-mode MCP tool call', () => {
  it('sends its options as the arguments', async () => {
    const { ws, fake } = await installed()
    const added = await ws.shell('fx add-item --name pear')
    const missing = await ws.shell('fx add-item')
    const stray = await ws.shell('fx list-items extra')
    expect([added.exitCode, added.stdoutText]).toEqual([0, 'added pear\n'])
    expect(missing.exitCode).toBe(2)
    expect(missing.stderrText).toContain("option '--name' is required")
    expect([stray.exitCode, stray.stderrText]).toEqual([
      2,
      'list-items: unrecognized arguments: extra\n',
    ])
    expect(fake.requests.filter((r) => r.rpc === 'tools/call')).toHaveLength(1)
  })
})
