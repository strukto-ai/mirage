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

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GraphQLClient } from '../../../core/graphql/client.ts'
import { GraphQLConfig } from '../../../core/graphql/config.ts'
import { buildSource } from '../../../core/graphql/spec.ts'
import { GraphQLRequestError } from '../../../core/graphql/errors.ts'
import type { GraphQLAnswer } from '../../../core/graphql/types.ts'
import type { CommandContext } from '../../../policy/types.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import { type JsonValue, PathSpec } from '../../../types.ts'
import { parseConfigWithSchema } from '../../../vfs/secrets.ts'
import { callOperation } from './call.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { type FakeGraphQL, servedGraphQL } from '../../../../tests/fixtures/graphql_server.ts'

const DOCUMENT =
  'query Viewer { viewer { id } } ' +
  'query ListTeams($first: Int! = 5, $teamIds: [ID], $filter: Filter, $active: Boolean) { ' +
  'teams(first: $first, ids: $teamIds, filter: $filter, active: $active) { nodes { id } } }'
/** Nothing listens there, so no endpoint describes its schema. */
const CONFIG = { base_url: 'http://127.0.0.1:9/graphql' }
const TOOLS = {
  work: { source: { graphql: DOCUMENT }, config: CONFIG, interfaces: { mcp: true } },
}

/** What a call answers when nothing goes wrong. */
function answered(data: Record<string, JsonValue>): GraphQLAnswer {
  return { data, errors: null }
}

/** The operation and variables each call sent. */
function sent(execute: { mock: { calls: Parameters<GraphQLClient['execute']>[] } }): unknown[] {
  return execute.mock.calls.map(([operation, args]) => [operation.operationId, args])
}

afterEach(() => {
  vi.restoreAllMocks()
})

it('keeps the document fixed and passes typed variables across interfaces', async () => {
  const execute = vi
    .spyOn(GraphQLClient.prototype, 'execute')
    .mockResolvedValue(answered({ teams: { nodes: [] } }))
  const ws = new Workspace({})
  try {
    await ws.addTools(TOOLS)
    const result = await ws.shell(
      'work list-teams --team-ids a --team-ids b --no-active --filter \'{"name":null}\'',
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdoutText).toBe('{"teams":{"nodes":[]}}\n')
    expect(sent(execute)).toEqual([
      ['ListTeams', { teamIds: ['a', 'b'], active: false, filter: { name: null } }],
    ])
    const name = 'mcp__work__list_teams'
    expect((await ws.tools.call(name, { first: 2 })).isError).toBeFalsy()
    expect(sent(execute)[1]).toEqual(['ListTeams', { first: 2 }])
    expect((await ws.tools.call(name, { first: null })).isError).toBe(true)
    expect(execute).toHaveBeenCalledTimes(2)
    for (const variables of [{ teamIds: null, active: null }, { teamIds: ['a', 123, null] }]) {
      expect((await ws.tools.call(name, variables)).isError).toBeFalsy()
      expect(sent(execute).at(-1)).toEqual(['ListTeams', variables])
    }
    expect(execute).toHaveBeenCalledTimes(4)
  } finally {
    await ws.close()
  }
})

it('accepts string and integer IDs and keeps shell IDs as text', async () => {
  const document = 'query Team($id: ID!) { team(id: $id) { name } }'
  const execute = vi
    .spyOn(GraphQLClient.prototype, 'execute')
    .mockResolvedValue(answered({ team: { name: 'Work' } }))
  const ws = new Workspace({})
  try {
    await ws.addTools({ work: { ...TOOLS.work, source: { graphql: document } } })
    const name = 'mcp__work__team'
    for (const id of ['007', 123]) {
      expect((await ws.tools.call(name, { id })).isError).toBeFalsy()
      expect(sent(execute).at(-1)).toEqual(['Team', { id }])
    }
    expect((await ws.shell('work team --id 007')).exitCode).toBe(0)
    expect(sent(execute).at(-1)).toEqual(['Team', { id: '007' }])
    for (const id of [1.5, true, null]) {
      expect((await ws.tools.call(name, { id })).isError).toBe(true)
    }
    expect(execute).toHaveBeenCalledTimes(3)
  } finally {
    await ws.close()
  }
})

it('distinguishes null from boolean switches in policy facts', async () => {
  const execute = vi
    .spyOn(GraphQLClient.prototype, 'execute')
    .mockResolvedValue(answered({ teams: { nodes: [] } }))
  const calls: CommandContext[] = []
  const ws = new Workspace(
    {},
    {
      policies: [
        {
          preCommand(ctx) {
            calls.push(ctx)
            const flags = ctx.read?.flags ?? []
            return flags.some((flag) => flag.name === '--active' && flag.values[0] === 'null')
              ? { kind: 'deny', reason: 'null is disabled' }
              : null
          },
        },
      ],
    },
  )
  try {
    await ws.addTools(TOOLS)
    const name = 'mcp__work__list_teams'
    for (const args of [{}, { active: true }, { active: false }]) {
      expect((await ws.tools.call(name, args)).isError).toBeFalsy()
    }
    expect((await ws.tools.call(name, { first: 2, active: null })).isError).toBe(true)
    for (const call of calls) {
      expect(call.words?.map((word) => word.text)).toEqual(call.tokens)
    }
    expect(calls.at(-1)?.tokens?.at(-1)).toBe('--active=null')
    expect(calls.map((call) => call.read?.flags)).toEqual([
      [],
      [{ name: '--active', values: [] }],
      [{ name: '--no-active', values: [] }],
      [
        { name: '--first', values: ['2'] },
        { name: '--active', values: ['null'] },
      ],
    ])
    expect(execute).toHaveBeenCalledTimes(3)
  } finally {
    await ws.close()
  }
})

it('executes queries without a CLI and expires old handles on removal', async () => {
  const document = 'query Items($help: String = "default") { items(help: $help) }'
  const tools = {
    work: { source: { graphql: document }, interfaces: { cli: false, mcp: true }, config: CONFIG },
  }
  const execute = vi
    .spyOn(GraphQLClient.prototype, 'execute')
    .mockResolvedValue(answered({ items: [] }))
  const ws = new Workspace({})
  try {
    await ws.addTools(tools)
    expect(ws.clis().size).toBe(0)
    const operation = ws.tools.mcp.get('mcp__work__items')
    if (!operation) throw new Error('expected the Items query')
    for (const variables of [{}, { help: null }, { help: '$(echo literal)' }]) {
      const result = await operation.execute(variables)
      expect(result.mcp?.structuredContent).toEqual({ items: [] })
      expect(sent(execute).at(-1)).toEqual(['Items', variables])
    }
    await ws.removeTool('work')
    await ws.addTools(tools)
    expect((await operation.execute({})).isError).toBe(true)
    expect(execute).toHaveBeenCalledTimes(3)
  } finally {
    await ws.close()
  }
})

it('refuses invalid inputs and denied commands before service access', async () => {
  const execute = vi.spyOn(GraphQLClient.prototype, 'execute').mockResolvedValue(answered({}))
  const ws = new Workspace({})
  try {
    await ws.addTools(TOOLS)
    for (const flags of ['--filter bad', '--query other', '--first bad']) {
      expect((await ws.shell('work list-teams ' + flags)).exitCode).toBe(2)
    }
    const limited = await ws.session('limited', {
      profile: SessionProfile({ commands: { work: 'deny' } }),
    })
    expect((await limited.shell('work viewer')).exitCode).not.toBe(0)
    expect(execute).not.toHaveBeenCalled()
  } finally {
    await ws.close()
  }
})

it('says why a request failed', async () => {
  const execute = vi
    .spyOn(GraphQLClient.prototype, 'execute')
    .mockRejectedValue(new GraphQLRequestError('HTTP 403: no access'))
  const ws = new Workspace({})
  try {
    await ws.addTools(TOOLS)
    const result = await ws.shell('work viewer')
    expect(sent(execute)).toEqual([['Viewer', {}]])
    expect(result.exitCode).toBe(1)
    expect(result.stdoutText).toBe('')
    expect(result.stderrText).toBe('viewer: HTTP 403: no access\n')
    const direct = await ws.tools.call('mcp__work__viewer', {})
    expect(direct.isError).toBe(true)
    expect(direct.content[0]?.text).toBe('viewer: HTTP 403: no access')
  } finally {
    await ws.close()
  }
})

describe('against an API', () => {
  let api: FakeGraphQL
  let ws: Workspace

  beforeAll(async () => {
    api = await servedGraphQL()
    ws = new Workspace({})
    await ws.addTools({
      work: {
        source: { graphql: `${api.url}/graphql` },
        interfaces: { mcp: true, code_mode: true },
      },
    })
  })
  afterAll(async () => {
    await ws.close()
    await api.close()
  })

  it('runs every query and mutation the API has', async () => {
    const help = (await ws.shell('work --help')).stdoutText
    for (const name of ['issues', 'issue', 'version', 'create-issue']) expect(help).toContain(name)
    const found = await ws.shell('work issues --filter \'{"title":"Crash"}\' --first 1')
    expect(JSON.parse(found.stdoutText)).toEqual({
      issues: {
        nodes: [{ id: 'i1', title: 'Crash on start', state: 'OPEN' }],
        pageInfo: { hasNextPage: true },
      },
    })
    const chosen = await ws.tools.call('mcp__work__issue', {
      id: 'i2',
      select: 'title parent { id }',
    })
    expect(chosen.mcp?.structuredContent).toEqual({
      issue: { title: 'Slow search', parent: { id: 'i1' } },
    })
    const made = await ws.tools.call('mcp__work__create_issue', { input: { title: 'New' } })
    expect(made.mcp?.structuredContent).toEqual({
      createIssue: { success: true, issue: { id: 'i4', title: 'New', state: 'OPEN' } },
    })
    expect((await ws.shell('work version')).stdoutText).toBe('{"version":"7"}\n')
  })

  it('says what its tools do to the API', () => {
    const annotations = ['issues', 'create_issue'].map(
      (name) => ws.tools.mcp.get(`mcp__work__${name}`)?.definition?.annotations,
    )
    expect(annotations).toEqual([
      { title: 'Find issues', readOnlyHint: true },
      { title: 'Create an issue', destructiveHint: true },
    ])
  })

  it('gives the data beside what went wrong, and fails', async () => {
    const said = 'GraphQL errors: [{"message":"no issue gone","path":["issue"]}]'
    const result = await ws.shell('work issue --id gone')
    expect(result.exitCode).toBe(1)
    expect(result.stdoutText).toBe('{"issue":null}\n')
    expect(result.stderrText).toBe(`issue: ${said}\n`)
    const direct = await ws.tools.call('mcp__work__issue', { id: 'gone' })
    expect(direct.isError).toBe(true)
    expect(direct.mcp).toMatchObject({
      content: [
        { type: 'text', text: '{"issue":null}' },
        { type: 'text', text: said },
      ],
      structuredContent: { issue: null },
      isError: true,
    })
  })

  it('refuses inputs the schema does not take before it sends them', async () => {
    const sentBefore = api.requests.length
    for (const input of [{ input: {} }, { input: { title: 'a', state: 'GONE' } }, {}]) {
      expect((await ws.tools.call('mcp__work__create_issue', input)).isError).toBe(true)
    }
    const broken = await ws.shell("work issues --select 'nodes {'")
    expect(broken.exitCode).toBe(1)
    expect(broken.stderrText).toBe('issues: select: Syntax Error: Expected Name, found "}".\n')
    expect(api.requests).toHaveLength(sentBefore)
  })
})

it('propagates cancellation before and during a query', async () => {
  const account = new GraphQLClient(parseConfigWithSchema(GraphQLConfig, CONFIG))
  const reason = new DOMException('cancelled', 'AbortError')
  const controller = new AbortController()
  const execute = vi.spyOn(account, 'execute').mockImplementation(() => {
    controller.abort(reason)
    return Promise.reject(reason)
  })
  const [viewer] = buildSource(DOCUMENT).operations
  if (!viewer) throw new Error('expected the Viewer query')
  const run = () =>
    callOperation(viewer, [], account, [], [], {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      signal: controller.signal,
    })
  await expect(run()).rejects.toBe(reason)
  await expect(run()).rejects.toBe(reason)
  expect(execute).toHaveBeenCalledTimes(1)
})
