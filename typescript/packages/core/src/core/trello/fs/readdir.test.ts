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

import type { TrelloAccessor } from '../../../accessor/trello.ts'
import { PathSpec, type FileStat } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { TrelloVFS } from '../../../vfs/trello/trello.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import {
  BOARD,
  BOARDS,
  CARDS,
  LISTS,
  TrelloAccount,
  WORKSPACES,
} from '../../../../tests/core/trello/account.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { rowsOf } from '../../hierarchy/probe.ts'
import { jsonBytes } from '../../render/json.ts'
import { normalizeWorkspace } from '../normalize.ts'
import { readdir } from './readdir.ts'
import { boardInScope, filteredBoards, filteredWorkspaces } from '../scope.ts'

const ROOT = '/mnt/trello'
const ACME = `${ROOT}/workspaces/Acme__w1`
const ROADMAP = `${ACME}/boards/Roadmap__b1`
const DOING = `${ROADMAP}/lists/Doing__l1`

let origin = ''
let trello: TrelloAccount

beforeAll(async () => {
  origin = await serve('trello')
})

beforeEach(async () => {
  trello = new TrelloAccount(origin)
  await trello.reset()
})

afterEach(async () => {
  await trello.close()
})

function spec(virtual: string, prefix = ''): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, prefix) })
}

// The account behind a mount at /mnt/trello, which lists each directory's
// parent to hand an entry lister the row it needs.
function mounted(accessor: TrelloAccessor): Workspace {
  const vfs = Object.assign(new TrelloVFS(trello.config()), { accessor })
  return new Workspace({ '/mnt/trello/': vfs })
}

async function listedAt(accessor: TrelloAccessor, virtual: string): Promise<string[]> {
  return (await mounted(accessor).dispatch('readdir', virtual)) as string[]
}

describe('trello readdir root', () => {
  it('returns workspaces virtual root', async () => {
    const out = rowsOf(await readdir(trello.accessor(), spec(ROOT, ROOT)))
    expect(out.map((row) => row.name)).toEqual(['workspaces'])
    expect(await trello.run.requests()).toEqual([])
  })
})

describe('trello readdir /workspaces', () => {
  it('lists workspaces with their ids', async () => {
    const out = rowsOf(await readdir(trello.accessor(), spec(`${ROOT}/workspaces`, ROOT)))
    expect(out.map((row) => row.name)).toEqual(['Acme__w1', 'Beta__w2'])
    expect(out[0]?.extra.workspace_id).toBe('w1')
  })

  it('names a workspace without a display name by its name', async () => {
    await trello.run.changeRows('workspaces', { id: 'w2' }, { displayName: '' })
    const out = rowsOf(await readdir(trello.accessor(), spec(`${ROOT}/workspaces`, ROOT)))
    expect(out.map((row) => row.name)).toEqual(['Acme__w1', 'beta__w2'])
  })

  it('lists a workspace dir with a sized workspace.json', async () => {
    const out = await listedAt(trello.accessor(), ACME)
    expect(out).toEqual([`${ACME}/workspace.json`, `${ACME}/boards`])
    const row = (await mounted(trello.accessor()).dispatch(
      'stat',
      `${ACME}/workspace.json`,
    )) as FileStat
    const workspace = await trello.workspace('w1')
    expect(row.size).toBe(jsonBytes(normalizeWorkspace(workspace)).byteLength)
  })

  it('filters by workspaceId', async () => {
    const out = await listedAt(trello.accessor({ workspaceId: 'w2' }), `${ROOT}/workspaces`)
    expect(out).toEqual([`${ROOT}/workspaces/Beta__w2`])
  })
})

describe('trello readdir /workspaces/<ws>', () => {
  it('returns workspace.json + boards children', async () => {
    const out = await listedAt(trello.accessor(), ACME)
    expect(out).toEqual([`${ACME}/workspace.json`, `${ACME}/boards`])
  })
})

describe('trello readdir boards', () => {
  it('lists boards with auto-bootstrap of workspace parent', async () => {
    const out = await listedAt(trello.accessor(), `${ACME}/boards`)
    expect(out).toEqual([ROADMAP, `${ACME}/boards/Secret__b2`])
    const row = (await mounted(trello.accessor()).dispatch('stat', ROADMAP)) as FileStat
    expect(row.extra.board_id).toBe('b1')
    expect(row.modified).toBe('2026-04-05T00:00:00.000Z')
  })

  it('filters by boardIds', async () => {
    const out = await listedAt(trello.accessor({ boardIds: ['b1'] }), `${ACME}/boards`)
    expect(out).toEqual([ROADMAP])
  })
})

describe('trello readdir board children', () => {
  it('returns board.json + members + labels + lists', async () => {
    const out = await listedAt(trello.accessor(), ROADMAP)
    expect(out).toEqual([
      `${ROADMAP}/board.json`,
      `${ROADMAP}/members`,
      `${ROADMAP}/labels`,
      `${ROADMAP}/lists`,
    ])
  })
})

describe('trello readdir lists', () => {
  it('lists lists for a board', async () => {
    const out = await listedAt(trello.accessor(), `${ROADMAP}/lists`)
    expect(out).toEqual([DOING, `${ROADMAP}/lists/Done__l2`])
  })
})

describe('trello readdir cards', () => {
  it('lists cards under a list', async () => {
    const out = await listedAt(trello.accessor(), `${DOING}/cards`)
    expect(out).toEqual([
      `${DOING}/cards/fix_bug__c1`,
      `${DOING}/cards/Write_notes__c2`,
      `${DOING}/cards/Docs__c3`,
    ])
  })

  it('entering a card dir reuses the traversal listings', async () => {
    // The old find chain re-fetched every ancestor listing per card dir,
    // which made a recursive walk quadratic in listing payloads.
    const ws = mounted(trello.accessor())
    const listed = (await ws.dispatch('readdir', `${DOING}/cards`)) as string[]
    expect(listed).toHaveLength(3)
    for (const cardDir of listed) await ws.dispatch('readdir', cardDir)
    for (const route of [WORKSPACES, BOARDS, LISTS, CARDS]) {
      expect(await trello.count(route)).toBe(1)
    }
  })

  it('returns card.json + comments.jsonl under a card', async () => {
    const out = await listedAt(trello.accessor(), `${DOING}/cards/fix_bug__c1`)
    expect(out).toEqual([
      `${DOING}/cards/fix_bug__c1/card.json`,
      `${DOING}/cards/fix_bug__c1/comments.jsonl`,
    ])
  })
})

describe('trello readdir errors', () => {
  it('throws ENOENT for a workspace no listing carries', async () => {
    await expect(
      listedAt(trello.accessor(), `${ROOT}/workspaces/Ghost__w9/boards`),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('trello readdir unrecognized paths', () => {
  it('throws ENOENT rather than reporting an empty directory', async () => {
    // Returning [] made `ls` and `tree` report a bogus path as real-but-empty,
    // and left `rg` without a message.
    await expect(readdir(trello.accessor(), spec('/__nf_missing__'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('throws ENOENT for an unrecognized nested path', async () => {
    await expect(
      readdir(trello.accessor(), spec('/workspaces/w/nope/deeper')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

// Mirrors python's test_board_in_scope_* and
// test_filtered_boards_and_workspaces_apply_both_knobs.
describe('trello board scope', () => {
  it('admits every id on an unnarrowed mount without a call', async () => {
    expect(await boardInScope(trello.accessor(), 'b_any')).toBe(true)
    expect(await trello.count(BOARD)).toBe(0)
  })

  it('holds an id to boardIds without a call', async () => {
    const accessor = trello.accessor({ boardIds: ['b1'] })
    expect(await boardInScope(accessor, 'b1')).toBe(true)
    expect(await boardInScope(accessor, 'b3')).toBe(false)
    expect(await boardInScope(accessor, '')).toBe(false)
    expect(await trello.count(BOARD)).toBe(0)
  })

  it('holds an id to workspaceId', async () => {
    const accessor = trello.accessor({ workspaceId: 'w1' })
    expect(await boardInScope(accessor, 'b1')).toBe(true)
    expect(await boardInScope(accessor, 'b3')).toBe(false)
  })

  it('filters workspaces and boards by both knobs', async () => {
    const accessor = trello.accessor({ workspaceId: 'w1', boardIds: ['b1'] })
    expect((await filteredWorkspaces(accessor)).map((w) => w.id)).toEqual(['w1'])
    expect((await filteredBoards(accessor, 'w1')).map((b) => b.id)).toEqual(['b1'])
  })
})
