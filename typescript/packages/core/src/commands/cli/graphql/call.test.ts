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

import { afterEach, expect, it, vi } from 'vitest'
import { GraphQLAccessor } from '../../../accessor/graphql.ts'
import { GraphQLConfig } from '../../../core/graphql/config.ts'
import { buildSource } from '../../../core/graphql/spec.ts'
import { GraphQLRequestError } from '../../../core/graphql/errors.ts'
import type { CommandContext } from '../../../policy/types.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import { PathSpec } from '../../../types.ts'
import { parseConfigWithSchema } from '../../../vfs/secrets.ts'
import { callOperation } from './call.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'

const DOCUMENT =
  'query Viewer { viewer { id } } ' +
  'query ListTeams($first: Int! = 5, $teamIds: [ID], $filter: Filter, $active: Boolean) { ' +
  'teams(first: $first, ids: $teamIds, filter: $filter, active: $active) { nodes { id } } }'
const CONFIG = { base_url: 'https://example.invalid/graphql' }
const TOOLS = {
  work: { source: { graphql: DOCUMENT }, config: CONFIG, interfaces: { mcp: true } },
}

afterEach(() => {
  vi.restoreAllMocks()
})

it('keeps the document fixed and passes typed variables across interfaces', async () => {
  const execute = vi
    .spyOn(GraphQLAccessor.prototype, 'execute')
    .mockResolvedValue({ teams: { nodes: [] } })
  const ws = new Workspace({})
  try {
    await ws.addTools(TOOLS)
    const result = await ws.shell(
      'work list-teams --team-ids a --team-ids b --no-active --filter \'{"name":null}\'',
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdoutText).toBe('{"teams":{"nodes":[]}}\n')
    expect(execute.mock.calls[0]?.slice(0, 3)).toEqual([
      DOCUMENT,
      'ListTeams',
      { teamIds: ['a', 'b'], active: false, filter: { name: null } },
    ])
    const name = 'mcp__work__list_teams'
    expect((await ws.tools.call(name, { first: 2 })).isError).toBeFalsy()
    expect(execute.mock.calls[1]?.slice(0, 3)).toEqual([DOCUMENT, 'ListTeams', { first: 2 }])
    expect((await ws.tools.call(name, { first: null })).isError).toBe(true)
    expect(execute).toHaveBeenCalledTimes(2)
    for (const variables of [{ teamIds: null, active: null }, { teamIds: ['a', 123, null] }]) {
      expect((await ws.tools.call(name, variables)).isError).toBeFalsy()
      expect(execute.mock.lastCall?.slice(0, 3)).toEqual([DOCUMENT, 'ListTeams', variables])
    }
    expect(execute).toHaveBeenCalledTimes(4)
  } finally {
    await ws.close()
  }
})

it('accepts string and integer IDs and keeps shell IDs as text', async () => {
  const document = 'query Team($id: ID!) { team(id: $id) { name } }'
  const execute = vi
    .spyOn(GraphQLAccessor.prototype, 'execute')
    .mockResolvedValue({ team: { name: 'Work' } })
  const ws = new Workspace({})
  try {
    await ws.addTools({ work: { ...TOOLS.work, source: { graphql: document } } })
    const name = 'mcp__work__team'
    for (const id of ['007', 123]) {
      expect((await ws.tools.call(name, { id })).isError).toBeFalsy()
      expect(execute.mock.lastCall?.slice(0, 3)).toEqual([document, 'Team', { id }])
    }
    expect((await ws.shell('work team --id 007')).exitCode).toBe(0)
    expect(execute.mock.lastCall?.slice(0, 3)).toEqual([document, 'Team', { id: '007' }])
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
    .spyOn(GraphQLAccessor.prototype, 'execute')
    .mockResolvedValue({ teams: { nodes: [] } })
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
  const execute = vi.spyOn(GraphQLAccessor.prototype, 'execute').mockResolvedValue({ items: [] })
  const ws = new Workspace({})
  try {
    await ws.addTools(tools)
    expect(ws.clis().size).toBe(0)
    const operation = ws.tools.mcp.get('mcp__work__items')
    if (!operation) throw new Error('expected the Items query')
    for (const variables of [{}, { help: null }, { help: '$(echo literal)' }]) {
      const result = await operation.execute(variables)
      expect(result.mcp?.structuredContent).toEqual({ items: [] })
      expect(execute.mock.lastCall?.slice(0, 3)).toEqual([document, 'Items', variables])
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
  const execute = vi.spyOn(GraphQLAccessor.prototype, 'execute').mockResolvedValue({})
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

it('fails without partial output on a request error', async () => {
  const execute = vi
    .spyOn(GraphQLAccessor.prototype, 'execute')
    .mockRejectedValue(new GraphQLRequestError('GraphQL response contains errors'))
  const ws = new Workspace({})
  try {
    await ws.addTools(TOOLS)
    const result = await ws.shell('work viewer')
    expect(execute.mock.calls[0]?.slice(0, 3)).toEqual([DOCUMENT, 'Viewer', {}])
    expect(result.exitCode).toBe(1)
    expect(result.stdoutText).toBe('')
    expect(result.stderrText).toBe('viewer: GraphQL response contains errors\n')
    const direct = await ws.tools.call('mcp__work__viewer', {})
    expect(direct.isError).toBe(true)
    expect(direct.content[0]?.text).toBe('viewer: GraphQL response contains errors')
  } finally {
    await ws.close()
  }
})

it('propagates cancellation before and during a query', async () => {
  const account = new GraphQLAccessor(parseConfigWithSchema(GraphQLConfig, CONFIG))
  const reason = new DOMException('cancelled', 'AbortError')
  const controller = new AbortController()
  const execute = vi.spyOn(account, 'execute').mockImplementation(() => {
    controller.abort(reason)
    return Promise.reject(reason)
  })
  const [viewer] = buildSource(DOCUMENT).operations
  if (!viewer) throw new Error('expected the Viewer query')
  const run = () =>
    callOperation(DOCUMENT, viewer, [], account, [], [], {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      signal: controller.signal,
    })
  await expect(run()).rejects.toBe(reason)
  await expect(run()).rejects.toBe(reason)
  expect(execute).toHaveBeenCalledTimes(1)
})
