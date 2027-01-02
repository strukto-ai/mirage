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

import { describe, expect, it } from 'vitest'
import { stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import * as z from 'zod'
import { functionsCli } from '../../commands/cli/functions/build.ts'
import { buildCli } from '../../commands/cli/mcp/build.ts'
import { buildCli as openapiCliOf } from '../../commands/cli/openapi/build.ts'
import { buildSource } from '../../core/openapi/spec.ts'
import { registerCliSpec, unregisterCliSpec } from '../../commands/cli/specs.ts'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { IOResult } from '../../io/types.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { registerSecrets } from '../../secrets/registry.ts'
import { JobKey, StateKey } from './keys.ts'
import { applyStateDict, checkSavedEntries, resolveToolOverrides, toStateDict } from './state.ts'
import type { CLISnapshot, WorkspaceStateDict } from './types.ts'

const fruit = {
  title: 'Fruit',
  server: 'fruit',
  tools: [
    {
      name: 'list_items',
      description: 'List fruit',
      inputSchema: { type: 'object' },
      annotations: {},
    },
  ],
}

async function savedRoot(): Promise<WorkspaceStateDict> {
  const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE] })
  try {
    return await toStateDict(ws)
  } finally {
    await ws.close()
  }
}

it.each([
  { level: 'mount', value: [] },
  { level: 'workspace', value: ['unconditional'] },
])('rejects a saved $level write policy supplied as an array', async ({ level, value }) => {
  const state = await savedRoot()
  const holder = level === 'mount' ? state.mounts[0] : state
  if (holder === undefined) throw new Error('snapshot has no root')
  Object.assign(holder, { write: value })
  await expect(Workspace.fromState(state)).rejects.toThrow(/unknown write policy/)
})

it('restoring a RAM capacity uses the mount size parser', async () => {
  const state = await savedRoot()
  const [mount] = state.mounts
  if (mount === undefined) throw new Error('snapshot has no root')
  mount.vfs_state.config = { capacity: '1K' }
  const restored = await Workspace.fromState(state)
  try {
    await restored.vfs.write('/full', new Uint8Array(1024))
    await expect(restored.vfs.write('/extra', new Uint8Array(1))).rejects.toMatchObject({
      code: 'EDQUOT',
    })
  } finally {
    await restored.close()
  }
  mount.vfs_state.config = { capacity: 'bad' }
  await expect(Workspace.fromState(state)).rejects.toThrow(/capacity must be a size/)
})

describe('checkSavedEntries', () => {
  const tool = (fields: Record<string, unknown>): CLISnapshot =>
    ({ name: 'x', spec: 'x', config: null, ...fields }) as CLISnapshot

  it.each<[string, readonly string[], readonly CLISnapshot[], string]>([
    ['a prefix twice', ['/a/', '/a'], [], 'saves a mount twice: /a/'],
    ['a tool twice', ['/a/'], [tool({}), tool({})], 'saves a tool twice: x'],
    [
      'two sources',
      ['/a/'],
      [tool({ functions: 'def x(): ...', script: { source: '', language: 'python' } })],
      "snapshot tool 'x' has more than one source: functions, script",
    ],
    ['a source of another shape', ['/a/'], [tool({ script: 'x' })], 'has a malformed script'],
    ['a null source', ['/a/'], [tool({ mcp: null })], 'has a malformed mcp'],
    ['a config of another shape', ['/a/'], [tool({ config: [1] })], 'has a malformed config'],
  ])('refuses %s', (_what, prefixes, tools, message) => {
    const state = { mounts: prefixes.map((prefix) => ({ prefix })), tools, sessions: [] }
    expect(() => {
      checkSavedEntries(state as unknown as WorkspaceStateDict)
    }).toThrow(message)
  })

  it('refuses a session twice', () => {
    const state = {
      mounts: [],
      tools: [],
      sessions: [{ session_id: 's' }, { session_id: 's' }],
    }
    expect(() => {
      checkSavedEntries(state as unknown as WorkspaceStateDict)
    }).toThrow('saves a session twice: s')
  })

  it('runs before a state is applied to a live workspace', async () => {
    const ws = new Workspace({ '/data': [new RAMVFS(), MountMode.WRITE] })
    try {
      await ws.shell('echo old > /data/f')
      const state = await toStateDict(ws)
      await ws.shell('echo new > /data/f')
      const mounts = [...state.mounts, ...state.mounts]
      await expect(applyStateDict(ws, { ...state, mounts })).rejects.toThrow('saves a mount twice')
      expect(new TextDecoder().decode((await ws.shell('cat /data/f')).stdout)).toBe('new\n')
    } finally {
      await ws.close()
    }
  })
})

describe('toStateDict', () => {
  it.each([false, true])(
    'keeps the resolved OpenAPI output schema with shell=%s',
    async (shell) => {
      const schema = { type: 'array', items: { $ref: '#/components/schemas/Item' } }
      const doc = {
        openapi: '3.0.3',
        paths: {
          '/items': {
            get: {
              summary: 'List items',
              responses: { '200': { $ref: '#/components/responses/Items' } },
            },
          },
        },
        components: {
          responses: { Items: { content: { 'application/json': { schema } } } },
          schemas: {
            Item: { type: 'object', properties: { id: { type: 'integer', nullable: true } } },
          },
        },
      }
      const ws = new Workspace({})
      let state: WorkspaceStateDict
      try {
        ws.registerCli(
          'catalog',
          openapiCliOf(buildSource(doc)),
          {
            spec: 'catalog.json',
            base_url: 'https://example.test',
          },
          { shell },
        )
        state = await toStateDict(ws)
      } finally {
        await ws.close()
      }
      const restored = await Workspace.fromState(state)
      try {
        expect(restored.clis().has('catalog')).toBe(shell)
        expect((await toStateDict(restored)).tools).toEqual(state.tools)
        const session = await restored.session('agent')
        const [fn] = session.toolFunctions('code').values()
        expect(fn?.kind).toBe('openapi')
        expect(fn?.readOnly).toBe(true)
        expect(fn?.outputSchema).toEqual({
          type: 'array',
          items: { type: 'object', properties: { id: { type: ['integer', 'null'] } } },
        })
      } finally {
        await restored.close()
      }
    },
  )

  it('restores GraphQL without compiling CLI flags', async () => {
    const document = 'query Items($help: String) { items(help: $help) { id } }'
    const config = {
      base_url: 'https://example.test/graphql',
      schema_sdl: 'type Query { items(help: String): [Item!]! } type Item { id: ID! }',
      headers: { Authorization: 'snapshot-secret' },
    }
    const ws = new Workspace({})
    let state: WorkspaceStateDict
    try {
      await ws.addTools({
        tracker: {
          source: { graphql: document },
          config,
          interfaces: { cli: false, mcp: true, code_mode: false },
        },
      })
      state = await toStateDict(ws)
      expect(JSON.stringify(state.tools)).not.toContain('snapshot-secret')
      const copied = await ws.copy()
      try {
        expect(await copied.tools.list()).toEqual(await ws.tools.list())
      } finally {
        await copied.close()
      }
    } finally {
      await ws.close()
    }
    await expect(Workspace.fromState(state)).rejects.toThrow(/must include fresh configs.*tracker/)
    const restored = await Workspace.fromState(state, {}, {}, { tracker: config })
    try {
      expect(restored.clis().size).toBe(0)
      expect(await restored.tools.search('Items', { code_mode: true })).toEqual([])
      const [hit] = await restored.tools.search('Items')
      expect(hit).not.toHaveProperty('cli')
      expect(hit).toMatchObject({
        mcp: 'mcp__tracker__items',
        outputSchema: {
          properties: {
            items: {
              type: 'array',
              items: { type: 'object', properties: { id: { type: 'string' } } },
            },
          },
        },
        inputSchema: { properties: { help: { type: ['string', 'null'] } } },
      })
    } finally {
      await restored.close()
    }
  })

  it('never enables a command when restoring a native MCP snapshot', async () => {
    const config = { url: 'https://example.test' }
    const ws = new Workspace({}, { tools: { fruit: { spec: fruit, config } } })
    let state: WorkspaceStateDict
    try {
      state = await toStateDict(ws)
    } finally {
      await ws.close()
    }
    const saved = state.tools[0]
    if (!saved) throw new Error('missing fruit tool')
    expect(saved.mcp_only).toBe(true)
    expect(saved.shell_enabled).toBeUndefined()
    const restored = await Workspace.fromState(state)
    try {
      expect(restored.clis().size).toBe(0)
      const session = await restored.session('agent')
      expect(session.toolFunctions('mcp').get('list_items')?.words).toEqual(['fruit', 'list_items'])
    } finally {
      await restored.close()
    }
  })

  it('keeps a format 11 hidden MCP CLI alias and its command policy', async () => {
    const cli = buildCli(fruit)
    const ws = new Workspace({})
    let state: WorkspaceStateDict
    try {
      ws.registerCli('fx', cli, { url: 'https://example.com' }, { shell: false, mcp: true })
      await ws.session('restricted', {
        profile: SessionProfile({ commands: { fx: { 'list-items': 'deny' } } }),
      })
      state = await toStateDict(ws)
      const saved = state.tools[0]
      expect(saved?.shell_enabled).toBe(false)
      expect(saved?.mcp_only).toBeUndefined()
      expect(saved).not.toHaveProperty('command_tree')
    } finally {
      await ws.close()
    }
    const restored = await Workspace.fromState(state)
    try {
      expect(restored.clis().size).toBe(0)
      expect(await restored.tools.list()).toMatchObject([{ name: 'fruit', cli: null }])
      expect(restored.tools.mcp.has('list_items')).toBe(true)
      const session = await restored.session('agent')
      expect(session.toolFunctions('mcp').get('list_items')?.words).toEqual(['fx', 'list-items'])
      const restricted = await restored.session('restricted')
      expect(restricted.tools.mcp.has('list_items')).toBe(false)
      await restored.unregisterCli('fx')
      expect(await restored.tools.list()).toEqual([])
    } finally {
      await restored.close()
    }
  })

  // A snapshot keeps the finished lines and processes, with each finished
  // job's line, and a workspace loaded from it lists them under its own id,
  // numbering new processes past them.
  it('keeps the finished lines and processes', async () => {
    const src = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    let restored: Workspace | null = null
    try {
      await src.shell('true &')
      await src.jobTable.wait(1, src.defaultSessionId)
      const state = await toStateDict(src)
      const [line] = state[StateKey.LINES]
      expect([line?.command, line?.state]).toEqual(['true &', 'exited'])
      const [job] = state[StateKey.JOBS]
      expect(job?.[JobKey.LINE]).toBe(line?.id)
      const saved = state[StateKey.PROCESS_RECORDS]
        .map((p) => Number(String(p.id).split(':').at(-1)))
        .sort((a, b) => a - b)
      expect(saved.length).toBeGreaterThan(0)
      restored = await Workspace.fromState(state)
      const [kept] = await restored.lines()
      expect([kept?.id.value, kept?.command]).toEqual([line?.id, 'true &'])
      const processes = await restored.processes()
      expect(processes.map((p) => p.id.pid)).toEqual(saved)
      expect(new Set(processes.map((p) => p.id.workspaceId))).toEqual(
        new Set([restored.workspaceId]),
      )
      const [restoredJob] = await restored.jobs()
      expect(restoredJob?.line?.value).toBe(kept?.id.value)
      const pid = Number(stdoutStr(await restored.shell('true & echo $!')))
      expect(pid).toBeGreaterThan(saved.at(-1) ?? 0)
    } finally {
      await src.close()
      await restored?.close()
    }
  })
})

function echo(): Promise<[null, IOResult]> {
  return Promise.resolve([null, new IOResult()])
}

function register(): void {
  registerSecrets('fake-cli', z.strictObject({}), () =>
    Promise.resolve({ fields: { TOKEN: 't0' } }),
  )
}

// A functions install has no name to resolve and no file to read again, so
// its file's text rides in the state and the load rebuilds its subcommands
// from it; the workspace's code mode rides beside.
describe('a functions CLI and the code mode', () => {
  it.each([
    { codeMode: true, mcp: false, shell: true },
    { codeMode: true, mcp: true, shell: true },
    { codeMode: false, mcp: false, shell: true },
    { codeMode: false, mcp: true, shell: true },
    { codeMode: true, mcp: false, shell: false },
    { codeMode: true, mcp: true, shell: false },
    { codeMode: false, mcp: true, shell: false },
  ])('restore visibility from a snapshot: %j', async ({ codeMode, mcp, shell }) => {
    const source =
      'def quote(weight: float) -> float:\n    """Price a shipment."""\n    return weight * 5\n'
    const src = new Workspace({ '/': new RAMVFS() }, { codeMode: 'claude_code' })
    src.registerCli('orders', functionsCli(source), null, { codeMode, mcp, shell })
    let state: WorkspaceStateDict
    try {
      state = await toStateDict(src)
    } finally {
      await src.close()
    }
    expect(state.tools[0]?.functions).toBe(source)
    expect(state.tools[0]?.code_mode ?? true).toBe(codeMode)
    expect(state.tools[0]?.mcp_enabled ?? false).toBe(mcp)
    expect(state.tools[0]?.shell_enabled ?? true).toBe(shell)
    expect(state.tools[0]?.mcp).toBeUndefined()
    expect(state.code_mode).toBe('claude_code')
    const restored = await Workspace.fromState(state)
    try {
      expect(restored.codeMode).toBe('claude_code')
      expect(restored.clis().has('orders')).toBe(shell)
      const install = restored.registry.tools.registration('orders')
      if (!install || !('cli' in install)) throw new Error('missing orders CLI')
      expect(install.codeMode).toBe(codeMode)
      expect(install.mcp).toBe(mcp)
      const cli = install.cli
      expect(cli.functions?.source).toBe(source)
      expect(cli.spec.subcommands.map((node) => node.name)).toEqual(['quote'])
    } finally {
      await restored.close()
    }
  })
})

describe('resolveToolOverrides', () => {
  const pointer = { from: 'fake-cli', ref: 'r', key: 'TOKEN' }

  it('requires Code Mode opt-in for a replacement program', async () => {
    const plain = new CLI({
      spec: new CommandSpec({ name: 'reports' }),
      handlers: { '': new CLIHandler({ fn: echo }) },
    })
    const program = new CLI({ spec: plain.spec, program: '/opt/reports', machine: 'sandbox' })
    const src = new Workspace({})
    let state: WorkspaceStateDict
    try {
      src.registerCli('reports', plain)
      src.registerCli('shared', plain, null, { mcp: true })
      src.registerCli('yearly', program, null, { codeMode: true })
      state = await toStateDict(src)
    } finally {
      await src.close()
    }
    const restored = await Workspace.fromState(
      state,
      {},
      {},
      {
        reports: [program, null],
        shared: [program, null],
      },
    )
    try {
      expect(restored.clis().get('reports')?.cli).toBe(program)
      const session = await restored.session('agent')
      expect([...session.toolFunctions('code').keys()]).toEqual(['mcp__yearly__yearly'])
      expect([...session.toolFunctions('mcp').keys()]).toEqual(['mcp__shared__shared'])
    } finally {
      await restored.close()
    }
  })

  it.each([
    ['mcp', 'url'],
    ['openapi', 'spec'],
    ['openapi', 'base_url'],
    ['openapi', 'baseUrl'],
    ['graphql', 'base_url'],
    ['graphql', 'baseUrl'],
    ['graphql', 'schema_sdl'],
    ['graphql', 'schemaSdl'],
  ])('refuses a secret %s endpoint through %s', async (kind, key) => {
    const source =
      kind === 'mcp'
        ? { mcp: { title: 'API', tools: [] }, mcp_only: true }
        : kind === 'graphql'
          ? { graphql: { document: 'query Viewer { viewer { id } }', operations: [] } }
          : { openapi: { title: 'API', operations: [] } }
    const state = { tools: [{ name: 'api', ...source }] } as unknown as WorkspaceStateDict
    await expect(
      resolveToolOverrides(state, { api: { [key]: pointer } }, undefined),
    ).rejects.toThrow(/public/)
  })

  it('reads only the credential in an HTTP auth override', async () => {
    register()
    const state = {
      tools: [
        { name: 'api', graphql: { document: 'query Viewer { viewer { id } }', operations: [] } },
      ],
    } as unknown as WorkspaceStateDict
    for (const config of [
      { auth: { type: 'basic', username: pointer, token: 't' } },
      { oauth: { client_id: pointer, refresh_token: 't' } },
    ]) {
      await expect(resolveToolOverrides(state, { api: config }, undefined)).rejects.toThrow(
        /must be public/,
      )
    }

    const auth = { type: 'basic', username: 'user', token: pointer }
    const tools = await resolveToolOverrides(state, { api: { auth } }, undefined)
    expect(tools).toEqual({ api: { auth: { ...auth, token: 't0' } } })
  })

  it.each([
    [{ url: pointer }, /public/],
    [{ auth: { type: 'header', name: 'Host', token: 't' } }, /safe/],
  ] as const)('checks HTTP settings on a replacement CLI %j', async (config, message) => {
    const state = { tools: [{ name: 'fruit', spec: 'git' }] } as unknown as WorkspaceStateDict
    const replacement = buildCli(fruit)
    await expect(
      resolveToolOverrides(state, { fruit: [replacement, config] }, undefined),
    ).rejects.toThrow(message)
  })

  it('brings a CLI back by a registered name that holds a colon', async () => {
    const cli = new CLI({
      spec: new CommandSpec({ name: 'ops:ping' }),
      handlers: { '': new CLIHandler({ fn: echo }) },
    })
    const ws = new Workspace({ '/data': new RAMVFS() })
    ws.registerCli('ops', cli)
    const state = await toStateDict(ws)
    await ws.close()
    await expect(Workspace.fromState(state)).rejects.toThrow("'ops:ping' is not a CLI's name")
    registerCliSpec(cli)
    let restored
    try {
      restored = await Workspace.fromState(state)
    } finally {
      unregisterCliSpec('ops:ping')
    }
    expect(new TextDecoder().decode((await restored.shell('type -t ops')).stdout)).toBe('file\n')
    await restored.close()
  })

  it('reads a pointer in a CLI override config', async () => {
    // Unread, the pointer met the CLI's config model as a mapping in place
    // of the string credential it takes.
    register()
    registerCliSpec(
      new CLI({
        spec: new CommandSpec({ name: 'fx-model' }),
        handlers: { '': new CLIHandler({ fn: echo }) },
        configModel: z.object({ token: z.string(), team: z.string() }),
      }),
    )
    const state = {
      tools: [{ name: 'fx', spec: 'fx-model', config: null }],
    } as unknown as WorkspaceStateDict

    let clis
    try {
      clis = await resolveToolOverrides(state, { fx: { token: pointer, team: 'ops' } }, undefined)
    } finally {
      unregisterCliSpec('fx-model')
    }

    expect(clis).toEqual({ fx: { token: 't0', team: 'ops' } })
  })

  it('refuses a pointer in a config a function model returns', async () => {
    // A function model declares no keys, so the config is written into every
    // snapshot as it is, as a script's is, and a pointer read into it would
    // land there in plain text.
    register()
    const plain = new CLI({
      spec: new CommandSpec({ name: 'plain' }),
      handlers: { '': new CLIHandler({ fn: echo }) },
      configModel: (input: Record<string, unknown>) => input,
    })
    const state = {
      tools: [{ name: 'plain', spec: 'plain', config: null }],
    } as unknown as WorkspaceStateDict

    await expect(
      resolveToolOverrides(state, { plain: [plain, { token: pointer }] }, undefined),
    ).rejects.toThrow('no model declares is opaque')
  })

  it('refuses an override naming a CLI the snapshot does not hold', async () => {
    // The restore installs the snapshot's CLIs only, so an override for any
    // other name (a typo of one) would be dropped and the saved config kept.
    const state = {
      tools: [{ name: 'tok', spec: 'tok', config: null }],
    } as unknown as WorkspaceStateDict

    await expect(resolveToolOverrides(state, { tko: { token: 't' } }, undefined)).rejects.toThrow(
      'does not hold: tko',
    )
  })

  it('checks the format before the CLI entries', async () => {
    // An unsupported snapshot is refused for its format, not for the shape of
    // a CLI entry the override was checked against.
    const state = { version: -1, mounts: [], tools: ['x'] } as unknown as WorkspaceStateDict

    await expect(Workspace.fromState(state, {}, {}, { x: { token: 't' } })).rejects.toThrow(
      'snapshot format v-1 not supported',
    )
  })

  it('refuses a pointer in a script CLI override config', async () => {
    // A script's config is opaque and written into every snapshot as it is,
    // so a pointer read into it would land there in plain text.
    register()
    const script = { source: 'print(1)', language: 'python', module: false }
    const state = {
      tools: [{ name: 'pager', spec: 'pager', config: null, script }],
    } as unknown as WorkspaceStateDict

    await expect(
      resolveToolOverrides(state, { pager: { token: pointer } }, undefined),
    ).rejects.toThrow("a script's config is opaque")
  })
})
