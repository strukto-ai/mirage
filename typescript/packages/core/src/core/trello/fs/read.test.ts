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
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { TrelloVFS } from '../../../vfs/trello/trello.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { BOARD, CARD, TrelloAccount } from '../../../../tests/core/trello/account.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { read } from './read.ts'

const FIX_BUG = '/workspaces/Acme__w1/boards/Roadmap__b1/lists/Doing__l1/cards/fix_bug__c1'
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

// The directory a read is under, as the mount hands its row: a read proves
// the file's directory exists through it before fetching by the ids in the
// path.
const DIR = new FileStat({ name: 'dir', type: FileType.DIRECTORY })

function mounted(accessor: TrelloAccessor): Workspace {
  const vfs = Object.assign(new TrelloVFS(trello.config()), { accessor })
  return new Workspace({ '/trello/': vfs })
}

function parsed(bytes: Uint8Array): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
}

describe('trello read', () => {
  it('reads workspace.json', async () => {
    const bytes = await read(
      trello.accessor(),
      spec('/workspaces/Acme__w1/workspace.json'),
      null,
      DIR,
    )
    expect(parsed(bytes)).toEqual({ workspace_id: 'w1', workspace_name: 'Acme' })
  })

  it('reads board.json', async () => {
    const bytes = await read(
      trello.accessor(),
      spec('/workspaces/Acme__w1/boards/Roadmap__b1/board.json'),
      null,
      DIR,
    )
    expect(parsed(bytes)).toMatchObject({ board_id: 'b1', board_name: 'Roadmap' })
  })

  it('reads card.json', async () => {
    const bytes = await read(trello.accessor(), spec(`${FIX_BUG}/card.json`), null, DIR)
    expect(parsed(bytes)).toMatchObject({ card_id: 'c1', card_name: 'fix bug' })
  })

  it('reads comments.jsonl sorted by date', async () => {
    // Trello answers a card's comments newest first.
    const bytes = await read(trello.accessor(), spec(`${FIX_BUG}/comments.jsonl`), null, DIR)
    const lines = new TextDecoder().decode(bytes).trim().split('\n')
    expect(lines.map((line) => (JSON.parse(line) as { text: string }).text)).toEqual([
      'First look',
      'This needs fixing',
    ])
  })

  it('throws ENOENT for unknown path', async () => {
    await expect(read(trello.accessor(), spec('/nonsense'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('throws ENOENT when workspace id missing', async () => {
    await expect(
      read(trello.accessor(), spec('/workspaces/Ghost__w9/workspace.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  // The listing drops a board `boardIds` leaves out, and the read used to go
  // straight to the id in the path: `cat` served a board `ls` and `stat` both
  // reported absent.
  it('refuses a board outside boardIds on every surface', async () => {
    const ws = mounted(trello.accessor({ boardIds: ['b1'] }))
    const secret = '/trello/workspaces/Acme__w1/boards/Secret__b2'
    for (const op of ['read', 'stat']) {
      await expect(ws.dispatch(op, `${secret}/board.json`)).rejects.toMatchObject({
        code: 'ENOENT',
      })
    }
    await expect(ws.dispatch('readdir', secret)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      ws.dispatch('read', `${secret}/lists/Todo__l9/cards/Payroll__c9/card.json`),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await trello.count(BOARD)).toBe(0)
    expect(await trello.count(CARD)).toBe(0)
    const scoped = (await ws.dispatch(
      'read',
      '/trello/workspaces/Acme__w1/boards/Roadmap__b1/board.json',
    )) as Uint8Array
    expect(parsed(scoped)).toMatchObject({ board_id: 'b1' })
  })

  it('refuses a workspace outside workspaceId', async () => {
    const ws = mounted(trello.accessor({ workspaceId: 'w1' }))
    await expect(
      ws.dispatch('read', '/trello/workspaces/Beta__w2/workspace.json'),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    const scoped = (await ws.dispatch(
      'read',
      '/trello/workspaces/Acme__w1/workspace.json',
    )) as Uint8Array
    expect(parsed(scoped)).toEqual({ workspace_id: 'w1', workspace_name: 'Acme' })
  })

  // `sanitizeName` kept a leading dot, so a board titled `.plan` rendered
  // `.plan__b1`: the kit drops a dot-led name from the listing and classifies
  // it as hidden, so the board was neither listed nor readable, with no error.
  it('lists and reads a board whose title is dot-led', async () => {
    await trello.run.changeRows('boards', { id: 'b1' }, { name: '.plan' })
    const ws = mounted(trello.accessor())
    const listed = (await ws.dispatch('readdir', '/trello/workspaces/Acme__w1/boards')) as string[]
    expect(listed).toEqual([
      '/trello/workspaces/Acme__w1/boards/plan__b1',
      '/trello/workspaces/Acme__w1/boards/Secret__b2',
    ])
    const boardJson = `${listed[0] ?? ''}/board.json`
    expect(((await ws.dispatch('stat', boardJson)) as FileStat).name).toBe('board.json')
    const bytes = (await ws.dispatch('read', boardJson)) as Uint8Array
    expect(parsed(bytes)).toMatchObject({ board_name: '.plan' })
  })

  it('resolves a prefixed mount path through the classifier', async () => {
    const bytes = await read(
      trello.accessor(),
      spec('/mnt/trello/workspaces/Acme__w1/workspace.json', '/mnt/trello'),
      null,
      DIR,
    )
    expect(parsed(bytes)).toEqual({ workspace_id: 'w1', workspace_name: 'Acme' })
  })
})
