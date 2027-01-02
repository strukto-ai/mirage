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
import { schemaFromSdl } from '../../../core/graphql/schema.ts'
import { buildSource } from '../../../core/graphql/spec.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import { toStateDict } from '../../../workspace/snapshot/state.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { cliSpecFor, registerCliSpec } from '../specs.ts'
import { buildCli } from './index.ts'

const DOCUMENT = 'query GetTeam($teamId: ID!) { team(id: $teamId) { name } }'
/** Nothing listens there, so no endpoint describes its schema. */
const CONFIG = { base_url: 'http://127.0.0.1:9/graphql' }

it.each([false, true])('restores alias and policy (typed: %s)', async (typed) => {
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
  const entry = state.tools[0]
  expect(entry?.config).toEqual({ ...CONFIG, ...(typed ? { schema_sdl: schema } : {}) })
  expect(entry?.graphql).toMatchObject({
    document: DOCUMENT,
    operations: [{ name: 'get-team', operation_id: 'GetTeam', selection: null, write: false }],
  })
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

it('keeps the types a source was built with, whatever config replaces its own', async () => {
  const schema = schemaFromSdl('type Query { score: Int! }')
  const source = buildSource('query Scores { score }', schema)
  const ws = new Workspace({})
  let state
  try {
    ws.registerCli('tracker', buildCli(source), CONFIG)
    state = await toStateDict(ws)
  } finally {
    await ws.close()
  }
  const replaced = { ...CONFIG, schema_sdl: 'type Query { score: String! }' }
  for (const configs of [{}, { tracker: replaced }]) {
    const restored = await Workspace.fromState(state, {}, {}, configs)
    try {
      const [hit] = await restored.tools.search('Scores')
      expect(hit?.outputSchema).toEqual({
        type: 'object',
        properties: { score: { type: 'integer' } },
      })
    } finally {
      await restored.close()
    }
  }
})

it('copies a direct source schema without a CLI', async () => {
  const ws = new Workspace(
    {},
    {
      tools: {
        tracker: {
          spec: buildSource('query Scores { score }', schemaFromSdl('type Query { score: Int! }')),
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

it('marks the commands that write', () => {
  const { handlers } = buildCli(buildSource('query Team { team } mutation AddTeam { add }'))
  expect(Object.entries(handlers).map(([name, { write }]) => [name, write])).toEqual([
    ['team', false],
    ['add-team', true],
  ])
})
