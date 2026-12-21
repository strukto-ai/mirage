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

import { deepStrictEqual } from 'node:assert'
import { start } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { trelloSim } from './sim.ts'

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`trello selftest failed: ${name} ${detail}`)
}

async function getRaw(endpoint: string, path: string): Promise<{ status: number; text: string }> {
  const response = await fetch(`${endpoint}${path}`)
  return { status: response.status, text: await response.text() }
}

async function getJson(
  endpoint: string,
  path: string,
): Promise<{ status: number; body: JsonValue }> {
  const { status, text } = await getRaw(endpoint, path)
  return { status, body: JSON.parse(text) as JsonValue }
}

async function seedWorld(endpoint: string): Promise<void> {
  const response = await fetch(`${endpoint}/_world/rows`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspaces: [{ id: 'w1', displayName: 'Acme Corp', name: 'acme' }],
      boards: [
        {
          id: 'b_open',
          workspaceId: 'w1',
          name: 'Roadmap Q3',
          closed: false,
          url: 'https://trello.com/b/b_open',
          dateLastActivity: '2026-06-18T10:00:00.000Z',
        },
        {
          id: 'b_closed',
          workspaceId: 'w1',
          name: 'Archived 2025',
          closed: true,
          url: 'https://trello.com/b/b_closed',
          dateLastActivity: '2025-12-31T00:00:00.000Z',
        },
      ],
      members: [
        { id: 'm1', boardId: 'b_open', username: 'alex', fullName: 'Alex Kim' },
        { id: 'm2', boardId: 'b_open', username: 'sam', fullName: 'Sam Rivera' },
      ],
      labels: [
        { id: 'lb1', boardId: 'b_open', name: 'bug', color: 'red' },
        { id: 'lb2', boardId: 'b_open', name: 'feature', color: 'green' },
      ],
      lists: [
        { id: 'l_open', boardId: 'b_open', name: 'Doing', closed: false, pos: 16384 },
        { id: 'l_closed', boardId: 'b_open', name: 'Old', closed: true, pos: 32768 },
      ],
      cards: [
        {
          id: 'c_open',
          listId: 'l_open',
          name: 'Fix login redirect',
          desc: 'Safari users loop on login.',
          idMembers: ['m1', 'm2'],
          labelIds: ['lb1'],
          due: '2026-06-25T00:00:00.000Z',
          dueComplete: false,
          closed: false,
          dateLastActivity: '2026-06-18T11:00:00.000Z',
        },
        {
          id: 'c_closed',
          listId: 'l_open',
          name: 'Legacy Safari workaround',
          desc: 'Archived login note.',
          idMembers: ['m1'],
          labelIds: ['lb2'],
          due: null,
          dueComplete: true,
          closed: true,
          dateLastActivity: '2026-05-01T00:00:00.000Z',
        },
      ],
      comments: [
        {
          id: 'cmt1',
          cardId: 'c_open',
          memberId: 'm1',
          text: 'Reproduced on Safari 18.',
          date: '2026-06-18T12:00:00.000Z',
        },
      ],
    }),
  })
  check('seed fixture world succeeds', response.status === 200, String(response.status))
  await response.arrayBuffer()
}

async function checkFieldProjection(endpoint: string): Promise<void> {
  // Organizations
  const orgFull = await getRaw(endpoint, '/members/me/organizations')
  const orgNarrow = await getRaw(endpoint, '/members/me/organizations?fields=name')
  check(
    'organizations narrow fields shrinks bytes and always preserves id',
    orgNarrow.status === 200 && orgNarrow.text.length < orgFull.text.length,
    `${String(orgNarrow.text.length)} vs ${String(orgFull.text.length)}`,
  )
  deepStrictEqual(JSON.parse(orgNarrow.text), [{ id: 'w1', name: 'acme' }])
  check('organizations narrow fields exact shape', true)

  // Boards list & single board
  const boardsFull = await getRaw(endpoint, '/organizations/w1/boards?filter=open')
  const boardsAll = await getRaw(endpoint, '/organizations/w1/boards?filter=open&fields=all')
  const boardsBlank = await getRaw(endpoint, '/organizations/w1/boards?filter=open&fields=,,,')
  const boardsNarrow = await getRaw(endpoint, '/organizations/w1/boards?filter=open&fields=id,name')
  check(
    'boards fields=all and blank match omitted default',
    boardsAll.text === boardsFull.text && boardsBlank.text === boardsFull.text,
  )
  check(
    'boards narrow fields shrinks bytes',
    boardsNarrow.status === 200 && boardsNarrow.text.length < boardsFull.text.length,
    `${String(boardsNarrow.text.length)} vs ${String(boardsFull.text.length)}`,
  )
  deepStrictEqual(JSON.parse(boardsNarrow.text), [{ id: 'b_open', name: 'Roadmap Q3' }])
  check('boards narrow fields exact shape', true)

  const boardProto = await getJson(
    endpoint,
    '/boards/b_open?fields=name,__proto__,constructor,toString,bogus',
  )
  deepStrictEqual(boardProto.body, { id: 'b_open', name: 'Roadmap Q3' })
  check('single board ignores unknown and prototype field names while preserving id', true)

  // Lists & single list
  const listNarrow = await getJson(endpoint, '/boards/b_open/lists?filter=open&fields=name')
  deepStrictEqual(listNarrow.body, [{ id: 'l_open', name: 'Doing' }])
  check('board lists narrow fields exact shape', true)

  const singleList = await getJson(endpoint, '/lists/l_open?fields=pos')
  deepStrictEqual(singleList.body, { id: 'l_open', pos: 16384 })
  check('single list narrow fields exact shape', true)

  // Members & labels
  const membersNarrow = await getJson(endpoint, '/boards/b_open/members?fields=username')
  deepStrictEqual(membersNarrow.body, [
    { id: 'm1', username: 'alex' },
    { id: 'm2', username: 'sam' },
  ])
  check('board members narrow fields exact shape', true)

  const labelsNarrow = await getJson(endpoint, '/boards/b_open/labels?fields=color')
  deepStrictEqual(labelsNarrow.body, [
    { id: 'lb1', color: 'red' },
    { id: 'lb2', color: 'green' },
  ])
  check('board labels narrow fields exact shape', true)

  // Cards & members / member_fields
  const cardFull = await getRaw(endpoint, '/cards/c_open')
  const cardFullObj = JSON.parse(cardFull.text) as { members?: { id: string }[] }
  const listCardsDefault = (await getJson(endpoint, '/lists/l_open/cards')).body as {
    id: string
    members?: { id: string }[]
  }[]
  check(
    'unqualified card and list cards preserve default members array',
    Array.isArray(cardFullObj.members) &&
      cardFullObj.members.length === 2 &&
      Array.isArray(listCardsDefault[0]?.members) &&
      listCardsDefault[0].members.length === 2,
  )
  const cardNoMembers = await getJson(endpoint, '/cards/c_open?members=false')
  const cardNarrow = await getRaw(endpoint, '/cards/c_open?fields=id,name')
  const cardNarrowMembers = await getJson(
    endpoint,
    '/cards/c_open?fields=id,name&members=true&member_fields=username',
  )
  check(
    'card narrow fields shrinks bytes vs default full card',
    cardNarrow.status === 200 && cardNarrow.text.length < cardFull.text.length,
    `${String(cardNarrow.text.length)} vs ${String(cardFull.text.length)}`,
  )
  deepStrictEqual(JSON.parse(cardNarrow.text), { id: 'c_open', name: 'Fix login redirect' })
  check('card narrow fields omits members unless requested', true)
  check(
    'card members=false omits members on default shape',
    !('members' in (cardNoMembers.body as Record<string, unknown>)),
  )
  deepStrictEqual(cardNarrowMembers.body, {
    id: 'c_open',
    name: 'Fix login redirect',
    members: [
      { id: 'm1', username: 'alex' },
      { id: 'm2', username: 'sam' },
    ],
  })
  check('card fields + members=true + member_fields projects both independently', true)

  const listCardsNarrow = await getJson(
    endpoint,
    '/lists/l_open/cards?filter=open&fields=name&members=false',
  )
  deepStrictEqual(listCardsNarrow.body, [{ id: 'c_open', name: 'Fix login redirect' }])
  check('list cards respects filter=open, fields, and members=false', true)

  for (const [label, path] of [
    ['invalid members param', '/cards/c_open?members=maybe'],
    ['blank members param', '/cards/c_open?members='],
    ['repeated members param', '/cards/c_open?members=true&members=false'],
  ] as const) {
    const res = await getJson(endpoint, path)
    check(`${label} returns 400`, res.status === 400, String(res.status))
  }
}

async function checkFilters(endpoint: string): Promise<void> {
  // Boards filter
  const openBoards = (await getJson(endpoint, '/organizations/w1/boards?filter=open')).body as {
    id: string
  }[]
  const closedBoards = (await getJson(endpoint, '/organizations/w1/boards?filter=closed')).body as {
    id: string
  }[]
  const allBoards = (await getJson(endpoint, '/organizations/w1/boards?filter=all')).body as {
    id: string
  }[]
  const bothBoards = (await getJson(endpoint, '/organizations/w1/boards?filter=open,closed'))
    .body as { id: string }[]
  const noneBoards = (await getJson(endpoint, '/organizations/w1/boards?filter=none')).body as {
    id: string
  }[]

  deepStrictEqual(
    openBoards.map((b) => b.id),
    ['b_open'],
  )
  deepStrictEqual(
    closedBoards.map((b) => b.id),
    ['b_closed'],
  )
  deepStrictEqual(
    allBoards.map((b) => b.id),
    ['b_open', 'b_closed'],
  )
  deepStrictEqual(
    bothBoards.map((b) => b.id),
    ['b_open', 'b_closed'],
  )
  deepStrictEqual(noneBoards, [])
  check('board filter supports open/closed/all/none', true)

  for (const [label, path] of [
    ['board invalid filter', '/organizations/w1/boards?filter=bogus'],
    ['board unmodeled members filter', '/organizations/w1/boards?filter=members'],
    ['board unmodeled starred filter', '/organizations/w1/boards?filter=starred'],
    ['board explicit blank filter', '/organizations/w1/boards?filter='],
    ['board whitespace filter', '/organizations/w1/boards?filter=%20'],
  ] as const) {
    const res = await getJson(endpoint, path)
    check(`${label} returns 400`, res.status === 400, String(res.status))
  }

  // Lists filter
  const openLists = (await getJson(endpoint, '/boards/b_open/lists?filter=open')).body as {
    id: string
  }[]
  const closedLists = (await getJson(endpoint, '/boards/b_open/lists?filter=closed')).body as {
    id: string
  }[]
  const noneLists = (await getJson(endpoint, '/boards/b_open/lists?filter=none')).body as {
    id: string
  }[]
  const allLists = (await getJson(endpoint, '/boards/b_open/lists')).body as { id: string }[]
  const badListFilter = await getJson(endpoint, '/boards/b_open/lists?filter=members')
  deepStrictEqual(
    openLists.map((l) => l.id),
    ['l_open'],
  )
  deepStrictEqual(
    closedLists.map((l) => l.id),
    ['l_closed'],
  )
  deepStrictEqual(noneLists, [])
  deepStrictEqual(
    allLists.map((l) => l.id),
    ['l_open', 'l_closed'],
  )
  check('list filter enforces open/closed/none and defaults to all', true)
  check(
    'list rejects invalid filter with 400',
    badListFilter.status === 400,
    String(badListFilter.status),
  )

  // Cards filter
  const openCards = (await getJson(endpoint, '/lists/l_open/cards?filter=open')).body as {
    id: string
  }[]
  const closedCards = (await getJson(endpoint, '/lists/l_open/cards?filter=closed')).body as {
    id: string
  }[]
  const noneCards = (await getJson(endpoint, '/lists/l_open/cards?filter=none')).body as {
    id: string
  }[]
  const defaultCards = (await getJson(endpoint, '/lists/l_open/cards')).body as { id: string }[]
  const badCardFilter = await getJson(endpoint, '/lists/l_open/cards?filter=bogus')
  const blankCardFilter = await getJson(endpoint, '/lists/l_open/cards?filter=')
  deepStrictEqual(
    openCards.map((c) => c.id),
    ['c_open'],
  )
  deepStrictEqual(
    closedCards.map((c) => c.id),
    ['c_closed'],
  )
  deepStrictEqual(noneCards, [])
  deepStrictEqual(
    defaultCards.map((c) => c.id),
    ['c_open', 'c_closed'],
  )
  check('cards filter enforces open/closed/none and defaults to all', true)
  check(
    'cards rejects invalid or blank filter with 400',
    badCardFilter.status === 400 && blankCardFilter.status === 400,
    `${String(badCardFilter.status)} ${String(blankCardFilter.status)}`,
  )
}

async function checkCardActions(endpoint: string): Promise<void> {
  const comments = await getJson(endpoint, '/cards/c_open/actions?filter=commentCard')
  check(
    'card actions filter=commentCard returns comments',
    Array.isArray(comments.body) && comments.body.length === 1,
  )

  const other = await getJson(endpoint, '/cards/c_open/actions?filter=updateCard')
  deepStrictEqual(other.body, [])
  check('card actions filter=updateCard returns empty array', true)

  const projected = await getJson(
    endpoint,
    '/cards/c_open/actions?filter=commentCard&fields=type&memberCreator_fields=username',
  )
  deepStrictEqual(projected.body, [
    {
      id: 'cmt1',
      type: 'commentCard',
      memberCreator: { id: 'm1', username: 'alex' },
    },
  ])
  check('card actions fields preserves memberCreator and applies memberCreator_fields', true)

  const noCreator = await getJson(
    endpoint,
    '/cards/c_open/actions?filter=commentCard&fields=type&memberCreator=false',
  )
  deepStrictEqual(noCreator.body, [{ id: 'cmt1', type: 'commentCard' }])
  check('card actions memberCreator=false omits memberCreator', true)

  const badCreator = await getJson(endpoint, '/cards/c_open/actions?memberCreator=nope')
  const blankActionFilter = await getJson(endpoint, '/cards/c_open/actions?filter=')
  check(
    'card actions rejects invalid memberCreator or blank filter with 400',
    badCreator.status === 400 && blankActionFilter.status === 400,
    `${String(badCreator.status)} ${String(blankActionFilter.status)}`,
  )
}

async function checkSearch(endpoint: string): Promise<void> {
  const idOnly = await getJson(
    endpoint,
    '/search?query=Safari&modelTypes=cards&card_fields=id&cards_limit=10&partial=false',
  )
  deepStrictEqual(idOnly.body, { cards: [{ id: 'c_open' }, { id: 'c_closed' }] })
  check('search modelTypes=cards&card_fields=id matches Mirage client contract', true)

  const named = await getJson(
    endpoint,
    '/search?query=Safari&modelTypes=cards&card_fields=id,name&cards_limit=1',
  )
  deepStrictEqual(named.body, { cards: [{ id: 'c_open', name: 'Fix login redirect' }] })
  check('search card_fields and cards_limit project and cap results', true)

  const defaultFields = await getJson(endpoint, '/search?query=Safari&modelTypes=cards')
  const firstCard = (defaultFields.body as { cards: Record<string, unknown>[] }).cards[0] ?? {}
  check(
    'search omitted card_fields returns full card fields without members',
    firstCard.id === 'c_open' &&
      firstCard.name === 'Fix login redirect' &&
      firstCard.desc === 'Safari users loop on login.' &&
      !('members' in firstCard),
  )

  const withMembers = await getJson(
    endpoint,
    '/search?query=Safari&modelTypes=cards&card_fields=id&card_members=true&card_member_fields=username&cards_limit=1',
  )
  deepStrictEqual(withMembers.body, {
    cards: [
      {
        id: 'c_open',
        members: [
          { id: 'm1', username: 'alex' },
          { id: 'm2', username: 'sam' },
        ],
      },
    ],
  })
  check('search card_members=true attaches projected members', true)

  const boardsOnly = await getJson(
    endpoint,
    '/search?query=Roadmap&modelTypes=boards&board_fields=id,name',
  )
  deepStrictEqual(boardsOnly.body, { boards: [{ id: 'b_open', name: 'Roadmap Q3' }] })
  check('search modelTypes=boards returns only boards without cards key', true)

  const zeroLimit = await getJson(
    endpoint,
    '/search?query=Safari&modelTypes=cards&card_fields=id&cards_limit=0',
  )
  deepStrictEqual(zeroLimit.body, { cards: [] })
  check('search cards_limit=0 returns empty cards', true)

  const zeroBoards = await getJson(
    endpoint,
    '/search?query=Roadmap&modelTypes=boards&board_fields=id&boards_limit=0',
  )
  deepStrictEqual(zeroBoards.body, { boards: [] })
  const maxBoards = await getJson(
    endpoint,
    '/search?query=Roadmap&modelTypes=boards&board_fields=id&boards_limit=1000',
  )
  deepStrictEqual(maxBoards.body, { boards: [{ id: 'b_open' }] })
  check('search boards_limit boundaries 0 and 1000 accepted', true)

  for (const [label, path] of [
    ['invalid modelTypes', '/search?query=Safari&modelTypes=bogus'],
    ['blank modelTypes', '/search?query=Safari&modelTypes='],
    ['non-numeric cards_limit', '/search?query=Safari&cards_limit=abc'],
    ['blank cards_limit', '/search?query=Safari&cards_limit='],
    ['repeated cards_limit', '/search?query=Safari&cards_limit=1&cards_limit=1001'],
    ['negative cards_limit', '/search?query=Safari&cards_limit=-1'],
    ['over-max cards_limit', '/search?query=Safari&cards_limit=1001'],
    ['whitespace boards_limit', '/search?query=Roadmap&modelTypes=boards&boards_limit=%20'],
    ['over-max boards_limit', '/search?query=Roadmap&modelTypes=boards&boards_limit=1001'],
    ['invalid card_members', '/search?query=Safari&card_members=yes'],
    ['blank card_members', '/search?query=Safari&card_members='],
  ] as const) {
    const res = await getJson(endpoint, path)
    check(`${label} returns 400`, res.status === 400, String(res.status))
  }
}

async function main(): Promise<void> {
  const started = await start(trelloSim, {})
  try {
    await seedWorld(started.endpoint)
    await checkFieldProjection(started.endpoint)
    await checkFilters(started.endpoint)
    await checkCardActions(started.endpoint)
    await checkSearch(started.endpoint)
    process.stdout.write(`trello selftest: ${String(checks)} checks passed\n`)
  } finally {
    await started.close()
  }
}

await main()
