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
import { bearerConfig, servedMcp, TITLE, TOKEN } from '../../../../tests/fixtures/mcp_server.ts'
import { MCPConfig } from '../../../core/mcp/config.ts'
import type * as constants from '../../../core/mcp/constants.ts'
import { MAX_REPLY, MAX_TOOLS } from '../../../core/mcp/constants.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import {
  buildCli,
  mcpCli,
  mcpSource,
  MCPToolsError,
  type MCPSource,
  type MCPTool,
} from './index.ts'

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

afterEach(() => {
  limits.timeout = 0
})

const SCHEMA = {
  type: 'object',
  properties: { name: { type: 'string' } },
  required: ['name'],
}

function tool(name: string, readOnly = false): MCPTool {
  return {
    name,
    description: 'Add an item.\nIt lands last.',
    inputSchema: SCHEMA,
    annotations: readOnly ? { readOnlyHint: true } : {},
  }
}

const SOURCE: MCPSource = { title: 'Items', tools: [tool('list_items', true), tool('add_item')] }

describe('buildCli', () => {
  it('makes one subcommand per tool with dashes for underscores', () => {
    const cli = buildCli(SOURCE)
    expect(cli.spec.subcommands.map((s) => s.name)).toEqual(['list-items', 'add-item'])
    expect(Object.keys(cli.handlers).sort()).toEqual(['add-item', 'list-items'])
    expect(cli.spec.name).toBe('mcp')
    expect(cli.spec.description).toBe('Items')
  })

  it('reads a camelCase tool as dashed words and keeps its name', () => {
    // Langfuse's MCP names its tools in camelCase; each becomes lower-case
    // words joined by dashes, as an OpenAPI operation does. A name with no
    // such word keeps its spelling.
    const source: MCPSource = {
      title: 't',
      tools: [tool('listObservations'), tool('getV4MigrationData'), tool('日本')],
    }
    expect(buildCli(source).spec.subcommands.map((s) => s.name)).toEqual([
      'list-observations',
      'get-v4-migration-data',
      '日本',
    ])
  })

  it('carries the compact schema and the long description in the help of a composed schema', () => {
    const other = { type: 'object', properties: { id: { type: 'string' } } }
    const composed: MCPTool = {
      ...tool('add_item'),
      inputSchema: { type: 'object', anyOf: [SCHEMA, other] },
    }
    const leaf = buildCli({ title: 'Items', tools: [composed] }).spec.subcommands[0]
    expect(leaf?.description).toBe('Add an item.')
    expect(leaf?.epilog).toBe(
      'It lands last.\n\nJSON arguments (schema):\n' +
        '{"type":"object","anyOf":[{"type":"object","properties":{"name":{"type":"string"}},"required":["name"]},' +
        '{"type":"object","properties":{"id":{"type":"string"}}}]}',
    )
  })

  it('merges a $ref and allOf into flags and keeps a $ref enum its choices', () => {
    const paint: MCPTool = {
      name: 'paint',
      description: 'Paint.',
      inputSchema: {
        $defs: {
          Base: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
          Color: { type: 'string', enum: ['red', 'blue'] },
        },
        allOf: [
          { $ref: '#/$defs/Base' },
          {
            type: 'object',
            properties: { color: { $ref: '#/$defs/Color', description: 'Hue.' } },
          },
        ],
      },
      annotations: {},
    }
    const cli = buildCli({ title: 'Items', tools: [paint] })
    const leaf = cli.spec.subcommands[0]
    expect(leaf?.arguments.map((a) => [a.names, a.required, a.choices, a.help])).toEqual([
      [['--name'], true, [], null],
      [['--color'], false, ['red', 'blue'], 'Hue.'],
    ])
    expect(cli.spec.epilog).toBe(
      'Each subcommand takes its arguments as flags; its --help lists them.',
    )
  })

  it('keeps the properties of a $ref beside the ones written with it', () => {
    const pair: MCPTool = {
      name: 'pair',
      description: 'Pair.',
      inputSchema: {
        $defs: {
          Base: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
        },
        $ref: '#/$defs/Base',
        properties: { y: { type: 'string' } },
        required: ['y'],
      },
      annotations: {},
    }
    const leaf = buildCli({ title: 'Items', tools: [pair] }).spec.subcommands[0]
    expect(leaf?.arguments.map((a) => [a.names, a.required])).toEqual([
      [['--x'], true],
      [['--y'], true],
    ])
  })

  it.each([
    [{ additionalProperties: { type: 'string' } }],
    [{ patternProperties: { '^x-': { type: 'string' } } }],
  ])('keeps the JSON string of an allOf taking free-form keys (%j)', (branch) => {
    const tag: MCPTool = {
      name: 'tag',
      description: 'Tag.',
      inputSchema: { type: 'object', allOf: [branch] },
      annotations: {},
    }
    const leaf = buildCli({ title: 'Items', tools: [tag] }).spec.subcommands[0]
    expect(leaf?.arguments.map((a) => a.names)).toEqual([['JSON']])
  })

  it('follows the read-only hint for write', () => {
    const cli = buildCli(SOURCE)
    expect(cli.handlers['list-items']?.write).toBe(false)
    expect(cli.handlers['add-item']?.write).toBe(true)
  })

  it('carries its source and config model', () => {
    const cli = buildCli(SOURCE)
    expect(cli.source).toBe(SOURCE)
    expect(cli.configModel).toBe(MCPConfig)
  })

  it.each([
    [[], 'lists no tools'],
    [['-'], "would become the option '-'"],
    [['a_b', 'a-b'], "both become 'a-b'"],
    [['listItems', 'list_items'], "both become 'list-items'"],
  ])('refuses a tool list no CLI can be made from (%j)', (names, wording) => {
    const source = { title: 't', tools: names.map((n) => tool(n)) }
    expect(() => buildCli(source)).toThrow(MCPToolsError)
    expect(() => buildCli(source)).toThrow(wording)
  })
})

describe('a tool list past a cap', () => {
  it('refuses more tools than the cap', () => {
    const names = Array.from({ length: MAX_TOOLS + 1 }, (_, i) => `t${String(i)}`)
    expect(
      Object.keys(buildCli({ title: 't', tools: names.slice(1).map((n) => tool(n)) }).handlers),
    ).toHaveLength(MAX_TOOLS)
    expect(() => buildCli({ title: 't', tools: names.map((n) => tool(n)) })).toThrow(
      new MCPToolsError(`the server lists more than ${String(MAX_TOOLS)} tools`),
    )
  })

  it.each(['application/json', 'text/event-stream'])(
    'refuses a listing past the reply cap as %s',
    async (contentType) => {
      const fake = await servedMcp()
      try {
        fake.oversized['tools/list'] = contentType
        const error: unknown = await mcpCli(bearerConfig(fake)).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(MCPToolsError)
        expect((error as Error).message).toBe(
          `cannot list the server's tools: MCP server reply exceeds ${String(MAX_REPLY)} bytes`,
        )
      } finally {
        await fake.close()
      }
    },
  )

  it('holds every page of a listing to one reply cap', async () => {
    const third = 'x'.repeat(Math.floor(MAX_REPLY / 3))
    const tools = [0, 1, 2].map((i) => ({
      name: `t${String(i)}`,
      description: third,
      inputSchema: { type: 'object' as const },
    }))
    const two = await servedMcp(tools.slice(0, 2))
    const three = await servedMcp(tools)
    try {
      expect(Object.keys((await mcpCli(bearerConfig(two))).handlers)).toHaveLength(2)
      const error: unknown = await mcpCli(bearerConfig(three)).then(
        () => null,
        (e: unknown) => e,
      )
      expect(error instanceof MCPToolsError && error.message.includes('reply exceeds')).toBe(true)
    } finally {
      await two.close()
      await three.close()
    }
  })
})

it('keeps wire definitions in mcpSource before CLI name checks', async () => {
  const tools = [
    {
      name: 'get_item',
      title: 'Get an item',
      inputSchema: { ...SCHEMA, type: 'object' as const },
      outputSchema: { type: 'object' as const, additionalProperties: true },
      annotations: { readOnlyHint: true },
      _meta: { 'example.org/tag': { value: null } },
    },
    { name: 'get-item', inputSchema: { type: 'object' as const } },
  ]
  const fake = await servedMcp(tools)
  try {
    const source = await mcpSource(bearerConfig(fake))
    expect(source.tools.map((tool) => tool.definition)).toStrictEqual(tools)
    await expect(mcpCli(bearerConfig(fake))).rejects.toThrow("both become 'get-item'")
  } finally {
    await fake.close()
  }
})

describe('mcpCli', () => {
  it('reads every page of the tool list', async () => {
    const fake = await servedMcp()
    try {
      const cli = await mcpCli(bearerConfig(fake))
      expect(cli.spec.subcommands.map((s) => s.name)).toEqual([
        'list-items',
        'add-item',
        'fail-always',
        'wait-forever',
        'echo-args',
      ])
      expect(cli.spec.description).toBe(TITLE)
      expect(cli.handlers['list-items']?.write).toBe(false)
      expect(cli.handlers['add-item']?.write).toBe(true)
    } finally {
      await fake.close()
    }
  })

  it('reads a tool list to 64 pages and no further', async () => {
    const fake = await servedMcp()
    const config = bearerConfig(fake)
    try {
      fake.pages = 64
      expect((await mcpCli(config)).spec.subcommands).toHaveLength(5)
      fake.pages = 65
      await expect(mcpCli(config)).rejects.toThrow(/64/)
    } finally {
      await fake.close()
    }
  })

  it.each(['initialize', 'notifications/initialized'])(
    'reports a listing timeout when %s hangs',
    async (rpc) => {
      const fake = await servedMcp()
      try {
        limits.timeout = 1
        fake.hungRpc = rpc
        await expect(mcpCli(bearerConfig(fake))).rejects.toMatchObject({
          message: "cannot list the server's tools: MCP server timed out",
        })
        expect(fake.requests.map((request) => request.rpc)).toContain(rpc)
      } finally {
        await fake.close()
      }
    },
  )

  it('gives a tool listing one deadline across its pages', async () => {
    const fake = await servedMcp()
    try {
      limits.timeout = 1
      fake.pages = 5
      fake.pageDelay = 400
      const error: unknown = await mcpCli(bearerConfig(fake)).then(
        () => null,
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(MCPToolsError)
      expect((error as Error).message).toBe("cannot list the server's tools: MCP server timed out")
    } finally {
      await fake.close()
    }
  })

  it('ends a listing by its deadline when the session end hangs', async () => {
    const fake = await servedMcp()
    try {
      limits.timeout = 1
      fake.pages = 5
      fake.pageDelay = 400
      fake.hungDelete = true
      const started = Date.now()
      const error: unknown = await mcpCli(bearerConfig(fake)).then(
        () => null,
        (e: unknown) => e,
      )
      const elapsed = Date.now() - started
      expect((error as Error).message).toBe("cannot list the server's tools: MCP server timed out")
      expect(elapsed).toBeLessThan(1800)
    } finally {
      await fake.close()
    }
  })

  it('never repeats the token when a listing is refused', async () => {
    const fake = await servedMcp()
    try {
      const error: unknown = await mcpCli({
        url: fake.url,
        auth: { type: 'bearer', token: 's3cr3t-x' },
      }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(MCPToolsError)
      expect((error as Error).message).toContain("cannot list the server's tools: ")
      expect((error as Error).message).not.toContain('s3cr3t-x')
    } finally {
      await fake.close()
    }
  })

  it('refuses a config MCPConfig refuses before any request', async () => {
    const fake = await servedMcp()
    try {
      await expect(
        mcpCli({ url: fake.url, auth: { type: 'bearer', token: TOKEN, extra: 1 } }),
      ).rejects.toThrow()
      expect(fake.requests).toEqual([])
    } finally {
      await fake.close()
    }
  })
})

describe('buildCli with flags', () => {
  it('gives each subcommand one option per argument by default', () => {
    const cli = buildCli({ title: 'Items', tools: [tool('add_item')] })
    const leaf = cli.spec.subcommands[0]
    expect(leaf?.arguments.map((a) => [a.names, a.required])).toEqual([[['--name'], true]])
    expect(cli.spec.epilog).toBe(
      'Each subcommand takes its arguments as flags; its --help lists them.',
    )
  })

  it('takes flags from mcpCli', async () => {
    const fake = await servedMcp()
    const ws = new Workspace({})
    try {
      const config = bearerConfig(fake)
      ws.registerCli('items', await mcpCli(config), config)
      const result = await ws.shell("items add-item --name 'login bug'")
      expect([result.exitCode, result.stdoutText]).toEqual([0, 'added login bug\n'])
    } finally {
      await ws.close()
      await fake.close()
    }
  })

  it('keeps the JSON string for a composed schema', () => {
    const search: MCPTool = {
      name: 'search',
      description: 'Search.',
      inputSchema: {
        type: 'object',
        oneOf: [
          { properties: { query: { type: 'string' } } },
          { properties: { id: { type: 'string' } } },
        ],
      },
      annotations: {},
    }
    const cli = buildCli({ title: 'Items', tools: [search, tool('add_item')] })
    const leaf = cli.spec.subcommands[0]
    expect(leaf?.arguments.map((a) => [a.names, a.nargs])).toEqual([[['JSON'], '?']])
    expect(cli.spec.epilog).toBe(
      'Each subcommand takes its arguments as flags, except search, which ' +
        "takes a single JSON string; a subcommand's --help shows its usage.",
    )
  })

  it('refuses an argument with no option name', () => {
    const odd: MCPTool = {
      name: 'odd',
      description: 'Odd.',
      inputSchema: { properties: { '': { type: 'string' } } },
      annotations: {},
    }
    expect(() => buildCli({ title: 'Items', tools: [odd] })).toThrow(
      "tool 'odd': property '' has no option name of its own",
    )
  })
})

describe('SKILL.md', () => {
  it('lists each tool by name', async () => {
    const ws = new Workspace({})
    ws.registerCli('items', buildCli({ title: 'Items', tools: [tool('add_item')] }), {
      url: 'http://127.0.0.1:9/mcp',
    })
    expect((await ws.skillMd()).endsWith('\nitems (1): add-item\n')).toBe(true)
  })
})
