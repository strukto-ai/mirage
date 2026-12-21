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

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { LinearAccessor } from '../../../accessor/linear.ts'
import type { FileStat } from '../../../types.ts'
import { ContentType, FileType, PathSpec } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { LinearVFS } from '../../../vfs/linear/linear.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { LinearAccount } from '../../../../tests/core/linear/account.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { Slot } from '../../hierarchy/scope.ts'
import { jsonBytes } from '../../render/json.ts'
import { normalizeIssue, normalizeTeam } from '../normalize.ts'
import { TEAM_ISSUES_QUERY, TEAM_LIST_QUERY } from '../queries.ts'
import { detectScope } from '../scope.ts'
import { stat } from './stat.ts'

let origin = ''
let linear: LinearAccount

beforeAll(async () => {
  origin = await serve('linear')
})

beforeEach(async () => {
  linear = new LinearAccount(origin)
  await linear.reset()
})

afterEach(async () => {
  await linear.close()
})

function spec(virtual: string, prefix = ''): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, prefix) })
}

describe('linear stat', () => {
  it('stats the root and teams without a call', async () => {
    const accessor = linear.accessor()
    expect((await stat(accessor, spec('/'))).type).toBe(FileType.DIRECTORY)
    expect((await stat(accessor, spec('/teams'))).type).toBe(FileType.DIRECTORY)
    expect(await linear.asked()).toEqual([])
  })

  it('is ENOENT for a path no shape names', async () => {
    await expect(stat(linear.accessor(), spec('/nonexistent/path'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})

const ISSUE_DIR = '/teams/ENG__Engineering__TEAM1/issues/ENG-1__ISSUE1'

function mounted(accessor: LinearAccessor): Workspace {
  const vfs = Object.assign(new LinearVFS(linear.config()), { accessor })
  return new Workspace({ '/linear/': vfs })
}

async function statAt(path: string): Promise<FileStat> {
  return (await mounted(linear.accessor()).dispatch('stat', '/linear' + path)) as FileStat
}

type Row = Record<string, unknown>

async function listed(query: string, path: string[]): Promise<Row> {
  let found: unknown = await linear.ask(query, { teamId: 'TEAM1', first: 50 })
  for (const key of path) found = (found as Row)[key]
  return (found as { nodes: Row[] }).nodes[0] ?? {}
}

// Every node below the mount, keyed by its path below it.
async function walkNodes(ws: Workspace): Promise<[string, FileStat][]> {
  const stack = ['/linear']
  const nodes: [string, FileStat][] = []
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) break
    for (const child of (await ws.dispatch('readdir', current)) as string[]) {
      const s = (await ws.dispatch('stat', child)) as FileStat
      if (s.type === FileType.DIRECTORY) stack.push(child)
      nodes.push([child.slice('/linear'.length), s])
    }
  }
  return nodes
}

describe('linear stat of a listed row', () => {
  it('answers a team with its id and time', async () => {
    const s = await statAt('/teams/ENG__Engineering__TEAM1')
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(s.extra.team_id).toBe('TEAM1')
    expect(s.modified).toBe('2026-04-05T00:00:00Z')
  })

  it('answers an issue directory with its id and time', async () => {
    const s = await statAt(ISSUE_DIR)
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(s.extra.issue_id).toBe('ISSUE1')
    expect(s.modified).toBe('2026-04-03T00:00:00Z')
  })

  it('reports the rendered size of issue.json', async () => {
    const s = await statAt(ISSUE_DIR + '/issue.json')
    expect(s.content).toBe(ContentType.JSON)
    const issue = await listed(TEAM_ISSUES_QUERY, ['team', 'issues'])
    expect(s.size).toBe(jsonBytes(normalizeIssue(issue)).length)
    expect(s.modified).toBe('2026-04-03T00:00:00Z')
    expect(s.extra.issue_id).toBe('ISSUE1')
  })

  it('times comments.jsonl by its newest comment', async () => {
    const s = await statAt(ISSUE_DIR + '/comments.jsonl')
    expect(s.content).toBe(ContentType.TEXT)
    expect(s.modified).toBe('2026-04-03T12:00:00Z')
  })

  it('reports the rendered size of team.json', async () => {
    // The team-dir listing computes team.json's size from the team object
    // the find already fetched, so stat answers the rendered byte length.
    const s = await statAt('/teams/ENG__Engineering__TEAM1/team.json')
    expect(s.content).toBe(ContentType.JSON)
    const team = await listed(TEAM_LIST_QUERY, ['teams'])
    expect(s.size).toBe(jsonBytes(normalizeTeam(team)).length)
    expect(s.modified).toBe('2026-04-05T00:00:00Z')
    expect(s.extra.team_id).toBe('TEAM1')
  })
})

describe('linear size push-down', () => {
  it('stat size equals the read byte length for every file in the tree', async () => {
    // The fskit invariant: whatever size stat reports at lookup must equal
    // the byte length a read delivers, for every file in the tree.
    const ws = mounted(linear.accessor())
    const files = (await walkNodes(ws)).filter(([, s]) => s.type !== FileType.DIRECTORY)
    // Engineering's team.json, member, two issues' two files each, project,
    // cycle and document; Finance's team.json, member and one issue's two.
    expect(files.length).toBe(13)
    // Sizing never refetches an issue: the issues listing already carries the
    // payloads, so walking the whole tree costs no per-file issue fetch.
    expect(await linear.count('Issue')).toBe(0)
    for (const [child, s] of files) {
      const body = (await ws.dispatch('read', '/linear' + child)) as Uint8Array
      expect(s.size, child).toBe(body.length)
    }
  })
})

// Mirrors python's test_stat_extra_names_the_id_the_path_carries: every
// id-addressed node's stat carries its id under the key its path slot names
// (team_id, member_id, issue_id, ...). The member kind wrote `user_id` while
// its slot and trello's member say `member_id`.
describe('linear stat extra', () => {
  it('names the id the path carries', async () => {
    const nodes = await walkNodes(mounted(linear.accessor()))
    expect(nodes.some(([path]) => path.includes('/members/'))).toBe(true)
    for (const [path, s] of nodes) {
      const match = detectScope(spec(path))
      const segments = match.scope?.segments ?? []
      const last = segments[segments.length - 1]
      if (typeof last === 'string' && s.type === FileType.DIRECTORY) continue
      const idKeys = segments.flatMap((seg) =>
        seg instanceof Slot && seg.idKey !== null ? [seg.idKey] : [],
      )
      const idKey = idKeys[idKeys.length - 1] ?? ''
      expect(s.extra[idKey], path).toBe(match.slots[idKey])
    }
  })
})
