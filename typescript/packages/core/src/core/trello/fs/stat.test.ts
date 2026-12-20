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

import { ContentType, FileType, PathSpec, type FileStat } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { TrelloVFS } from '../../../vfs/trello/trello.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { TrelloAccount, WORKSPACES } from '../../../../tests/core/trello/account.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { jsonBytes } from '../../render/json.ts'
import { normalizeCard, normalizeWorkspace } from '../normalize.ts'
import { stat } from './stat.ts'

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

// `path`'s stat through a mount at /mnt/trello, which lists its parent to
// hand the backend the row there.
async function statAt(path: string): Promise<FileStat> {
  const vfs = Object.assign(new TrelloVFS(trello.config()), { accessor: trello.accessor() })
  return (await new Workspace({ '/mnt/trello/': vfs }).dispatch('stat', path)) as FileStat
}

describe('trello stat virtual roots', () => {
  it('returns directory for /', async () => {
    const s = await stat(trello.accessor(), spec('/mnt/trello', '/mnt/trello'))
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(await trello.run.requests()).toEqual([])
  })

  it('returns directory for /workspaces', async () => {
    const s = await stat(trello.accessor(), spec('/mnt/trello/workspaces', '/mnt/trello'))
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(s.name).toBe('workspaces')
    expect(await trello.run.requests()).toEqual([])
  })
})

describe('trello stat workspace nodes', () => {
  it('returns directory for a listed workspace', async () => {
    const s = await statAt('/mnt/trello/workspaces/Acme__w1')
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(s.name).toBe('Acme__w1')
    expect(s.extra.workspace_id).toBe('w1')
  })

  it('returns json for workspace.json', async () => {
    const s = await statAt('/mnt/trello/workspaces/Acme__w1/workspace.json')
    expect(s.content).toBe(ContentType.JSON)
    expect(s.name).toBe('workspace.json')
    const workspace = await trello.workspace('w1')
    expect(s.size).toBe(jsonBytes(normalizeWorkspace(workspace)).byteLength)
    expect(s.extra.workspace_id).toBe('w1')
  })

  it('returns directory for boards (level 3)', async () => {
    const s = await statAt('/mnt/trello/workspaces/Acme__w1/boards')
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(s.name).toBe('boards')
  })

  it('returns a listed board with its id and time', async () => {
    const s = await statAt('/mnt/trello/workspaces/Acme__w1/boards/Roadmap__b1')
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(s.extra.board_id).toBe('b1')
    expect(s.modified).toBe('2026-04-05T00:00:00.000Z')
  })

  it('returns directory for labels/lists/members (level 5)', async () => {
    const boardDir = '/mnt/trello/workspaces/Acme__w1/boards/Roadmap__b1'
    for (const leaf of ['members', 'labels', 'lists']) {
      const s = await statAt(`${boardDir}/${leaf}`)
      expect(s.type).toBe(FileType.DIRECTORY)
    }
  })
})

describe('trello stat card leaves', () => {
  it('returns json for card.json and text for comments.jsonl', async () => {
    const cardDir =
      '/mnt/trello/workspaces/Acme__w1/boards/Roadmap__b1/lists/Doing__l1/cards/fix_bug__c1'
    const cardJson = await statAt(`${cardDir}/card.json`)
    expect(cardJson.content).toBe(ContentType.JSON)
    expect(cardJson.name).toBe('card.json')
    expect(cardJson.size).toBe(jsonBytes(normalizeCard(await trello.card('c1'))).byteLength)

    const comments = await statAt(`${cardDir}/comments.jsonl`)
    expect(comments.content).toBe(ContentType.TEXT)
    expect(comments.name).toBe('comments.jsonl')
    expect(comments.size).toBeNull()
  })
})

describe('trello stat unknown path', () => {
  it('throws ENOENT', async () => {
    await expect(
      stat(trello.accessor(), spec('/mnt/trello/nope', '/mnt/trello')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('throws ENOENT for an id-less dirname without touching the API', async () => {
    // Every dynamic level is `label__id`; a segment with no id cannot
    // name anything, so the classifier refuses it before any call.
    await expect(
      stat(trello.accessor(), spec('/mnt/trello/workspaces/w1/boards', '/mnt/trello')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await trello.run.requests()).toEqual([])
  })
})

describe('trello stat parent-listing failures', () => {
  it('propagates a backend failure instead of reporting ENOENT', async () => {
    await trello.run.answerNext('GET', WORKSPACES, 401, new TextEncoder().encode('invalid key'))
    await expect(statAt('/mnt/trello/workspaces/Acme__w1/workspace.json')).rejects.toMatchObject({
      status: 401,
    })
  })

  it('still reports ENOENT when the parent is genuinely missing', async () => {
    await expect(statAt('/mnt/trello/workspaces/Ghost__w9/workspace.json')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
