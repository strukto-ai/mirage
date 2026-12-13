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

import type { TrelloAccessor } from '../../../../accessor/trello.ts'
import { materialize } from '../../../../io/types.ts'
import { PathSpec } from '../../../../types.ts'
import { KEY, TOKEN, TrelloAccount } from '../../../../../tests/core/trello/account.ts'
import { serve } from '../../../../../tests/fixtures/simworld_server.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import type { Files } from '../../../../workspace/files.ts'
import type { FlagValue } from '../../../spec/types.ts'
import type { CommandSpec } from '../../../spec/types.ts'
import type { CLIVerbFn } from '../../types.ts'
import { TRELLO } from './index.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

const CASES: readonly [string, Record<string, FlagValue>][] = [
  ['card create', { list_id: 'l1', name: 'card' }],
  ['card comment', { card_id: 'c1', text: 'hi' }],
  ['card comment-update', { card_id: 'c1', comment_id: 'm1', text: 'hi' }],
  ['card assign', { card_id: 'c1', member_id: 'u1' }],
  ['card label', { card_id: 'c1', label_id: 'g1' }],
  ['card unlabel', { card_id: 'c1', label_id: 'g1' }],
  ['card move', { card_id: 'c1', list_id: 'l2' }],
  ['card update', { card_id: 'c1', name: 'renamed' }],
]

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

function spec(path: string): CommandSpec {
  let node = TRELLO.spec
  for (const name of path.split(' ')) {
    const child = node.subcommands.find((c) => c.name === name)
    if (child === undefined) throw new Error(`no subcommand ${name}`)
    node = child
  }
  return node
}

function leaf(path: string): CLIVerbFn {
  const fn = TRELLO.handlers[path]?.fn
  if (fn === null || fn === undefined) throw new Error(`trello ${path} has no handler`)
  return fn
}

describe('trello card writes are classified as writes', () => {
  for (const [path] of CASES) {
    it(`${path} declares write`, () => {
      expect(TRELLO.handlers[path]?.write).toBe(true)
    })
  }
})

// Mirrors python's test_a_card_write_refuses_an_id_outside_the_scope: the
// write is addressed by id, so without the check an install narrowed to one
// board writes to any board the token can reach. Here c1 and l1 sit on
// Roadmap, outside an install narrowed to Ideas, and the fake sees no write.
describe('trello card writes hold the configured scope', () => {
  for (const [path, flags] of CASES) {
    it(`${path} refuses an id outside the scope`, async () => {
      const ctx = context({ flags, spec: spec(path) })
      const scoped = trello.accessor({ boardIds: ['b3'] })
      await expect(Promise.resolve(leaf(path)(scoped, [], [], ctx))).rejects.toThrow(
        / is outside the configured scope$/,
      )
      expect(await trello.writes()).toEqual([])
    })
  }
})

async function write(
  path: string,
  accessor: TrelloAccessor,
  flags: Record<string, FlagValue>,
  stdin: Uint8Array | null = null,
): Promise<Record<string, unknown>> {
  const result = await leaf(path)(accessor, [], [], context({ flags, spec: spec(path), stdin }))
  if (result === null) throw new Error(`trello ${path} returned nothing`)
  return JSON.parse(DEC.decode(await materialize(result[0]))) as Record<string, unknown>
}

describe('trello card writes reach the board', () => {
  it('create, move and comment land on the card', async () => {
    const accessor = trello.accessor()
    const card = await write(
      'card create',
      accessor,
      { list_id: 'l1', name: 'new' },
      ENC.encode('piped desc'),
    )
    expect([card.card_name, card.desc]).toEqual(['new', 'piped desc'])
    const cardId = card.card_id as string
    const moved = await write('card move', accessor, { card_id: cardId, list_id: 'l2' })
    expect(moved.list_id).toBe('l2')
    const comment = await write('card comment', accessor, { card_id: cardId, text: 'hi' })
    expect(comment.text).toBe('hi')
  })

  // Each write answers the card or comment as the service holds it after
  // the write, so c2 (no members, no labels) shows each change.
  it('assign, label, unlabel and comment-update reach the card', async () => {
    const accessor = trello.accessor()
    const assigned = await write('card assign', accessor, { card_id: 'c2', member_id: 'm2' })
    expect(assigned.member_ids).toEqual(['m2'])
    const labelled = await write('card label', accessor, { card_id: 'c2', label_id: 'lb1' })
    expect(labelled.label_ids).toEqual(['lb1'])
    const unlabelled = await write('card unlabel', accessor, { card_id: 'c2', label_id: 'lb1' })
    expect(unlabelled.label_ids).toEqual([])
    const edited = await write('card comment-update', accessor, {
      card_id: 'c1',
      comment_id: 'a2',
      text: 'edited',
    })
    expect(edited.text).toBe('edited')
  })

  it('the install accessor reaches its account in its scope', async () => {
    const accessor = TRELLO.accessor({
      apiKey: KEY,
      apiToken: TOKEN,
      baseUrl: trello.run.url,
      timeout: 30,
      workspaceId: 'w1',
      boardIds: ['b1'],
    }) as TrelloAccessor
    const card = await write('card update', accessor, { card_id: 'c1', name: 'renamed' })
    expect(card.card_name).toBe('renamed')
    await expect(write('card update', accessor, { card_id: 'c5', name: 'x' })).rejects.toThrow(
      / is outside the configured scope$/,
    )
  })

  it.each([
    ['true', true],
    ['YES', true],
    ['0', false],
  ])('--closed %s reads as %s', async (value, closed) => {
    const card = await write('card update', trello.accessor(), { card_id: 'c1', closed: value })
    expect(card.closed).toBe(closed)
  })

  it('--closed refuses what is no boolean', async () => {
    await expect(
      write('card update', trello.accessor(), { card_id: 'c1', closed: 'maybe' }),
    ).rejects.toThrow("--closed expects true or false, got 'maybe'")
  })

  it('a required flag and a missing text are refused', async () => {
    const accessor = trello.accessor()
    await expect(write('card create', accessor, { name: 'x' })).rejects.toThrow(
      '--list_id is required',
    )
    await expect(write('card comment', accessor, { card_id: 'c1' })).rejects.toThrow()
  })

  // An agent's commands read /dev/null: that neither clears a description
  // nor posts an empty comment.
  it('empty stdin is no text', async () => {
    const accessor = trello.accessor()
    const card = await write(
      'card create',
      accessor,
      { list_id: 'l1', name: 'kept' },
      ENC.encode('desc'),
    )
    const cardId = card.card_id as string
    const renamed = await write(
      'card update',
      accessor,
      { card_id: cardId, name: 'renamed' },
      new Uint8Array(0),
    )
    expect([renamed.card_name, renamed.desc]).toEqual(['renamed', 'desc'])
    await expect(
      write('card comment', accessor, { card_id: cardId }, new Uint8Array(0)),
    ).rejects.toThrow('comment text is required')
  })
})

describe('trello card text operands', () => {
  it('reads a --desc_file operand through the session files', async () => {
    const read: PathSpec[] = []
    const vfs = {
      read(path: PathSpec) {
        read.push(path)
        return Promise.resolve(ENC.encode('from a file'))
      },
    } as unknown as Files
    const operand = PathSpec.fromStrPath('/scratch/desc.txt')
    const ctx = context({
      flags: { card_id: 'c1', desc_file: operand },
      spec: spec('card update'),
      vfs,
    })
    const result = await leaf('card update')(trello.accessor(), [], [], ctx)
    if (result === null) throw new Error('card update returned nothing')
    const card = JSON.parse(DEC.decode(await materialize(result[0]))) as { desc: string }
    expect(card.desc).toBe('from a file')
    expect((await trello.card('c1')).desc).toBe('from a file')
    expect(read.map((p) => p.virtual)).toEqual(['/scratch/desc.txt'])
  })

  it('refuses a --desc_file operand outside a workspace', async () => {
    const operand = PathSpec.fromStrPath('/scratch/desc.txt')
    const ctx = context({ flags: { card_id: 'c1', desc_file: operand }, spec: spec('card update') })
    await expect(
      Promise.resolve(leaf('card update')(trello.accessor(), [], [], ctx)),
    ).rejects.toThrow(/^--desc_file needs a workspace to read files from$/)
  })
})
