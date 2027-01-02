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

import type { JsonSchemaType } from '@modelcontextprotocol/client'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker'
import { describe, expect, it, vi } from 'vitest'
import '../../clis/airtable.ts'
import '../../clis/ast_grep.ts'
import '../../clis/discord.ts'
import '../../clis/gh.ts'
import '../../clis/git.ts'
import '../../clis/gws.ts'
import '../../clis/hf.ts'
import '../../clis/himalaya.ts'
import '../../clis/hubspot.ts'
import '../../clis/linear.ts'
import '../../clis/ntn.ts'
import '../../clis/office.ts'
import '../../clis/pdf.ts'
import '../../clis/slack.ts'
import '../../clis/trello.ts'
import '../../clis/tvly.ts'
import { ConfigClient } from '../../core/api/base.ts'
import { isRecord, records } from '../../utils/records.ts'
import { TOKEN, TOOLS, bearerConfig, servedMcp } from '../../../tests/fixtures/mcp_server.ts'
import {
  PICTURE,
  SPEC as OPENAPI_SPEC,
  servedOpenapi,
} from '../../../tests/fixtures/openapi_server.ts'
import { encodeBase64 } from '../../stdlib/base64.ts'
import { functionsCli } from '../../commands/cli/functions/build.ts'
import { buildCli, mcpCli } from '../../commands/cli/mcp/build.ts'
import { buildCli as openapiCliOf, openapiCli } from '../../commands/cli/openapi/build.ts'
import { cliSpecFor, knownCliNames } from '../../commands/cli/specs.ts'
import { buildSource } from '../../core/openapi/spec.ts'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { parseLeaf, walk } from '../../commands/cli/walk.ts'
import type { CommandFnResult, Context } from '../../commands/types.ts'
import { FlagView } from '../../commands/spec/flag_view.ts'
import { Argument, CommandSpec } from '../../commands/spec/types.ts'
import { IOResult } from '../../io/types.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { FunctionError } from '../../runtime/errors.ts'
import { QuickJsRuntime } from '../../runtime/js/quickjs/runtime.ts'
import { MontyRuntime } from '../../runtime/python/monty/index.ts'
import { type CodeMode, ScriptSource } from '../../runtime/types.ts'
import { type JsonValue, MountMode, type PathSpec } from '../../types.ts'
import { MCPTool } from '../../tools/sources.ts'
import { Activity } from '../../utils/activity.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import {
  ToolFunction,
  WORDS_KEY,
  boundFunctions,
  callFunction,
  compiledTools,
  functionsOf,
  CompiledTools,
  mcpText,
} from './functions.ts'
import { ToolRegistry } from './registry.ts'
import { definitions, listing } from './search/code_mode.ts'
import type { CLIInstall, CLIShell } from './types.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

function acknowledge(
  _client: ConfigClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): CommandFnResult {
  const flags = new FlagView(ctx.flags, ctx.spec)
  if (texts[0] === 'INC-0')
    return [null, new IOResult({ exitCode: 1, stderr: ENC.encode('ack: no such incident\n') })]
  if (flags.asBool('quiet')) return [new Uint8Array(), new IOResult()]
  const by = flags.asStr('by') ?? ''
  return [ENC.encode(`acknowledged ${texts[0] ?? ''} by ${by}\n`), new IOResult()]
}

function listed(): CommandFnResult {
  return [
    ENC.encode('[{"id": "INC-1", "open": true}, {"id": "INC-2", "open": false}]\n'),
    new IOResult(),
  ]
}

const PAGER = new CLI({
  spec: new CommandSpec({
    name: 'pager',
    subcommands: [
      new CommandSpec({
        name: 'ack',
        description: 'Acknowledge an incident.',
        arguments: [
          new Argument('INCIDENT_ID', { help: 'The incident.' }),
          new Argument('--by', { required: true, help: 'Who acknowledges.' }),
          new Argument('--quiet', { action: 'store_true' }),
          new Argument('--label', { action: 'append' }),
          new Argument('--retries', { type: 'int' }),
          new Argument('--page', { action: 'store_true' }),
          new Argument('--no-page', { action: 'store_true' }),
        ],
      }),
      new CommandSpec({ name: 'list', description: 'List incidents.' }),
      new CommandSpec({
        name: 'raw',
        arguments: [new Argument('-v', { action: 'count' }), new Argument('words', { nargs: '*' })],
      }),
    ],
  }),
  handlers: {
    ack: new CLIHandler({ fn: acknowledge, write: true }),
    list: new CLIHandler({ fn: listed }),
    raw: new CLIHandler({ fn: listed }),
  },
})

function installOf(name: string, cli: CLI): CLIInstall {
  return { name, cli, config: null, client: new ConfigClient(), activity: new Activity() }
}

const ITEMS = buildCli({
  title: 'Items',
  tools: [
    {
      name: 'add_item',
      description: 'Add one item.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          count: { type: 'integer' },
          urgent: { type: 'boolean' },
          tags: { type: 'array', items: { type: 'string' } },
          meta: { type: 'object' },
        },
        required: ['name'],
      },
      annotations: {},
    },
    {
      name: 'any_of',
      description: 'Takes a composed schema.',
      inputSchema: { anyOf: [{ type: 'object' }] },
      annotations: {},
    },
  ],
})

function sample(schema: Readonly<Record<string, JsonValue>>): JsonValue {
  if (Array.isArray(schema.enum)) return schema.enum[0] ?? 'x'
  if (schema.type === 'array') return [sample((schema.items ?? {}) as Record<string, JsonValue>)]
  const samples: Record<string, JsonValue> = { boolean: true, integer: 2, number: 1.5 }
  return samples[typeof schema.type === 'string' ? schema.type : ''] ?? 'x'
}

describe('functionsOf', () => {
  it('tracks live registrations including rollback when reusing compiled definitions', async () => {
    const registry = new ToolRegistry()
    const pager = registry.install('a_b', PAGER, null, { mcp: true })
    const view = registry.forCall(pager)
    const name = 'mcp__a_b__ack'
    const initial = compiledTools(registry)
    expect(compiledTools(view)).toBe(initial)
    expect(initial.resolve('mcp')).toBe(compiledTools(registry).resolve('mcp'))
    expect(initial.resolve('mcp').get(name)).toBe(initial.resolve('code').get(name))
    try {
      await expect(
        registry.extend({ 'a-b': { spec: PAGER } }, () => {
          expect(compiledTools(view).resolve().get(name)?.words[0]).toBe('a-b')
          throw new Error('rejected')
        }),
      ).rejects.toThrow('rejected')
      expect(compiledTools(view).resolve().get(name)?.owner).toBe(pager.activity)
      const second = registry.install('a-b', PAGER, null, { mcp: true })
      const both = compiledTools(registry).resolve('mcp')
      expect(both.get(name)?.owner).toBe(second.activity)
      expect(both.get(name + '__2')?.owner).toBe(pager.activity)
      await registry.uninstall('a-b')
      expect(compiledTools(view).resolve('mcp').get(name)?.owner).toBe(pager.activity)
      expect(
        compiledTools(registry)
          .resolve('mcp')
          .has(name + '__2'),
      ).toBe(false)
    } finally {
      await registry.close()
    }
    expect(compiledTools(view).operations).toEqual([])
  })

  it('checks only the selected registration for named calls', async () => {
    const ws = new Workspace({})
    try {
      ws.registerCli('pager', PAGER, null, { mcp: true })
      ws.registerCli('other', PAGER, null, { mcp: true })
      const name = 'mcp__pager__list'
      const selected = ws.tools.mcp.get(name)
      const lookup = vi.spyOn(ws.registry.tools, 'registration')
      try {
        expect((await selected?.execute({}))?.content[0]?.text).toContain('INC-1')
        expect((await ws.tools.call(name, {})).content[0]?.text).toContain('INC-1')
        expect(new Set(lookup.mock.calls.map(([key]) => key))).toEqual(new Set(['pager']))
      } finally {
        lookup.mockRestore()
      }
    } finally {
      await ws.close()
    }
  })

  it('reports a retained MCP handle as unavailable after its session closes', async () => {
    const ws = new Workspace({})
    try {
      ws.registerCli('pager', PAGER, null, { mcp: true })
      const session = await ws.session('reader')
      const name = 'mcp__pager__list'
      const handle = session.tools.mcp.get(name)
      await ws.closeSession('reader')
      const result = await handle?.execute({})
      expect(result?.isError).toBe(true)
      expect(result?.content[0]?.text).toBe(name + ': tool unavailable')
      expect(session.toolFunctions('mcp').size).toBe(0)
      expect((await ws.tools.call(name, {})).content[0]?.text).toContain('INC-1')
    } finally {
      await ws.close()
    }
  })

  it('reserves the full server namespace only for MCP', () => {
    const names = ['doctor', 'vfs_read', 'vfs_custom', 'explain', 'vfs']
    const cli = buildCli({
      title: 'Vendor',
      tools: names.map((name) => ({
        name,
        description: name,
        inputSchema: { type: 'object' },
        annotations: {},
      })),
    })
    const installs = new Map([['vendor', { ...installOf('vendor', cli), mcp: true }]])
    const compiled = new CompiledTools(installs)
    expect([...compiled.resolve('mcp').keys()]).toEqual([
      'mcp__vendor__doctor',
      'mcp__vendor__vfs_read',
      'mcp__vendor__vfs_custom',
      'explain',
      'vfs',
    ])
    expect([...compiled.resolve('code').keys()]).toEqual(names)
  })

  it('binds the source independently of the command name', () => {
    for (const cli of [PAGER, ITEMS, openapiCliOf(buildSource(OPENAPI_SPEC))]) {
      const first = { ...installOf('one', cli), sourceName: 'catalog' }
      const second = { ...installOf('two', cli), sourceName: 'catalog' }
      const original = functionsOf(first)
      const renamed = functionsOf(second)
      expect(original.length).toBeGreaterThan(0)
      expect(original.map((fn) => fn.name)).toEqual(renamed.map((fn) => fn.name))
      for (const [install, operations] of [
        [first, original],
        [second, renamed],
      ] as const) {
        for (const fn of operations) {
          expect(fn.sourceName).toBe('catalog')
          expect(fn.words[0]).toBe(install.name)
          expect(fn.owner).toBe(install.activity)
        }
      }
    }
  })

  it('keeps the static effect and identity alongside the registered result schema', async () => {
    const outputSchema = { type: 'object', properties: { id: { type: 'integer' } } }
    const pager = installOf(
      'pager',
      new CLI({
        spec: PAGER.spec,
        handlers: {
          ack: new CLIHandler({ fn: acknowledge, write: true, outputSchema }),
          list: new CLIHandler({ fn: listed, outputSchema }),
          raw: new CLIHandler({ fn: listed, writeWhen: ['-v'], outputSchema }),
        },
      }),
    )
    const tools = Object.entries({
      inspect_items: { readOnlyHint: true },
      unset: {},
      ambiguous: { readOnlyHint: true, destructiveHint: true },
    }).map(([name, annotations]) => ({
      name,
      annotations,
      description: 'List items.',
      inputSchema: { type: 'object' },
      definition: { outputSchema, annotations },
    }))
    const remote = installOf('server', buildCli({ title: 'Items', tools }))
    const table = new CompiledTools(
      new Map([
        ['pager', pager],
        ['server', remote],
      ]),
    ).resolve()
    for (const fn of table.values()) expect(fn.outputSchema).toEqual(outputSchema)
    expect([...table.values()].filter((fn) => fn.readOnly).map((fn) => fn.name)).toEqual([
      'mcp__pager__list',
      'inspect_items',
    ])
    expect(table.get('mcp__pager__list')?.kind).toBe('cli')
    expect(table.get('mcp__pager__list')?.owner).toBe(pager.activity)
    expect(table.get('inspect_items')?.kind).toBe('mcp')
    expect(table.get('inspect_items')?.owner).toBe(remote.activity)
    const entries = new Map(records(listing(table)).map((row) => [row.name, row]))
    expect(entries.get('mcp__pager__list')).toMatchObject({
      outputSchema,
      annotations: { readOnlyHint: true },
    })
    for (const name of ['mcp__pager__ack', 'mcp__pager__raw']) {
      expect(entries.get(name)).toMatchObject({
        outputSchema,
        annotations: { readOnlyHint: false },
      })
    }
    expect(entries.get('ambiguous')?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    })
    expect(tools.at(-1)?.annotations.readOnlyHint).toBe(true)
    const ws = new Workspace({})
    try {
      ws.registerCli('pager', pager.cli)
      for (const verb of ['list', 'raw', 'ack']) {
        const [match] = await ws.tools.search(`pager ${verb}`, { cli: true, limit: 1 })
        expect(match?.outputSchema).toEqual(outputSchema)
        expect(match?.readOnlyHint).toBe(verb === 'list')
      }
      const agent = await ws.session('agent', {
        profile: SessionProfile({ commands: { pager: 'deny' } }),
      })
      expect(await agent.tools.search('pager')).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('names a CLI function after its install and verbs and keeps the MCP tool name', () => {
    expect(functionsOf(installOf('pager-eng', PAGER)).map((one) => one.name)).toEqual([
      'mcp__pager_eng__ack',
      'mcp__pager_eng__list',
      'mcp__pager_eng__raw',
    ])
    expect(functionsOf(installOf('items', ITEMS)).map((one) => one.name)).toEqual([
      'add_item',
      'any_of',
    ])
  })

  it("reads a spec's options and operands as one object's properties", () => {
    const [ack] = functionsOf(installOf('pager', PAGER))
    expect(ack?.description).toBe('Acknowledge an incident.')
    expect(ack?.inputSchema).toEqual({
      type: 'object',
      properties: {
        incident_id: { type: 'string', description: 'The incident.' },
        by: { type: 'string', description: 'Who acknowledges.' },
        quiet: { type: 'boolean' },
        label: { type: 'array', items: { type: 'string' } },
        retries: { type: 'integer' },
        page: { type: 'boolean' },
      },
      required: ['incident_id', 'by'],
    })
  })

  it('spells an object as the line its subcommand takes', () => {
    const [ack, , raw] = functionsOf(installOf('pager', PAGER))
    expect(
      ack?.line({
        incident_id: '-INC 1',
        by: "sam's",
        quiet: true,
        label: ['a', 'b'],
        retries: 3,
        page: false,
      }),
    ).toBe(
      "pager ack --quiet '--by=sam'\\''s' --label=a --label=b --retries=3 --no-page -- '-INC 1'",
    )
    expect(ack?.line({ incident_id: 'INC-1', by: 'sam', quiet: false })).toBe(
      'pager ack --by=sam -- INC-1',
    )
    expect(() => ack?.line({ nope: 1 })).toThrow('unknown argument: nope')
    expect(() => ack?.line({ by: 7, incident_id: 'x' })).not.toThrow()
    expect(() => ack?.line({ by: {}, incident_id: 'x' })).toThrow('--by: expected a string')
    expect(raw?.inputSchema.properties).toHaveProperty('args')
    expect(raw?.line({ args: ['-vv', 'a b'] })).toBe("pager raw -vv 'a b'")
    expect(raw?.line({})).toBe('pager raw')
    for (const invalid of [{ args: null }, { args: 'x' }, { args: ['a', 2] }, { argv: [] }])
      expect(() => raw?.line(invalid)).toThrow('takes args, a list of strings')
  })

  it('reads an option that spells its boolean out as one boolean property', () => {
    const drafts = new CLI({
      spec: new CommandSpec({
        name: 'pr',
        arguments: [
          new Argument(['-d', '--draft'], {
            nargs: '?',
            attachedOnly: true,
            shortValue: false,
            choices: ['true', 'false'],
          }),
          new Argument('--state'),
        ],
      }),
      handlers: { '': new CLIHandler({ fn: listed }) },
    })
    const [listing] = functionsOf(installOf('pr', drafts))
    expect(listing?.inputSchema).toEqual({
      type: 'object',
      properties: { draft: { type: 'boolean' }, state: { type: 'string' } },
    })
    expect(listing?.line({ draft: false, state: 'open' })).toBe('pr --draft=false --state=open')
    expect(listing?.line({ draft: true })).toBe('pr --draft=true')
    expect(() => listing?.line({ draft: 'no' })).toThrow('--draft: expected true or false')
  })

  it('runs a tool in the directory it is given, where its CLI has an option for one', async () => {
    const ws = new Workspace(
      { '/repo': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      ws.registerCli('git', cliSpecFor('git'), null, { mcp: true })
      ws.registerCli('hf', cliSpecFor('hf'), { token: 'x' }, { mcp: true })
      const made = await ws.shell(
        'mkdir /repo/app; cd /repo/app; git init -q; echo a > a; git add a',
      )
      expect(made.stderrText).toBe('')
      const call = async (name: string, given: Record<string, unknown>) => {
        const { content, isError } = await ws.tools.call(name, given)
        return [content[0]?.text, isError === true]
      }
      const directory = '/repo/app'
      await ws.shell('cd /')
      expect(await call('mcp__git__status', {})).toEqual([
        'fatal: not a git repository (or any of the parent directories): .git',
        true,
      ])
      expect(await call('mcp__git__status', { args: ['--short'], directory })).toEqual([
        'A  a',
        false,
      ])
      expect((await call('mcp__git__commit', { message: 'one', directory }))[0]).toContain('] one')
      expect((await call('mcp__git__status', { directory: [directory] }))[1]).toBe(true)
      const log = `await mcp__git__log(args=["--format=%s"], directory="${directory}")`
      const program = `print((${log})["content"][0]["text"])`
      const { content } = await ws.tools.codeExecute('monty', program)
      expect(content[0]?.text).toBe('one\n')
      const others = [...ws.tools.mcp].filter(([name]) => !name.startsWith('mcp__git__'))
      expect(others.length).toBeGreaterThan(0)
      for (const [, tool] of others)
        expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain('directory')
    } finally {
      await ws.close()
    }
  })

  it('keeps the words of an option that takes an optional value', () => {
    const pretty = new CLI({
      spec: new CommandSpec({
        name: 'log',
        arguments: [new Argument('--pretty', { nargs: '?', attachedOnly: true })],
      }),
      handlers: { '': new CLIHandler({ fn: listed }) },
    })
    const [log] = functionsOf(installOf('log', pretty))
    expect(log?.line({ args: ['--pretty=oneline'] })).toBe('log --pretty=oneline')
  })

  it("makes a parent command's options properties, each after its own word", () => {
    const asJson = new Argument('--json', { action: 'store_true' })
    const tenants = new CLI({
      spec: new CommandSpec({
        name: 'pager',
        arguments: [new Argument('--tenant', { required: true, help: 'The tenant.' }), asJson],
        subcommands: [
          new CommandSpec({
            name: 'incident',
            arguments: [new Argument('--region')],
            subcommands: [
              new CommandSpec({
                name: 'list',
                description: 'List incidents.',
                arguments: [asJson, new Argument('--limit', { type: 'int' })],
              }),
            ],
          }),
        ],
      }),
      handlers: { 'incident list': new CLIHandler({ fn: listed }) },
    })
    const [listing] = functionsOf(installOf('pager', tenants))
    expect(listing?.inputSchema).toEqual({
      type: 'object',
      properties: {
        json: { type: 'boolean' },
        limit: { type: 'integer' },
        region: { type: 'string' },
        tenant: { type: 'string', description: 'The tenant.' },
      },
      required: ['tenant'],
    })
    expect(listing?.line({ tenant: 'acme', region: 'eu', json: true, limit: 2 })).toBe(
      'pager --tenant=acme incident --region=eu list --json --limit=2',
    )
    expect(() => listing?.line({ tenant: 'acme', nope: 1 })).toThrow('unknown argument: nope')
    const argv = ['--tenant=acme', 'incident', '--region=eu', 'list', '--json', '--limit=2']
    const walked = walk('pager', tenants.spec, argv)
    expect(walked.leaf).not.toBeNull()
    const parsed = parseLeaf(tenants, walked, '/', 'pager incident list')
    expect([
      ...parsed.optionErrorKinds,
      ...parsed.missingRequiredOptions,
      ...parsed.missingRequiredOperands,
    ]).toEqual([])
    expect(functionsOf(installOf('pager', PAGER)).map((one) => one.opening)).toEqual([
      null,
      null,
      null,
    ])
  })

  it.each(knownCliNames())('spells every property of %s as a line its parser takes', (head) => {
    const cli = cliSpecFor(head)
    for (const one of functionsOf(installOf(head, cli))) {
      const properties = one.inputSchema.properties as Record<string, Record<string, JsonValue>>
      if (Object.keys(properties).join() === WORDS_KEY) continue
      const given = Object.fromEntries(
        Object.entries(properties).map(([key, schema]) => [key, sample(schema)]),
      )
      const walked = walk(head, cli.spec, [...one.words.slice(1), ...one.lower(given)])
      expect(walked.leaf, one.name).not.toBeNull()
      const parsed = parseLeaf(cli, walked, '/', one.words.join(' '))
      expect(
        [
          ...parsed.optionErrorKinds,
          ...parsed.missingRequiredOptions,
          ...parsed.missingRequiredOperands,
        ],
        `${one.name}: ${one.line(given)}`,
      ).toEqual([])
    }
  })

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    'uses one registration for search and calls with shell=%s batch=%s',
    async (shell, batch) => {
      const [mcp, api] = await Promise.all([servedMcp(), servedOpenapi()])
      const ws = new Workspace(
        { '/': new RAMVFS() },
        { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
      )
      try {
        const fruit = bearerConfig(mcp)
        const catalog = { spec: api.specUrl, base_url: api.url }
        if (batch) {
          await ws.addTools({
            fruit: {
              source: { mcp: fruit.url },
              config: { auth: fruit.auth },
              interfaces: { cli: 'market' },
            },
            catalog: {
              source: { openapi: catalog.spec },
              config: { base_url: catalog.base_url },
              interfaces: { cli: shell, mcp: true },
            },
          })
        } else {
          await ws.registerMcp('fruit', fruit, { cli: 'market' })
          ws.registerCli('catalog', await openapiCli(catalog), catalog, { mcp: true, shell })
        }
        expect(ws.clis().has('catalog')).toBe(shell)
        expect((await ws.shell('market list-items')).stdoutText).toBe('apple\nbanana\n')
        const direct = ws.tools.mcp
        const list = direct.get('list_items')
        expect(list?.name).toBe('list_items')
        expect(list?.definition?.annotations).toEqual({ readOnlyHint: true })
        expect((await list?.execute({}))?.mcp?.content).toEqual([
          { type: 'text', text: 'apple\nbanana' },
        ])
        const items = direct.get('mcp__catalog__list_items')
        expect(items?.inputSchema.properties).toHaveProperty('limit')
        const reply = await items?.execute({ limit: 3 })
        expect(JSON.parse(reply?.content[0]?.text ?? '{}')).toMatchObject({ query: 'limit=3' })
        const out = await ws.tools.codeExecute(
          'monty',
          `
import json

matches = await tool_search(query="list items")
names = [hit["name"] for hit in matches["tools"]]
print("mcp__catalog__list_items" in names, "mcp__fruit__list_items" in names)
rows = await mcp__fruit__list_items()
count = sum(len(block["text"].splitlines()) for block in rows["content"])
reply = await mcp__catalog__list_items(limit=count)
print(json.loads(reply["content"][0]["text"])["query"])
`,
        )
        expect(out.content[0]?.text).toBe('True True\nlimit=2\n')
        await ws.removeTool('fruit')
        expect(ws.tools.mcp.has('list_items')).toBe(false)
        expect(ws.clis().has('market')).toBe(false)
      } finally {
        await ws.close()
        await Promise.all([mcp.close(), api.close()])
      }
    },
    30_000,
  )

  it('keeps native tool metadata and results without a CLI', async () => {
    const mcp = await servedMcp([...TOOLS, { name: 'items-echo', inputSchema: { type: 'object' } }])
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      expect(ws.clis().has('fruit')).toBe(false)
      expect((await ws.shell('fruit list-items')).exitCode).toBe(127)
      expect(mcp.started).toEqual([])
      const direct = ws.tools.mcp
      expect(direct.has('list_items')).toBe(true)
      expect(direct.has('items-echo')).toBe(true)
      expect(direct.has('mcp__fruit__list_items')).toBe(false)
      const failed = await direct.get('fail_always')?.execute({ quiet: true })
      expect(failed?.isError).toBe(true)
      expect(failed?.mcp).toMatchObject({ isError: true, content: [] })
      const out = await ws.tools.codeExecute(
        'monty',
        `
hit = (await tool_search(query="list_items", limit=1))["tools"][0]
print(hit["name"], hit["annotations"]["readOnlyHint"])
print((await mcp__fruit__list_items())["content"][0]["text"])
print((await tool_search(query="items-echo", limit=1))["tools"][0]["name"])
print((await mcp__fruit__items_echo(item="pear"))["content"][0]["text"])
failed = await mcp__fruit__fail_always(quiet=True)
print(failed["isError"], failed["content"])
`,
      )
      expect(out.content[0]?.text).toBe(
        'mcp__fruit__list_items True\napple\nbanana\nmcp__fruit__items_echo\n{"item": "pear"}\nTrue []\n',
      )
      expect(mcp.started).toEqual(['fail_always', 'list_items', 'items-echo', 'fail_always'])
      expect(() => ws.registerCli('fruit', PAGER)).toThrow('already installed')
      await ws.removeTool('fruit')
      expect(ws.tools.mcp.has('list_items')).toBe(false)
      expect((await direct.get('list_items')?.execute({}))?.isError).toBe(true)
    } finally {
      await ws.close()
      await mcp.close()
    }
  }, 30_000)

  for (const runtime of ['monty', 'quickjs'] as const) {
    const js = runtime === 'quickjs'
    it.skipIf(js && !process.env.MIRAGE_QUICKJS_HOME)(
      `calls a named MCP source from ${runtime} without direct MCP`,
      async () => {
        const mcp = await servedMcp()
        const ws = new Workspace(
          { '/': new RAMVFS() },
          { mode: MountMode.EXEC, machines: [js ? new QuickJsRuntime() : new MontyRuntime()] },
        )
        try {
          await ws.addTools({
            fruit: {
              source: { mcp: mcp.url },
              config: { auth: bearerConfig(mcp).auth },
              interfaces: { cli: true, mcp: false },
            },
          })
          expect(ws.tools.mcp.size).toBe(0)
          expect((await ws.shell('fruit list-items')).stdoutText).toBe('apple\nbanana\n')
          const code = js
            ? `
const [hit] = (await tools.tool_search({query: 'list_items', limit: 1})).tools
text(hit.name)
text((await tools[hit.name]()).content[0].text)
`
            : `
hit = (await tool_search(query="list_items", limit=1))["tools"][0]
print(hit["name"])
print((await tools[hit["name"]]())["content"][0]["text"])
`
          const result = await ws.tools.codeExecute(runtime, code)
          expect(result.content[0]?.text).toBe('mcp__fruit__list_items\napple\nbanana\n')
          expect(mcp.started).toEqual(['list_items', 'list_items'])
        } finally {
          await ws.close()
          await mcp.close()
        }
      },
      30_000,
    )
  }

  it.skipIf(!process.env.MIRAGE_QUICKJS_HOME)(
    'discovers qualified names in QuickJS while another call waits',
    async () => {
      const mcp = await servedMcp([
        ...TOOLS,
        { name: 'items-echo', inputSchema: { type: 'object' } },
      ])
      const ws = new Workspace(
        { '/': new RAMVFS() },
        { mode: MountMode.EXEC, machines: [new QuickJsRuntime()] },
      )
      try {
        await ws.addTools({
          fruit: new MCPTool(mcp.url, {
            auth: { type: 'bearer', token: TOKEN },
            interfaces: { cli: 'market' },
          }),
        })
        const result = await ws.tools.codeExecute(
          'quickjs',
          `
const [hit] = (await tools.tool_search({query: 'items-echo', limit: 1})).tools
text(hit.name)
text(ALL_TOOLS.find(t => t.name === hit.name).description === hit.description)
const blocked = tools.mcp__fruit__wait_forever()
const batch = Promise.all([
  tools.mcp__fruit__list_items(),
  tools[hit.name]({item: 'pear'}),
])
const [items, echo] = await Promise.race([blocked, batch])
store('items', items.content[0].text)
text(JSON.parse(echo.content[0].text).item)
exit()
`,
          AbortSignal.timeout(15_000),
        )
        expect(result.content[0]?.text).toBe('mcp__fruit__items_echo\ntrue\npear\n')
        expect([...mcp.started].sort()).toEqual(['items-echo', 'list_items', 'wait_forever'])
        const loaded = await ws.tools.codeExecute('quickjs', "text(load('items'))")
        expect(loaded.content[0]?.text).toBe('apple\nbanana\n')
      } finally {
        await ws.close()
        await mcp.close()
      }
    },
    30_000,
  )

  const paged = {
    type: 'object',
    properties: { limit: { type: 'integer', default: 50 } },
    required: ['limit'],
  }
  const composed: [string, (typeof TOOLS)[number]['inputSchema']][] = [
    ['behind a ref', { type: 'object', $defs: { Page: paged }, $ref: '#/$defs/Page' }],
    ['under allOf', { type: 'object', allOf: [paged] }],
  ]

  it.each(composed)('leaves out a required argument with a default: %s', async (_, inputSchema) => {
    // A tool exposed with no shell command takes a call as its command would:
    // a required property with a default, read through the schema's $ref or
    // allOf, may be left out for the server to fill.
    const mcp = await servedMcp([...TOOLS, { name: 'page', inputSchema }])
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      const result = await ws.tools.codeExecute(
        'monty',
        'r = await mcp__fruit__page()\nprint(r["isError"], r["content"][0]["text"])',
      )
      expect(result.content[0]?.text).toBe('False {}\n')
    } finally {
      await ws.close()
      await mcp.close()
    }
  })

  it("keeps the schema's other rules when relaxing a default", async () => {
    // Only `required` changes: a branch's minProperties still holds, a $ref
    // into the branch still resolves, and a target the root and a nested
    // property share keeps its rule for the nested one.
    const bounded: (typeof TOOLS)[number]['inputSchema'] = {
      type: 'object',
      allOf: [{ ...paged, minProperties: 2 }],
    }
    const linked: (typeof TOOLS)[number]['inputSchema'] = {
      type: 'object',
      allOf: [paged],
      properties: { other: { $ref: '#/allOf/0/properties/limit' } },
    }
    const shared: (typeof TOOLS)[number]['inputSchema'] = {
      type: 'object',
      properties: {
        limit: { type: 'integer', default: 50 },
        child: { $ref: '#/$defs/NeedsLimit' },
      },
      allOf: [{ $ref: '#/$defs/NeedsLimit' }],
      $defs: { NeedsLimit: { type: 'object', required: ['limit'] } },
    }
    const mcp = await servedMcp([
      ...TOOLS,
      { name: 'bounded', inputSchema: bounded },
      { name: 'linked', inputSchema: linked },
      { name: 'shared', inputSchema: shared },
    ])
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      const result = await ws.tools.codeExecute(
        'monty',
        [
          'bounded(limit=5)',
          'bounded(limit=5, extra=1)',
          'linked(limit=5, other=6)',
          'linked()',
          'shared(limit=5, child={})',
          'shared(child={"limit": 1})',
        ]
          .map((call) => `print((await mcp__fruit__${call})["isError"])`)
          .join('\n'),
      )
      expect(result.content[0]?.text).toBe('True\nFalse\nFalse\nFalse\nTrue\nFalse\n')
    } finally {
      await ws.close()
      await mcp.close()
    }
  })

  it('unwraps native structured results, JSON text and errors in Claude Code mode', async () => {
    const mcp = await servedMcp([
      ...TOOLS,
      { name: 'echo_structured', inputSchema: { type: 'object' } },
    ])
    const ws = new Workspace(
      {},
      {
        mode: MountMode.EXEC,
        machines: [new MontyRuntime()],
        codeMode: 'claude_code',
      },
    )
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      const description = ws.tools.codeTool()?.description
      expect(description).toContain('- list_items(')
      expect(description).not.toContain('mcp__fruit__list_items')
      const [hit] = await ws.tools.search('list_items', { limit: 1 })
      expect(hit?.code_mode).toEqual({ monty: 'list_items' })
      expect(await ws.tools.mcp.get('echo_structured')?.execute({ count: 2 })).toMatchObject({
        content: [{ text: '{"count":2}' }],
        mcp: { structuredContent: { count: 2 } },
      })
      const result = await ws.tools.codeExecute(
        'monty',
        `
print((await echo_structured(count=2))["count"])
print((await echo_args(item="pear"))["item"])
try:
    await fail_always()
except RuntimeError as error:
    print("failed:", error)
`,
      )
      expect(result.content[0]?.text).toBe('2\npear\nfailed: boom\n')
      const bare = await ws.tools.codeExecute(
        'monty',
        "try:\n    ALL_TOOLS\nexcept NameError:\n    print('none')",
      )
      expect(bare.content[0]?.text).toBe('none\n')
    } finally {
      await ws.close()
      await mcp.close()
    }
  })

  it('gives codex Monty codex names and ALL_TOOLS', async () => {
    const mcp = await servedMcp()
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      const agent = await ws.session('agent', {
        profile: SessionProfile({ commands: { fruit: { add_item: 'deny' } } }),
      })
      const description = agent.tools.codeTool()?.description
      expect(description).toContain('- fruit — ')
      expect(description).not.toContain('mcp__fruit__list_items')
      const result = await agent.tools.codeExecute(
        'monty',
        `
names = [tool["name"] for tool in ALL_TOOLS]
print(names == sorted(names), "mcp__fruit__list_items" in names)
print("mcp__fruit__add_item" in names, "mcp__fruit__echo_args" in names)
hit = (await tool_search(query="list_items", limit=1))["tools"][0]
listed = [tool for tool in ALL_TOOLS if tool["name"] == hit["name"]]
print(hit["name"], listed == [hit], "inputSchema" in hit)
print((await mcp__fruit__list_items())["content"][0]["text"])
try:
    await list_items()
except NameError:
    print("no bare name")
`,
      )
      expect(result.content[0]?.text).toBe(
        'True True\nFalse True\nmcp__fruit__list_items True True\napple\nbanana\nno bare name\n',
      )
    } finally {
      await ws.close()
      await mcp.close()
    }
  })

  it('treats conflicting MCP hints as writes on every interface', async () => {
    const tool = {
      name: 'replace_items',
      inputSchema: { type: 'object' as const },
      outputSchema: { type: 'object' as const, properties: { id: { type: 'integer' } } },
      annotations: { readOnlyHint: true, destructiveHint: true },
    }
    const mcp = await servedMcp([tool])
    const ws = new Workspace(
      {},
      {
        policies: [
          {
            preCommand(ctx) {
              return ctx.write ? { kind: 'deny', reason: 'writes disabled' } : null
            },
          },
        ],
      },
    )
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp), { cli: 'market' })
      const [match] = await ws.tools.search(tool.name)
      if (!match?.cli || !match.mcp) throw new Error('missing operation')
      expect(match.outputSchema).toEqual(tool.outputSchema)
      expect(match.readOnlyHint).toBe(false)
      expect((await ws.tools.call(match.mcp, {})).isError).toBe(true)
      expect((await ws.shell(match.cli)).exitCode).toBe(126)
      expect(mcp.started).toEqual([])
    } finally {
      await ws.close()
      await mcp.close()
    }
  })

  it('applies native policy gates to both requests and replies', async () => {
    const mcp = await servedMcp()
    const ws = new Workspace(
      {},
      {
        policies: [
          {
            preExecute(ctx) {
              const tool = ctx.commands[0]?.program?.at(-1)
              if (tool === 'add_item') return { kind: 'ask', reason: 'approve write' }
              if (tool === 'echo_args') return { kind: 'deny', reason: 'no echo' }
              return null
            },
            postCommand(ctx) {
              return ctx.stderr === 'boom' ? { kind: 'deny', reason: 'private error' } : null
            },
            postExecute(ctx) {
              return DEC.decode(ctx.output).includes('apple')
                ? { kind: 'deny', reason: 'private data' }
                : null
            },
          },
        ],
      },
    )
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      const tools = ws.tools.mcp
      for (const name of ['add_item', 'echo_args', 'fail_always', 'list_items']) {
        const args = name === 'add_item' ? { name: 'pear' } : {}
        expect(await tools.get(name)?.execute(args)).toMatchObject({
          isError: true,
          content: [{ text: `${name}: Permission denied` }],
        })
      }
      expect(mcp.started).toEqual(['fail_always', 'list_items'])
    } finally {
      await ws.close()
      await mcp.close()
    }
  })

  it("shows a line policy a tool's error as stderr", async () => {
    const mcp = await servedMcp()
    const ws = new Workspace(
      {},
      {
        policies: [
          {
            postExecute: (ctx) =>
              DEC.decode(ctx.stderr) === 'boom' ? { kind: 'deny', reason: 'private error' } : null,
          },
        ],
      },
    )
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      const tools = ws.tools.mcp
      expect(await tools.get('fail_always')?.execute({})).toMatchObject({
        content: [{ text: 'fail_always: Permission denied' }],
      })
      expect((await tools.get('list_items')?.execute({}))?.isError).not.toBe(true)
    } finally {
      await ws.close()
      await mcp.close()
    }
  })

  it('keeps a native tool usable after a transport failure', async () => {
    const mcp = await servedMcp()
    const ws = new Workspace({})
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      const tool = ws.tools.mcp.get('list_items')
      mcp.down = true
      expect(await tool?.execute({})).toMatchObject({
        isError: true,
        content: [{ text: 'list_items: MCP call failed' }],
      })
      mcp.down = false
      expect((await tool?.execute({}))?.content[0]?.text).toBe('apple\nbanana')
    } finally {
      await ws.close()
      await mcp.close()
    }
  })

  it.each(['queued', 'replaced', 'admitting'])(
    'prevents a removed tool from falling through to a mounted CLI when %s',
    async (phase) => {
      let release = (): void => undefined
      const gate = new Promise<void>((done) => {
        release = done
      })
      let started = (): void => undefined
      const entered = new Promise<void>((done) => {
        started = done
      })
      const ws = new Workspace(
        { '/': new RAMVFS() },
        {
          policies: [
            {
              async preExecute() {
                started()
                await gate
                return null
              },
            },
          ],
        },
      )
      ws.mount('/').registerCommands([PAGER])
      ws.registerCli('pager', PAGER, null, { mcp: true })
      const hold = phase === 'admitting' ? undefined : ws.shell('echo first')
      try {
        if (hold !== undefined) await entered
        const pending = ws.tools.mcp.get('mcp__pager__list')?.execute({})
        if (hold === undefined) await entered
        else
          await vi.waitFor(async () => {
            expect(await ws.lines({ state: 'waiting' })).toHaveLength(1)
          })
        await ws.unregisterCli('pager')
        if (phase === 'replaced') ws.registerCli('pager', PAGER)
        release()
        const result = await pending
        expect(result?.isError).toBe(true)
        expect(result?.content[0]?.text).toContain('tool unavailable')
        expect(await ws.lines({ state: 'waiting' })).toHaveLength(0)
        expect((await ws.shell('pager list')).exitCode).toBe(0)
      } finally {
        release()
        await hold
        await ws.close()
      }
    },
  )

  it('prevents code callbacks from rebinding reused specs', async () => {
    const mcp = await servedMcp()
    const ws = new Workspace({})
    try {
      const config = bearerConfig(mcp)
      const fruit = await mcpCli(config)
      ws.registerCli('market', fruit, config)
      const pager = ws.registerCli('pager', PAGER)
      const view = ws.registry.tools.forCall(pager)
      const session = await ws.session('agent')
      const { functions, catalog } = boundFunctions(
        ws.registry,
        session.state,
        async (line, cliCall) =>
          new IOResult(await session.shell(line, cliCall ? { cliCall } : {})),
        true,
      )
      expect(catalog?.()).not.toEqual([])
      const find = functions.tool_search
      expect(await find?.({ query: 'items' })).not.toEqual({ tools: [] })
      await ws.unregisterCli('market')
      expect(await find?.({ query: 'items' })).toEqual({ tools: [] })
      await ws.unregisterCli('pager')
      ws.registerCli('market', fruit, config, { codeMode: false })
      ws.registerCli('pager', PAGER, null, { codeMode: false })
      expect(catalog?.()).toEqual([])
      expect(await find?.({ query: 'pager' })).toEqual({ tools: [] })
      expect(view.get('pager')).toBeNull()
      expect(view.get('market')).not.toBeNull()
      for (const name of ['mcp__market__list_items', 'mcp__pager__list'])
        expect(await functions[name]?.({})).toMatchObject({ isError: true })
      expect(mcp.started).toEqual([])
    } finally {
      await ws.close()
      await mcp.close()
    }
  })

  it('applies policy to hidden CLI calls from both Code Mode and direct MCP', async () => {
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      ws.registerCli('pager', PAGER, null, { shell: false, mcp: true })
      const session = await ws.session('restricted', {
        profile: SessionProfile({
          commands: { pager: { ack: { '--by': { values: { sam: 'deny' } } } } },
        }),
      })
      expect(ws.clis().has('pager')).toBe(false)
      for (const line of [
        'pager list',
        'command pager list',
        '/bin/pager list',
        'type pager',
        'which pager',
        'man pager',
      ]) {
        expect((await session.shell(line)).exitCode, line).not.toBe(0)
      }
      const direct = session.tools.mcp.get('mcp__pager__ack')
      if (!direct) throw new Error('missing mcp__pager__ack')
      const result = await direct.execute({ incident_id: 'INC-1', by: 'kim' })
      expect(result.content[0]?.text).toBe('acknowledged INC-1 by kim')
      expect((await direct.execute({ incident_id: 'INC-1', by: 'sam' })).isError).toBe(true)
      await session.shell('pager() { echo shadow; }')
      const program = await session.tools.codeExecute(
        'monty',
        'accepted = await mcp__pager__ack(incident_id="INC-2", by="kim")\n' +
          'print(accepted["content"][0]["text"])\n' +
          'print((await mcp__pager__ack(incident_id="INC-2", by="sam"))["isError"])',
      )
      expect(program.content[0]?.text).toContain('acknowledged INC-2 by kim\nTrue\n')
      expect((await session.shell('pager list')).stdoutText).toBe('shadow\n')
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('validates structured calls before lowering to CLI words', async () => {
    const api = await servedOpenapi()
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      const orders = functionsCli(
        'def quote(count: int) -> int:\n    "Price an order."\n    return count * 5\n',
      )
      ws.registerCli('orders', orders, null, { mcp: true })
      ws.registerCli('pager', PAGER, null, { mcp: true })
      const config = { spec: api.specUrl, base_url: api.url }
      ws.registerCli('catalog', await openapiCli(config), config, { mcp: true })
      const direct = ws.tools.mcp
      const quote = direct.get('mcp__orders__quote')
      expect((await quote?.execute({ count: 3 }))?.content[0]?.text).toBe('15')
      expect((await ws.shell('orders quote --count 3')).stdoutText).toBe('15\n')
      for (const args of [{ count: '3' }, { count: true }, { count: 1.5 }, {}])
        expect((await quote?.execute(args))?.isError).toBe(true)
      expect(
        (await direct.get('mcp__pager__ack')?.execute({ incident_id: 'i', by: 7 }))?.isError,
      ).toBe(true)
      expect(
        (await direct.get('mcp__catalog__create_item')?.execute({ name: 'pear', tags: [1] }))
          ?.isError,
      ).toBe(true)
      const program = await ws.tools.codeExecute(
        'monty',
        'print((await mcp__orders__quote(count="3"))["isError"])\n' +
          'print((await mcp__catalog__list_items(limit="3"))["isError"])\n' +
          'print((await mcp__pager__raw(args=None))["isError"])',
      )
      expect(program.content[0]?.text).toBe('True\nTrue\nTrue\n')
      expect(api.requests).toEqual([])
    } finally {
      await ws.close()
      await api.close()
    }
  }, 30_000)

  it('accepts repeated values in Python set parameters', async () => {
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      const parcels = functionsCli(
        'def count(tags: set[str], groups: list[set[int]]) -> int:\n' +
          '    "Count distinct values."\n' +
          '    return len(tags) + len(groups[0])\n',
      )
      ws.registerCli('parcels', parcels, null, { shell: false, mcp: true })
      const count = ws.tools.mcp.get('mcp__parcels__count')
      const result = await count?.execute({ tags: ['a', 'a'], groups: [[1, 1]] })
      expect(result?.content[0]?.text).toBe('2')
      expect(count?.inputSchema.properties).toMatchObject({
        tags: { type: 'array', items: { type: 'string' }, uniqueItems: true },
      })
      const invalid = await count?.execute({ tags: ['a'], groups: [['1']] })
      expect(invalid?.isError).toBe(true)
      const program = await ws.tools.codeExecute(
        'monty',
        'reply = await mcp__parcels__count(tags=["a", "a"], groups=[[1, 1]])\n' +
          'print(reply["content"][0]["text"])',
      )
      expect(program.content[0]?.text).toBe('2\n')
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('exposes a hidden CLI only through its selected interfaces', async () => {
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      const script = new CLI({
        spec: new CommandSpec({ name: 'hello' }),
        script: new ScriptSource("print('hi')", 'python'),
      })
      const orders = functionsCli(
        'def quote(count: int) -> int:\n    "Price an order."\n    return count * 5\n',
      )
      ws.registerCli('hello', script, null, { shell: false, mcp: true, codeMode: false })
      ws.registerCli('orders', orders, null, { shell: false })
      expect((await ws.shell('hello')).exitCode).toBe(127)
      expect((await ws.shell('orders quote --count 4')).exitCode).toBe(127)
      expect([...ws.tools.mcp.keys()]).toEqual(['mcp__hello__hello'])
      const greeting = await ws.tools.mcp.get('mcp__hello__hello')?.execute({})
      expect(greeting?.content[0]?.text).toBe('hi')
      const result = await ws.tools.codeExecute(
        'monty',
        'print((await tool_search(query="hello"))["tools"])\n' +
          'print((await mcp__orders__quote(count=4))["content"][0]["text"])',
      )
      expect(result.content[0]?.text).toBe('[]\n20\n')
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('keeps a hidden CLI out of a nested shell', async () => {
    const cli = new CLI({
      spec: new CommandSpec({ name: 'probe' }),
      handlers: {
        '': new CLIHandler({
          fn: async (_client, _paths, _texts, ctx) => {
            if (!ctx.shell) throw new Error('missing invocation shell')
            const inner = await ctx.shell('probe --help')
            return [ENC.encode(String(inner.exitCode)), new IOResult()]
          },
        }),
      },
    })
    const ws = new Workspace({})
    ws.registerCli('probe', cli, null, { codeMode: false, mcp: true, shell: false })
    try {
      const direct = ws.tools.mcp.get('mcp__probe__probe')
      if (!direct) throw new Error('missing mcp__probe__probe')
      expect((await direct.execute({})).content[0]?.text).toBe('127')
      expect((await ws.shell('probe --help')).exitCode).toBe(127)
      await ws.unregisterCli('probe')
      expect((await direct.execute({})).isError).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('keeps argument rules for a hidden OpenAPI CLI', async () => {
    const api = await servedOpenapi()
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      const config = { spec: api.specUrl, base_url: api.url }
      ws.registerCli('items', await openapiCli(config), config, { shell: false, mcp: true })
      const session = await ws.session('restricted', {
        profile: SessionProfile({
          commands: { items: { 'create-item': { '--name': { values: { admin: 'deny' } } } } },
        }),
      })
      const create = session.tools.mcp.get('mcp__items__create_item')
      if (!create) throw new Error('missing create_item')
      const blocked = await create.execute({ name: 'admin' })
      expect(blocked.isError).toBe(true)
      expect(blocked.content[0]?.text).toContain('Permission denied')
      const result = await session.tools.codeExecute(
        'monty',
        'print((await mcp__items__create_item(name="admin"))["isError"])',
      )
      expect(result.content[0]?.text).toBe('True\n')
      expect(api.requests).toEqual([])
      expect((await create.execute({ name: 'pear' })).isError).toBeFalsy()
      expect(api.requests.map((r) => JSON.parse(r.body) as unknown)).toEqual([{ name: 'pear' }])
      expect((await session.shell('items create-item --name=pear')).exitCode).toBe(127)
    } finally {
      await ws.close()
      await api.close()
    }
  }, 30_000)

  it('keeps argument rules for a hidden MCP CLI', async () => {
    const mcp = await servedMcp()
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      const config = bearerConfig(mcp)
      ws.registerCli('market', await mcpCli(config), config, { shell: false, mcp: true })
      const session = await ws.session('restricted', {
        profile: SessionProfile({
          commands: {
            market: {
              'add-item': { '--name': { values: { pear: 'deny' } } },
              'list-items': 'deny',
            },
          },
        }),
      })
      expect(session.tools.mcp.has('list_items')).toBe(false)
      const direct = session.tools.mcp.get('add_item')
      if (!direct) throw new Error('missing add_item')
      expect((await direct.execute({ name: 'plum' })).content[0]?.text).toBe('added plum')
      const blocked = await direct.execute({ name: 'pear' })
      expect(blocked.isError).toBe(true)
      expect(blocked.content[0]?.text).toContain('Permission denied')
      const result = await session.tools.codeExecute(
        'monty',
        'fig = await mcp__market__add_item(name="fig")\n' +
          'print(fig["content"][0]["text"])\n' +
          'print((await mcp__market__add_item(name="pear"))["isError"])',
      )
      expect(result.content[0]?.text).toBe('added fig\nTrue\n')
      expect((await session.shell('market add-item --name=fig')).exitCode).toBe(127)
      expect(mcp.started).toEqual(['add_item', 'add_item'])
    } finally {
      await ws.close()
      await mcp.close()
    }
  }, 30_000)

  it('applies the CLI argument rules before native and Code Mode calls', async () => {
    const mcp = await servedMcp([
      {
        name: 'echo_args',
        inputSchema: {
          type: 'object',
          properties: { itemId: { type: 'string' }, confirm: { type: 'boolean' } },
        },
      },
    ])
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp), { cli: 'market' })
      const session = await ws.session('restricted', {
        profile: SessionProfile({
          commands: {
            market: {
              'echo-args': {
                '--item-id': { values: { protected: 'deny' } },
                '--no-confirm': 'deny',
              },
            },
          },
        }),
      })
      const denied = await session.shell('market echo-args --item-id=protected')
      expect(denied.exitCode).not.toBe(0)
      const direct = session.tools.mcp.get('echo_args')
      if (!direct) throw new Error('missing echo_args')
      const blocked = await direct.execute({ itemId: 'protected', extra: 1 })
      expect(blocked.isError).toBe(true)
      expect(blocked.content[0]?.text).toContain('Permission denied')
      const malformed = await direct.execute({ itemId: { x: 'protected' } })
      expect(malformed.isError).toBe(true)
      expect(malformed.content[0]?.text).toContain('invalid MCP arguments')
      const result = await session.tools.codeExecute(
        'monty',
        'print((await mcp__fruit__echo_args(itemId="protected"))["isError"])\n' +
          'print((await mcp__fruit__echo_args(confirm=False))["isError"])',
      )
      expect(result.content[0]?.text).toBe('True\nTrue\n')
      expect(mcp.started).toEqual([])
      const allowed = await direct.execute({ itemId: 'other', extra: 1 })
      expect(JSON.parse(allowed.content[0]?.text ?? '')).toEqual({ itemId: 'other', extra: 1 })
      expect(mcp.started).toEqual(['echo_args'])
    } finally {
      await ws.close()
      await mcp.close()
    }
  }, 30_000)

  it('keeps a denied native server out of search and rejects direct program calls', async () => {
    const mcp = await servedMcp()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      const session = await ws.session('restricted', {
        profile: SessionProfile({ commands: { fruit: 'deny' } }),
      })
      expect(session.tools.mcp.has('list_items')).toBe(false)
      const out = await session.tools.codeExecute(
        'monty',
        'print((await tool_search(query="list_items"))["tools"])',
      )
      expect(out.content[0]?.text).toBe('[]\n')
      const denied = await session.tools.codeExecute('monty', 'await mcp__fruit__list_items()')
      expect(denied.isError).toBe(true)
      expect(denied.content[0]?.text).toContain('NameError')
      expect(mcp.started).toEqual([])
    } finally {
      await ws.close()
      await mcp.close()
    }
  }, 30_000)

  it('ranks visible operations consistently across discovery interfaces', async () => {
    const server = await servedMcp(
      ['show_item', 'list_items', 'add_item'].map((name) => ({
        name,
        inputSchema: { type: 'object' },
      })),
    )
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      await ws.registerMcp('fruit', bearerConfig(server), { cli: 'market' })
      const agent = await ws.session('reader', {
        profile: SessionProfile({ commands: { market: { 'add-item': 'deny' } } }),
      })
      for (const [query, names] of [
        ['item', ['list_items', 'show_item']],
        ['fruit', ['list_items', 'show_item']],
        ['market list-items', ['list_items']],
        ['list_items', ['list_items']],
      ] as const) {
        const cli = await agent.tools.search(query, { cli: true })
        const mcp = await agent.tools.search(query, { mcp: true })
        const code = await agent.tools.search(query, { code_mode: true })
        expect(cli.map((row) => row.cli)).toEqual(
          names.map((name) => 'market ' + name.replace('_', '-')),
        )
        expect(mcp.map((row) => row.mcp)).toEqual(names)
        const expected = names.map((name) => 'mcp__fruit__' + name)
        expect(code.map((row) => row.code_mode?.monty)).toEqual(expected)
        const result = await agent.tools.codeExecute(
          'monty',
          'hits = await tool_search(query=' +
            JSON.stringify(query) +
            ')\n' +
            'print([hit["name"] for hit in hits["tools"]])',
        )
        expect(result.content[0]?.text).toBe("['" + expected.join("', '") + "']\n")
      }
      expect(server.started).toEqual([])
    } finally {
      await ws.close()
      await server.close()
    }
  }, 30_000)

  it('keeps duplicate names distinct across code and direct MCP', async () => {
    const [east, west] = await Promise.all([servedMcp(), servedMcp()])
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      await ws.registerMcp('east', bearerConfig(east), { codeMode: false })
      await ws.registerMcp('west', bearerConfig(west), { mcp: false })
      const direct = ws.tools.mcp
      expect(direct.has('list_items')).toBe(false)
      expect(direct.has('mcp__west__list_items')).toBe(false)
      expect(await direct.get('mcp__east__list_items')?.execute({})).toMatchObject({
        mcp: { content: [{ type: 'text', text: 'apple\nbanana' }] },
      })
      const out = await ws.tools.codeExecute(
        'monty',
        `
hits = (await tool_search(query="list_items"))["tools"]
print([hit["name"] for hit in hits])
print((await mcp__west__list_items())["content"][0]["text"])
`,
      )
      expect(out.content[0]?.text).toBe("['mcp__west__list_items']\napple\nbanana\n")
      expect(east.started).toEqual(['list_items'])
      expect(west.started).toEqual(['list_items'])
    } finally {
      await ws.close()
      await Promise.all([east.close(), west.close()])
    }
  }, 30_000)

  it('refuses a null for a defaulted plain flag', () => {
    // A plain flag cannot carry null, and left out it would send the default
    // in its place, so a null for a property with a default is refused rather
    // than read as the default.
    const doc = {
      openapi: '3.1.0',
      info: { title: 'p', version: '1' },
      paths: {
        '/prompts': {
          get: {
            operationId: 'listPrompts',
            description: 'List prompts.',
            parameters: [
              {
                name: 'limit',
                in: 'query',
                required: true,
                schema: { type: ['integer', 'null'], default: 50 },
              },
            ],
          },
        },
      },
    }
    const [listed] = functionsOf(installOf('prompts', openapiCliOf(buildSource(doc))))
    expect(listed?.line({})).toBe('prompts list-prompts')
    expect(listed?.line({ limit: 5 })).toBe('prompts list-prompts --limit=5')
    expect(() => listed?.line({ limit: null })).toThrow(
      new Error('--limit: cannot send null; leave it out for its default'),
    )
  })

  it('names an OpenAPI operation as a function of its own', () => {
    const functions = functionsOf(installOf('items', openapiCliOf(buildSource(OPENAPI_SPEC))))
    expect(functions.map((one) => [one.name, one.words])).toEqual([
      ['mcp__items__list_items', ['items', 'list-items']],
      ['mcp__items__create_item', ['items', 'create-item']],
      ['mcp__items__replace_item', ['items', 'replace-item']],
      ['mcp__items__upload', ['items', 'upload']],
      ['mcp__items__set_avatar', ['items', 'set-avatar']],
      ['mcp__items__put_blob', ['items', 'put-blob']],
      ['mcp__items__list_pages', ['items', 'list-pages']],
    ])
    expect(functions[1]?.line({ name: 'pear', tags: ['a'] })).toBe(
      'items create-item --name=pear --tags=a',
    )
  })

  it('keeps a one-item list a list where a value or a list is taken', () => {
    const either = buildCli({
      title: 'Search',
      tools: [
        {
          name: 'find',
          description: 'Find one query or several.',
          inputSchema: {
            type: 'object',
            properties: {
              query: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
            },
          },
          annotations: {},
        },
      ],
    })
    const [find] = functionsOf(installOf('search', either))
    expect(find?.line({ query: ['a'] })).toBe('search find --no-query --query=a')
    expect(find?.line({ query: ['a', 'b'] })).toBe('search find --query=a --query=b')
    expect(find?.line({ query: 'a' })).toBe('search find --query=a')
  })

  it("takes an MCP tool's own arguments, as options or as one JSON object", () => {
    const [add, any] = functionsOf(installOf('items', ITEMS))
    expect(add?.inputSchema).toBe(
      ITEMS.source && 'tools' in ITEMS.source && ITEMS.source.tools[0]?.inputSchema,
    )
    expect(
      add?.line({ name: 'pear', count: 2, urgent: false, tags: ['x', 'y'], meta: { a: 1 } }),
    ).toBe('items add-item --name=pear --count=2 --no-urgent --tags=x --tags=y \'--meta={"a":1}\'')
    expect(add?.line({ name: 'pear', tags: [], meta: null, count: null })).toBe(
      'items add-item --name=pear --no-tags --meta=null',
    )
    expect(any?.line({ a: [1, 'two'] })).toBe('items any-of \'{"a":[1,"two"]}\'')
  })

  it('disambiguates generated names before exposure filtering', () => {
    for (const [cli, verb] of [
      [PAGER, 'ack'],
      [openapiCliOf(buildSource(OPENAPI_SPEC)), 'list_items'],
      [functionsCli('def quote():\n    "Price an order."\n    return 5\n'), 'quote'],
    ] as const) {
      const aliases = new Map<string, CLIInstall>([
        ['second', { ...installOf('second', cli), sourceName: 'a_b' }],
        ['first', { ...installOf('first', cli), sourceName: 'a-b', codeMode: false, mcp: true }],
      ])
      const name = `mcp__a_b__${verb}`
      const compiled = new CompiledTools(aliases)
      const direct = compiled.resolve('mcp')
      expect(direct.get(name)?.words[0]).toBe('first')
      expect(direct.get(name)?.sourceName).toBe('a-b')
      expect(direct.has(`${name}__2`)).toBe(false)
      for (const target of ['code', 'codex'] as const) {
        const code = compiled.resolve(target)
        expect(code.has(name)).toBe(false)
        expect(code.get(`${name}__2`)?.words[0]).toBe('second')
        expect(code.get(`${name}__2`)?.sourceName).toBe('a_b')
      }
    }
  })

  it('keeps both operations callable when source keys collide', async () => {
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    try {
      await ws.addTools({
        a_b: { source: { cli: 'git' }, interfaces: { cli: 'second', mcp: true, code_mode: true } },
        'a-b': { source: { cli: 'git' }, interfaces: { cli: 'first', mcp: true, code_mode: true } },
      })
      const name = 'mcp__a_b__version'
      for (const [alias, key, tool] of [
        ['first', 'a-b', name],
        ['second', 'a_b', `${name}__2`],
      ] as const) {
        const [hit] = await ws.tools.search(`${alias} version`, { limit: 1 })
        expect(hit).toMatchObject({ source: key, mcp: tool, code_mode: { monty: tool } })
        expect((await ws.tools.call(tool, {})).content[0]?.text).toContain('git version')
      }
      const agent = await ws.session('agent', {
        profile: SessionProfile({ commands: { first: 'deny' } }),
      })
      expect(agent.tools.mcp.has(name)).toBe(false)
      const result = await agent.tools.codeExecute(
        'monty',
        `print((await ${name}__2())["content"][0]["text"])`,
      )
      expect(result.content[0]?.text).toContain('git version')
    } finally {
      await ws.close()
    }
  })

  it('repeats the install name for a CLI with no subcommands', () => {
    const alone = new CLI({
      spec: new CommandSpec({ name: 'x' }),
      handlers: { '': new CLIHandler({ fn: listed }) },
    })
    const [only] = functionsOf(installOf('pdftotext', alone))
    expect(only?.name).toBe('mcp__pdftotext__pdftotext')
    expect(only?.words).toEqual(['pdftotext'])
  })
})

describe('callFunction', () => {
  const [ack, list] = functionsOf(installOf('pager', PAGER))
  const shellOf =
    (exitCode: number, out: string, err: string): CLIShell =>
    () =>
      Promise.resolve(new IOResult({ exitCode, stdout: ENC.encode(out), stderr: ENC.encode(err) }))

  it('prepares validators once and checks every call', async () => {
    if (ack === undefined) throw new Error('no function')
    const prepare = vi.spyOn(CfWorkerJsonSchemaValidator.prototype, 'getValidator')
    try {
      const fn = ack.withRegistration({ outputSchema: { type: 'integer' } })
      expect(prepare).not.toHaveBeenCalled()
      const args = { incident_id: 'INC-1', by: 'sam' }
      const [ok, bad] = await Promise.all([
        callFunction(fn, args, shellOf(0, '1', ''), 'codex'),
        callFunction(fn, args, shellOf(0, '{}', ''), 'codex'),
      ])
      expect(ok).toMatchObject({ isError: false })
      expect(bad).toMatchObject({ isError: true })
      await expect(callFunction(fn, {}, shellOf(0, '1', ''), 'claude_code')).rejects.toThrow(
        'input schema',
      )
      expect(prepare).toHaveBeenCalledTimes(2)
      const changed = fn.withRegistration({ outputSchema: { type: 'object' } })
      expect((await changed.mcpResult('{}', false)).isError).toBe(false)
      expect(prepare).toHaveBeenCalledTimes(3)
    } finally {
      prepare.mockRestore()
    }
  })

  it('validates declared MCP results before wrapping the JSON', async () => {
    if (ack === undefined) throw new Error('no function')
    const count = ack.withRegistration({ outputSchema: Object.freeze({ type: 'integer' }) })
    expect((await count.mcpResult('0', false)).structuredContent).toEqual({ result: 0 })
    const detail = ack.withRegistration({
      outputSchema: {
        type: 'object',
        properties: { id: { type: 'integer' } },
        required: ['id'],
      },
    })
    const valid = await detail.mcpResult('{"id":1}', false)
    expect(valid.structuredContent).toEqual({ id: 1 })
    for (const [fn, text] of [
      [count, '"wrong"'],
      [detail, '{}'],
      [detail, '{"id":"wrong"}'],
      [detail, 'invalid'],
      [detail, '[]'],
      [detail, '['.repeat(110) + ']'.repeat(110)],
    ] as const) {
      const result = await fn.mcpResult(text, false)
      expect(result.isError).toBe(true)
      expect(mcpText(result)).toMatch(/^The command completed/)
      expect(mcpText(result).endsWith(text)).toBe(true)
      expect(result).not.toHaveProperty('structuredContent')
    }
    const failed = await detail.mcpResult('permission denied', true)
    expect(failed.content).toEqual([{ type: 'text', text: 'permission denied' }])
    expect(failed).not.toHaveProperty('structuredContent')
  })

  it('resolves local result refs in the wrapped schema and call', async () => {
    if (list === undefined) throw new Error('no function')
    const rows = list.withRegistration({
      outputSchema: {
        type: 'array',
        $defs: { Id: { type: 'integer' } },
        items: { $ref: '#/$defs/Id' },
      },
    })
    const schema = rows.definition?.outputSchema
    if (!isRecord(schema)) throw new Error('missing output schema')
    const check = new CfWorkerJsonSchemaValidator().getValidator(schema as JsonSchemaType)
    expect(check({ result: [1] }).valid).toBe(true)
    expect(check({ result: ['bad'] }).valid).toBe(false)
    const good = await callFunction(rows, {}, shellOf(0, '[1]', ''), 'codex')
    expect(good).toMatchObject({ structuredContent: { result: [1] } })
    const bad = await callFunction(rows, {}, shellOf(0, '["bad"]', ''), 'codex')
    expect(bad).toMatchObject({ isError: true })
    expect(bad).not.toHaveProperty('structuredContent')
  })

  it('resolves local result refs under any name a schema gives one', () => {
    if (list === undefined) throw new Error('no function')
    const maps = ['properties', 'patternProperties', 'dependentSchemas', 'dependencies']
    for (const key of maps) {
      const rows = list.withRegistration({
        outputSchema: {
          type: 'array',
          definitions: { Id: { type: 'integer' } },
          items: { [key]: { default: { $ref: '#/definitions/Id' } } },
        },
      })
      expect(rows.definition?.outputSchema).toMatchObject({
        properties: {
          result: {
            items: { [key]: { default: { $ref: '#/properties/result/definitions/Id' } } },
          },
        },
      })
    }
  })

  it('rejects remote refs in declared MCP results without fetching', async () => {
    if (ack === undefined) throw new Error('no function')
    const remote = ack.withRegistration({
      outputSchema: { $ref: 'https://example.invalid/schema' },
    })
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'))
    try {
      const result = await remote.mcpResult('{}', false)
      expect(request).not.toHaveBeenCalled()
      expect(result.isError).toBe(true)
      expect(result).not.toHaveProperty('structuredContent')
    } finally {
      request.mockRestore()
    }
  })

  it('describes the structured OpenAPI result in tool search', async () => {
    const rows = { type: 'array', items: { type: 'integer' } }
    const page = { type: 'object', properties: { items: rows } }
    const spec = structuredClone(OPENAPI_SPEC)
    for (const [path, schema] of [
      ['/items', rows],
      ['/pages', page],
    ] as const) {
      Object.assign(spec.paths[path].get, {
        responses: { '200': { content: { 'application/json': { schema } } } },
      })
    }
    const cli = openapiCliOf(buildSource(spec))
    const table = new CompiledTools(new Map([['items', installOf('items', cli)]])).resolve()
    const items = table.get('mcp__items__list_items')
    const pages = table.get('mcp__items__list_pages')
    if (!items || !pages) throw new Error('missing OpenAPI operation')
    const ws = new Workspace({})
    try {
      const config = { spec: 'https://example.invalid/spec', base_url: 'https://example.invalid' }
      ws.registerCli('items', cli, config, { mcp: true })
      for (const [fn, schema] of [
        [items, rows],
        [pages, page],
      ] as const) {
        const [match] = await ws.tools.search(fn.name, { mcp: true, limit: 1 })
        expect(match?.outputSchema).toEqual(schema)
        expect(match?.readOnlyHint).toBe(true)
      }
    } finally {
      await ws.close()
    }
    const wrapped = { type: 'object', properties: { result: rows }, required: ['result'] }
    for (const [fn, outputSchema, title] of [
      [pages, page, 'List records a page at a time'],
      [items, wrapped, 'List the items'],
    ] as const) {
      const { name, description, inputSchema } = fn
      const known = { name, description, inputSchema, annotations: { title, readOnlyHint: true } }
      expect(fn.definition).toEqual(known)
      expect(definitions(table, { query: name })).toEqual({ tools: [{ ...known, outputSchema }] })
    }
    const shell = shellOf(0, '[1,2]\n', '')
    expect(await callFunction(items, {}, shell, 'codex')).toMatchObject({
      isError: false,
      structuredContent: { result: [1, 2] },
    })
    expect(await callFunction(items, {}, shell, 'claude_code')).toEqual([1, 2])
  })

  it('gives an API operation a title and the hint that fits it', () => {
    const spec = structuredClone(OPENAPI_SPEC)
    Object.assign(spec.paths['/uploads'].post, { summary: `Upload ${'x'.repeat(60)}.` })
    const fns = functionsOf(installOf('items', openapiCliOf(buildSource(spec))))
    expect(
      Object.fromEntries(fns.map((fn) => [fn.words[1], fn.definition?.annotations])),
    ).toMatchObject({
      'list-items': { title: 'List the items', readOnlyHint: true },
      'create-item': { title: 'Create an item', destructiveHint: true },
      upload: { title: 'Upload', destructiveHint: true },
      'put-blob': { title: 'Store bytes', destructiveHint: true },
    })
  })

  it('takes an API answer that strays from what its spec declares', async () => {
    const spec = structuredClone(OPENAPI_SPEC)
    const schema = {
      type: 'object',
      properties: { id: { type: 'string' }, at: { type: 'string' } },
      required: ['id', 'at'],
    }
    Object.assign(spec.paths['/items'].get, {
      responses: { '200': { content: { 'application/json': { schema } } } },
    })
    const [items] = functionsOf(installOf('items', openapiCliOf(buildSource(spec))))
    if (items === undefined) throw new Error('no function')
    for (const [text, structured] of [
      ['{"id":7,"at":null}', { id: 7, at: null }],
      ['{}', {}],
      ['[1]', undefined],
      ['gone for lunch', undefined],
      ['', undefined],
    ] as const) {
      expect(await items.mcpResult(text, false)).toEqual({
        content: [{ type: 'text', text }],
        isError: false,
        ...(structured === undefined ? {} : { structuredContent: structured }),
      })
    }
  })

  it.each(['claude_code', 'codex'] as const)(
    'answers with the file an API sends (%s)',
    async (codeMode) => {
      const spec = structuredClone(OPENAPI_SPEC) as unknown as { paths: Record<string, unknown> }
      spec.paths['/uploads/picture'] = spec.paths['/uploads']
      delete spec.paths['/uploads']
      const api = await servedOpenapi(spec)
      const ws = new Workspace(
        { '/data': new RAMVFS() },
        { mode: MountMode.EXEC, machines: [new MontyRuntime()], codeMode },
      )
      try {
        const config = { spec: api.specUrl, base_url: api.url }
        ws.registerCli('items', await openapiCli(config), config, { shell: false, mcp: true })
        await ws.shell("printf 'raw' > /data/a.bin")
        const replace = ws.tools.mcp.get('mcp__items__replace_item')
        const upload = ws.tools.mcp.get('mcp__items__upload')
        const picture = { type: 'image', data: encodeBase64(PICTURE), mimeType: 'image/png' }
        for (const shown of [
          await replace?.execute({ id__path: 'picture' }),
          await upload?.execute({ file: '/data/a.bin' }),
        ]) {
          expect(shown?.mcp).toEqual({ content: [picture], isError: false })
          expect(shown?.content[0]?.text).toBe(`image/png, ${String(PICTURE.length)} bytes`)
        }
        const file = (await replace?.execute({ id__path: 'octets' }))?.mcp
        const mimeType = 'application/octet-stream'
        const resource = { uri: `${api.url}/items/octets`, mimeType, blob: 'AAE=' }
        expect(file?.content).toEqual([{ type: 'resource', resource }])
        const block = codeMode === 'codex' ? 'reply["content"][0]' : 'reply'
        for (const call of [
          'mcp__items__replace_item(id__path="picture")',
          'mcp__items__upload(file="/data/a.bin")',
        ]) {
          const program = await ws.tools.codeExecute(
            'monty',
            `reply = await ${call}\nprint(${block}["data"])`,
          )
          expect(program.content[0]?.text).toBe(`${picture.data}\n`)
        }
      } finally {
        await ws.close()
        await api.close()
      }
    },
    30_000,
  )

  it('sends a body of text as given, and one of bytes from a workspace file', async () => {
    const spec = structuredClone(OPENAPI_SPEC) as unknown as { paths: Record<string, unknown> }
    const content = { 'text/csv': { schema: { type: 'string' } } }
    spec.paths['/rows'] = {
      put: { operationId: 'putRows', requestBody: { required: true, content } },
    }
    const api = await servedOpenapi(spec)
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC })
    try {
      const config = { spec: api.specUrl, base_url: api.url }
      ws.registerCli('items', await openapiCli(config), config, { shell: false, mcp: true })
      await ws.shell("printf 'raw' > /data/a.bin")
      const tools = ws.tools.mcp
      const rows = tools.get('mcp__items__put_rows')
      const blob = tools.get('mcp__items__put_blob')
      expect((await rows?.execute({}))?.isError).toBe(true)
      expect((await rows?.execute({ body: 'a,b\n1,2\n' }))?.isError).toBeFalsy()
      expect((await blob?.execute({ body: '/data/a.bin' }))?.isError).toBeFalsy()
      expect((await blob?.execute({ body: '/data/none.bin' }))?.isError).toBe(true)
      expect(
        api.requests.map((sent) => [sent.path, sent.headers['content-type'], sent.body]),
      ).toEqual([
        ['/rows', 'text/csv', 'a,b\n1,2\n'],
        ['/blobs', 'application/octet-stream', 'raw'],
      ])
    } finally {
      await ws.close()
      await api.close()
    }
  })

  it('still enforces uniqueItems on OpenAPI operations', async () => {
    const spec = structuredClone(OPENAPI_SPEC)
    const body = spec.paths['/items'].post.requestBody
    const schema = body.content['application/json'].schema
    Object.assign(schema.properties.tags, { uniqueItems: true })
    const cli = openapiCliOf(buildSource(spec))
    const create = functionsOf(installOf('items', cli))[1]
    if (create === undefined) throw new Error('no function')
    const args = { name: 'pear', tags: ['a', 'a'] }
    await expect(callFunction(create, args, shellOf(0, '', ''), 'claude_code')).rejects.toThrow(
      'do not match the input schema',
    )
  })

  it('does not fetch remote references in a generated input schema', async () => {
    if (ack === undefined) throw new Error('no function')
    const remote = new ToolFunction(
      ack.name,
      ack.words,
      ack.description,
      { $ref: 'https://example.invalid/schema' },
      ack.lower,
    )
    const given = { incident_id: 'INC-1', by: 'sam' }
    await expect(callFunction(remote, given, shellOf(0, '', ''), 'claude_code')).rejects.toThrow(
      /^pager ack: invalid input schema$/,
    )
  })

  it('answers as Claude Code does: the text, JSON read, a failure thrown', async () => {
    if (ack === undefined) throw new Error('no function')
    const given = { incident_id: 'INC-1', by: 'sam' }
    expect(await callFunction(ack, given, shellOf(0, 'done\n', ''), 'claude_code')).toBe('done')
    expect(await callFunction(ack, given, shellOf(0, '{"a": [1]}\n', ''), 'claude_code')).toEqual({
      a: [1],
    })
    expect(await callFunction(ack, given, shellOf(0, '[oops\n', ''), 'claude_code')).toBe('[oops')
    expect(await callFunction(ack, given, shellOf(0, '42\n', ''), 'claude_code')).toBe('42')
    const failed = callFunction(ack, given, shellOf(1, '', 'ack: nope\n'), 'claude_code')
    await expect(failed).rejects.toThrow(FunctionError)
    await expect(failed).rejects.toMatchObject({ message: 'ack: nope', tool: 'mcp__pager__ack' })
    await expect(callFunction(ack, { nope: 1 }, shellOf(0, '', ''), 'claude_code')).rejects.toThrow(
      'pager ack: unknown argument: nope',
    )
  })

  it('answers as Codex does: an MCP result, for a failure too', async () => {
    if (ack === undefined) throw new Error('no function')
    const given = { incident_id: 'INC-1', by: 'sam' }
    expect(await callFunction(ack, given, shellOf(0, '{"a": 1}\n', ''), 'codex')).toEqual({
      content: [{ type: 'text', text: '{"a": 1}' }],
      structuredContent: { a: 1 },
      isError: false,
    })
    for (const printed of ['[1]\n', 'done\n']) {
      expect(await callFunction(ack, given, shellOf(0, printed, ''), 'codex')).toEqual({
        content: [{ type: 'text', text: printed.trimEnd() }],
        isError: false,
      })
    }
    expect(await callFunction(ack, given, shellOf(1, 'half', 'ack: nope\n'), 'codex')).toEqual({
      content: [{ type: 'text', text: 'ack: nope' }],
      isError: true,
    })
    expect(await callFunction(ack, { nope: 1 }, shellOf(0, '', ''), 'codex')).toEqual({
      content: [{ type: 'text', text: 'pager ack: unknown argument: nope' }],
      isError: true,
    })
  })

  it("checks a shell command tool's call against the server's schema", async () => {
    // A tool with a shell command reads a flattened schema for its flags, but
    // its call is checked against the server's own, so a branch's
    // minProperties still holds.
    const cli = buildCli({
      title: 'Paged',
      tools: [
        {
          name: 'bounded',
          description: 'Read a bounded page.',
          inputSchema: {
            type: 'object',
            allOf: [
              {
                type: 'object',
                properties: { limit: { type: 'integer', default: 50 } },
                required: ['limit'],
                minProperties: 2,
              },
            ],
          },
          annotations: {},
        },
      ],
    })
    const [bounded] = functionsOf(installOf('paged', cli))
    if (bounded === undefined) throw new Error('no function')
    expect(await callFunction(bounded, { limit: 5 }, shellOf(0, 'read\n', ''), 'codex')).toEqual({
      content: [{ type: 'text', text: 'paged bounded: arguments do not match the input schema' }],
      isError: true,
    })
  })

  it('reads an object printed after whitespace, as Codex does', async () => {
    if (ack === undefined) throw new Error('no function')
    const given = { incident_id: 'INC-1', by: 'sam' }
    expect(await callFunction(ack, given, shellOf(0, '  \n{"a": 1}\n', ''), 'codex')).toEqual({
      content: [{ type: 'text', text: '  \n{"a": 1}' }],
      isError: false,
      structuredContent: { a: 1 },
    })
  })

  it('keeps a reply too deep to read as its text, as Codex does', async () => {
    // A JSON reader can give up on deep nesting (Python's past its recursion
    // limit), and a runtime's bridge encodes a value a frame or more a level;
    // the call still succeeded, so past 100 levels it answers the text.
    if (ack === undefined) throw new Error('no function')
    const given = { incident_id: 'INC-1', by: 'sam' }
    const deep = '['.repeat(5000) + ']'.repeat(5000)
    expect(await callFunction(ack, given, shellOf(0, `${deep}\n`, ''), 'codex')).toEqual({
      content: [{ type: 'text', text: deep }],
      isError: false,
    })
    for (const [depth, structured] of [
      [100, true],
      [101, false],
    ] as const) {
      const nested = '{"a": '.repeat(depth) + '1' + '}'.repeat(depth)
      const result = await callFunction(ack, given, shellOf(0, `${nested}\n`, ''), 'codex')
      expect(isRecord(result) && Object.hasOwn(result, 'structuredContent')).toBe(structured)
      expect(isRecord(result) ? result.content : null).toEqual([{ type: 'text', text: nested }])
    }
  })
})

const PROGRAM = `
rows = await mcp__pager__list()
print(type(rows).__name__, len(rows))
for row in rows:
    if row["open"]:
        print(await mcp__pager__ack({"incident_id": row["id"], "by": "sam"}))
print(await mcp__pager__ack(incident_id="INC-9", by="kim"))
try:
    await mcp__pager__ack({"incident_id": "INC-0", "by": "sam"})
except RuntimeError as failed:
    print("failed:", failed)
`

const CODEX = `
listed = await mcp__pager__list()
print(listed["isError"], listed["content"][0]["text"][:12])
failed = await mcp__pager__ack({"incident_id": "INC-0", "by": "sam"})
print(failed["isError"], failed["content"][0]["text"])
`

async function ranOn(
  mode: CodeMode | undefined,
  program: string,
): Promise<[number, string, string]> {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: [new MontyRuntime()],
      ...(mode === undefined ? {} : { codeMode: mode }),
    },
  )
  ws.registerCli('pager', PAGER)
  try {
    await ws.shell('cat > /prog.py', { stdin: ENC.encode(program) })
    const ran = await ws.shell('python3 /prog.py')
    return [ran.exitCode, DEC.decode(ran.stdout), DEC.decode(ran.stderr)]
  } finally {
    await ws.close()
  }
}

describe('a Monty program', () => {
  it('calls an installed subcommand as a function, as Claude Code answers', async () => {
    expect(await ranOn('claude_code', PROGRAM)).toEqual([
      0,
      'list 2\nacknowledged INC-1 by sam\nacknowledged INC-9 by kim\nfailed: ack: no such incident\n',
      '',
    ])
  }, 30_000)

  it('gets MCP results by default, and no raise', async () => {
    expect(await ranOn(undefined, CODEX)).toEqual([
      0,
      'False [{"id": "INC\nTrue ack: no such incident\n',
      '',
    ])
  }, 30_000)
})

function probe(handler: CLIHandler): CLI {
  return new CLI({
    spec: new CommandSpec({ name: 'probe', subcommands: [new CommandSpec({ name: 'run' })] }),
    handlers: { run: handler },
  })
}

it('publishes open Monty writes before parallel tools', async () => {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
  )
  try {
    ws.registerCli(
      'probe',
      probe(
        new CLIHandler({
          fn: async (_client, _paths, _texts, ctx) => {
            if (!ctx.vfs) throw new Error('expected the session filesystem')
            return [await ctx.vfs.read('/doc'), new IOResult()]
          },
        }),
      ),
    )
    const result = await ws.tools.codeExecute(
      'monty',
      `
import asyncio
file = open("/doc", "w")
file.write("alpha")
rows = await asyncio.gather(mcp__probe__run(), mcp__probe__run())
for row in rows:
    print(row["content"][0]["text"])
file.write(" beta")
print((await mcp__probe__run())["content"][0]["text"])
`,
    )
    expect(result.isError).toBeFalsy()
    expect(result.content[0]?.text).toBe('alpha\nalpha\nalpha beta\n')
  } finally {
    await ws.close()
  }
})

it('caps pending Monty calls and releases slots', async () => {
  let unblock!: () => void
  const gate = new Promise<void>((resolve) => {
    unblock = resolve
  })
  let started = 0
  let active = 0
  let peak = 0
  const denied: string[] = []
  function release(): void {
    if (started + denied.length >= 5) unblock()
  }
  function notify(message: string): void {
    denied.push(message)
    release()
  }
  const ws = new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: [new MontyRuntime()],
      codeModeLimits: { maxConcurrentCalls: 2 },
    },
  )
  try {
    ws.registerCli(
      'probe',
      probe(
        new CLIHandler({
          fn: async () => {
            started++
            active++
            peak = Math.max(peak, active)
            release()
            await gate
            active--
            return [ENC.encode('ok'), new IOResult()]
          },
        }),
      ),
    )
    const result = await ws.tools.codeExecute(
      'monty',
      `
import asyncio
async def attempt():
    try:
        await mcp__probe__run()
        return "ok"
    except RuntimeError as error:
        notify(str(error))
        return "denied"
rows = await asyncio.gather(*[attempt() for i in range(5)])
print(sorted(rows))
print(await attempt())
`,
      { notify },
    )
    expect(result.isError).toBeFalsy()
    expect(
      result.content[0]?.text.startsWith("['denied', 'denied', 'denied', 'ok', 'ok']\nok\n"),
    ).toBe(true)
    expect(denied).toHaveLength(3)
    expect(denied.every((item) => item.includes('CONCURRENT_CALLS_EXCEEDED'))).toBe(true)
    expect([peak, started, active]).toEqual([2, 3, 0])
  } finally {
    unblock()
    await ws.close()
  }
})
