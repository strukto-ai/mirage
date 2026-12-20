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
import { GraphQLRequestError } from '../../../core/graphql/errors.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { graphqlCli } from './index.ts'

const DOCUMENT =
  'query Viewer { viewer { id } } ' +
  'query ListTeams($first: Int! = 5, $teamIds: [ID!], $filter: Filter, $active: Boolean) { ' +
  'teams(first: $first, ids: $teamIds, filter: $filter, active: $active) { nodes { id } } }'
const CONFIG = { base_url: 'https://example.invalid/graphql' }

afterEach(() => {
  vi.restoreAllMocks()
})

it('keeps the document fixed and passes typed variables across interfaces', async () => {
  const execute = vi
    .spyOn(GraphQLAccessor.prototype, 'execute')
    .mockResolvedValue({ teams: { nodes: [] } })
  const ws = new Workspace({})
  try {
    ws.registerCli('work', graphqlCli(DOCUMENT), CONFIG, { mcp: true })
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
    expect((await ws.tools.call(name, { teamIds: ['a', null] })).isError).toBe(true)
    expect(execute).toHaveBeenCalledTimes(2)
  } finally {
    await ws.close()
  }
})

it('refuses invalid inputs and denied commands before service access', async () => {
  const execute = vi.spyOn(GraphQLAccessor.prototype, 'execute').mockResolvedValue({})
  const ws = new Workspace({})
  try {
    ws.registerCli('work', graphqlCli(DOCUMENT), CONFIG, { mcp: true })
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
    ws.registerCli('work', graphqlCli(DOCUMENT), CONFIG)
    const result = await ws.shell('work viewer')
    expect(execute.mock.calls[0]?.slice(0, 3)).toEqual([DOCUMENT, 'Viewer', {}])
    expect(result.exitCode).toBe(1)
    expect(result.stdoutText).toBe('')
    expect(result.stderrText).toBe('viewer: GraphQL response contains errors\n')
  } finally {
    await ws.close()
  }
})
