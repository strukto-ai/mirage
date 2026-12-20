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
import { loadWorkspaceConfig } from '../../../config.ts'
import { GraphQLSpecError } from '../../../core/graphql/errors.ts'
import { buildSource } from '../../../core/graphql/spec.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import { toStateDict } from '../../../workspace/snapshot/state.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { cliSpecFor, registerCliSpec } from '../specs.ts'
import { buildCli } from './index.ts'

const DOCUMENT = 'query GetTeam($teamId: ID!) { team(id: $teamId) { name } }'
const CONFIG = { base_url: 'https://example.invalid/graphql' }

it.each(['untyped', 'typed', 'embedded'])('restores alias and policy (%s)', async (mode) => {
  const typed = mode !== 'untyped'
  const schema = 'type Query { team(id: ID!): Team! } type Team { name: String! }'
  const config = typed ? { ...CONFIG, schema_sdl: schema } : CONFIG
  const ws = new Workspace({})
  let state
  try {
    await ws.addTools({
      tracker: {
        source: { graphql: DOCUMENT },
        config,
        interfaces: { cli: 'work', mcp: true },
      },
    })
    await ws.session('limited', { profile: SessionProfile({ commands: { work: 'deny' } }) })
    state = await toStateDict(ws)
  } finally {
    await ws.close()
  }
  const entry = state.tools?.[0]
  if (!entry?.config) throw new Error('missing GraphQL tool')
  if (mode === 'embedded') {
    delete entry.schema_sdl
    entry.config = { baseUrl: CONFIG.base_url, schemaSdl: schema }
  } else {
    expect(entry.config.base_url).toBe(CONFIG.base_url)
    expect(entry.config).not.toHaveProperty('schemaSdl')
    expect(entry.config).not.toHaveProperty('schema_sdl')
    expect(entry.schema_sdl).toBe(typed ? schema : undefined)
  }
  const restored = await Workspace.fromState(state)
  try {
    expect(await restored.tools.list()).toMatchObject([
      { name: 'tracker', kind: 'graphql', cli: 'work' },
    ])
    expect(await restored.tools.search('GetTeam')).toMatchObject([
      {
        cli: 'work get-team',
        mcp: 'mcp__tracker__get_team',
        readOnlyHint: true,
        inputSchema: {
          type: 'object',
          properties: { teamId: { type: ['string', 'integer'] } },
          required: ['teamId'],
        },
        outputSchema: {
          type: 'object',
          properties: {
            team: typed ? { type: 'object', properties: { name: { type: 'string' } } } : {},
          },
        },
      },
    ])
    expect((await restored.shell('work get-team --help')).stdoutText).toContain('--team-id')
    const limited = await restored.session('limited')
    expect(await limited.tools.search('GetTeam')).toEqual([])
    expect(limited.tools.mcp.has('mcp__tracker__get_team')).toBe(false)
    expect((await limited.shell('work get-team --team-id one')).exitCode).not.toBe(0)
  } finally {
    await restored.close()
  }
})

it.each([
  { override: undefined, expected: { type: 'integer' } },
  {
    override: { ...CONFIG, schema_sdl: 'type Query { score: String! }' },
    expected: { type: 'string' },
  },
  { override: CONFIG, expected: {} },
])(
  'keeps a direct source schema unless config is replaced: $expected',
  async ({ override, expected }) => {
    const source = buildSource('query Scores { score }', 'type Query { score: Int! }')
    const ws = new Workspace({})
    let state
    try {
      ws.registerCli('tracker', buildCli(source), CONFIG)
      const [original] = await ws.tools.search('Scores')
      expect(original?.outputSchema).toEqual({
        type: 'object',
        properties: { score: { type: 'integer' } },
      })
      state = await toStateDict(ws)
    } finally {
      await ws.close()
    }
    const restored = await Workspace.fromState(state, {}, {}, override ? { tracker: override } : {})
    try {
      const [hit] = await restored.tools.search('Scores')
      expect(hit?.outputSchema).toEqual({ type: 'object', properties: { score: expected } })
    } finally {
      await restored.close()
    }
  },
)

it('copies a direct source schema without a CLI', async () => {
  const ws = new Workspace(
    {},
    {
      tools: {
        tracker: {
          spec: buildSource('query Scores { score }', 'type Query { score: Int! }'),
          config: CONFIG,
          interfaces: { alias: 'tracker', shell: false, mcp: true, codeMode: true },
        },
      },
    },
  )
  try {
    const copy = await ws.copy()
    try {
      const [hit] = await copy.tools.search('Scores')
      expect(hit).not.toHaveProperty('cli')
      expect(hit?.outputSchema).toEqual({
        type: 'object',
        properties: { score: { type: 'integer' } },
      })
    } finally {
      await copy.close()
    }
  } finally {
    await ws.close()
  }
})

it('refuses an ambiguous GraphQL schema in a snapshot', async () => {
  const ws = new Workspace({})
  let state
  try {
    const source = buildSource('query Scores { score }', 'type Query { score: Int! }')
    ws.registerCli('tracker', buildCli(source), CONFIG)
    state = await toStateDict(ws)
  } finally {
    await ws.close()
  }
  const entry = state.tools?.[0]
  if (!entry?.config) throw new Error('missing GraphQL tool')
  entry.config.schemaSdl = 'type Query { score: String! }'
  await expect(Workspace.fromState(state)).rejects.toThrow('duplicate GraphQL schema_sdl')
})

it('requires a document and usable options', async () => {
  expect(() => {
    registerCliSpec(buildCli(buildSource(DOCUMENT)))
  }).toThrow('reserved')
  expect(() => cliSpecFor('graphql')).toThrow('source.graphql')
  const document = 'query Clash($help: Int) { items(limit: $help) }'
  const ws = new Workspace({})
  try {
    await expect(
      ws.addTools({ work: { source: { graphql: document }, config: CONFIG } }),
    ).rejects.toThrow(GraphQLSpecError)
    expect(await ws.tools.list()).toEqual([])
  } finally {
    await ws.close()
  }
})

it('installs GraphQL as its own source and supports MCP only', async () => {
  const ws = new Workspace({})
  try {
    await expect(ws.addTools({ bad: { source: { cli: 'graphql' } } })).rejects.toThrow(
      'source.graphql',
    )
    await ws.addTools({
      work: {
        source: { graphql: DOCUMENT },
        config: CONFIG,
        interfaces: { cli: false, mcp: true, code_mode: false },
      },
    })
    expect(await ws.tools.search('GetTeam', { code_mode: true })).toEqual([])
    const [hit] = await ws.tools.search('GetTeam')
    expect(hit).not.toHaveProperty('cli')
    expect(hit?.mcp).toBe('mcp__work__get_team')
    expect((await ws.shell('work get-team --help')).exitCode).toBe(127)
  } finally {
    await ws.close()
  }
})

it.each(['schema_sdl', 'schemaSdl'])('requires a public %s before binding a connection', (key) => {
  expect(() =>
    loadWorkspaceConfig({
      mounts: {},
      tools: {
        work: {
          connection: 'tracker',
          source: { graphql: DOCUMENT },
          config: { [key]: { from: 'env', key: 'SECRET' } },
        },
      },
    }),
  ).toThrow('schema_sdl must be public')
})

it('rejects conflicting schema spellings even for a shell-disabled query', async () => {
  const ws = new Workspace({})
  try {
    await expect(
      ws.addTools({
        work: {
          interfaces: { cli: false },
          source: { graphql: 'query Scores { score }' },
          config: {
            ...CONFIG,
            schema_sdl: 'type Query { score: Int }',
            schemaSdl: 'type Query { score: String }',
          },
        },
      }),
    ).rejects.toThrow(/schema/i)
    expect(await ws.tools.list()).toEqual([])
  } finally {
    await ws.close()
  }
})
