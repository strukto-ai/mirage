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

import type { SQLInputValue } from 'node:sqlite'
import { exec, plainWords, route } from '../../engine/index.ts'
import type { Ctx, JsonValue, Route, Reply } from '../../engine/index.ts'
import { WRITE_STAMP } from './config.ts'
import {
  allBoards,
  allCards,
  badRequest,
  boardById,
  boardJson,
  boardMemberIds,
  boardsIn,
  cardById,
  cardLabelIds,
  cardMemberIds,
  cardView,
  cardsIn,
  changeOne,
  commentActions,
  commentIn,
  labelsIn,
  listById,
  listsIn,
  memberById,
  nextSeq,
  notFound,
  parseBoolParam,
  parseClosedFilter,
  parseCsvParam,
  parseFields,
  parseIds,
  parseLimitParam,
  projectFields,
  workspaceById,
  workspacesOf,
} from './views.ts'

const SEARCH_MODEL_TYPES: ReadonlySet<string> = new Set([
  'cards',
  'boards',
  'organizations',
  'members',
  'actions',
  'all',
])

function isReply(value: unknown): value is Reply {
  return typeof value === 'object' && value !== null && 'status' in value
}

async function listWorkspaces(ctx: Ctx): Promise<Reply> {
  const fields = parseFields(ctx.query)
  const rows = workspacesOf(ctx.sql, ctx.tenant)
  return {
    status: 200,
    body: rows.map((w) =>
      projectFields({ id: w.id, displayName: w.displayName, name: w.name }, fields),
    ),
  }
}

// Omitted `filter` defaults to `all` for compatibility with callers that list
// all seeded boards; unmodeled visibility/star filters return 400.
async function workspaceBoards(ctx: Ctx): Promise<Reply> {
  const workspaceId = ctx.params.workspace ?? ''
  const ws = workspaceById(ctx.sql, ctx.tenant, workspaceId)
  if (ws === null) return notFound('organization')
  const filter = parseClosedFilter(ctx.query)
  if (isReply(filter)) return filter
  const fields = parseFields(ctx.query)
  const rows = boardsIn(ctx.sql, ctx.tenant, workspaceId, filter)
  return { status: 200, body: rows.map((b) => projectFields(boardJson(b), fields)) }
}

async function getBoard(ctx: Ctx): Promise<Reply> {
  const board = boardById(ctx.sql, ctx.tenant, ctx.params.board ?? '')
  if (board === null) return notFound('board')
  const fields = parseFields(ctx.query)
  return { status: 200, body: projectFields(boardJson(board), fields) }
}

// Omitted `filter` defaults to `all` (deliberate compatibility deviation from
// Trello's `open` default so callers inspecting archived lists keep working).
async function boardLists(ctx: Ctx): Promise<Reply> {
  const boardId = ctx.params.board ?? ''
  const board = boardById(ctx.sql, ctx.tenant, boardId)
  if (board === null) return notFound('board')
  const filter = parseClosedFilter(ctx.query)
  if (isReply(filter)) return filter
  const fields = parseFields(ctx.query)
  const rows = listsIn(ctx.sql, ctx.tenant, boardId, filter)
  return {
    status: 200,
    body: rows.map((l) =>
      projectFields(
        {
          id: l.id,
          name: l.name,
          idBoard: l.boardId,
          closed: l.closed,
          pos: l.pos,
        },
        fields,
      ),
    ),
  }
}

async function getList(ctx: Ctx): Promise<Reply> {
  const list = listById(ctx.sql, ctx.tenant, ctx.params.list ?? '')
  if (list === null) return notFound('list')
  const fields = parseFields(ctx.query)
  return {
    status: 200,
    body: projectFields(
      {
        id: list.id,
        name: list.name,
        idBoard: list.boardId,
        closed: list.closed,
        pos: list.pos,
      },
      fields,
    ),
  }
}

async function boardMembers(ctx: Ctx): Promise<Reply> {
  const boardId = ctx.params.board ?? ''
  const board = boardById(ctx.sql, ctx.tenant, boardId)
  if (board === null) return notFound('board')
  const fields = parseFields(ctx.query)
  const rows: JsonValue[] = []
  for (const id of boardMemberIds(ctx.sql, ctx.tenant, boardId)) {
    const member = memberById(ctx.sql, ctx.tenant, id)
    if (member !== null) {
      rows.push(
        projectFields(
          { id: member.id, username: member.username, fullName: member.fullName },
          fields,
        ),
      )
    }
  }
  return { status: 200, body: rows }
}

async function boardLabels(ctx: Ctx): Promise<Reply> {
  const boardId = ctx.params.board ?? ''
  const board = boardById(ctx.sql, ctx.tenant, boardId)
  if (board === null) return notFound('board')
  const fields = parseFields(ctx.query)
  const rows = labelsIn(ctx.sql, ctx.tenant, boardId)
  return {
    status: 200,
    body: rows.map((l) =>
      projectFields({ id: l.id, name: l.name, color: l.color, idBoard: l.boardId }, fields),
    ),
  }
}

// Omitted `filter` defaults to `all` and omitted `members` with omitted
// `fields` keeps the full card shape (including `members`) so existing Mirage
// callers and fixtures stay unchanged.
async function listCards(ctx: Ctx): Promise<Reply> {
  const listId = ctx.params.list ?? ''
  const list = listById(ctx.sql, ctx.tenant, listId)
  if (list === null) return notFound('list')
  const filter = parseClosedFilter(ctx.query)
  if (isReply(filter)) return filter
  const members = parseBoolParam(ctx.query, 'members')
  if (isReply(members)) return members
  const fields = parseFields(ctx.query)
  const memberFields = parseFields(ctx.query, 'member_fields')
  const rows = cardsIn(ctx.sql, ctx.tenant, listId, filter)
  const views: JsonValue[] = []
  for (const row of rows) {
    views.push(await cardView(ctx.sql, ctx.tenant, row.id, { fields, members, memberFields }))
  }
  return { status: 200, body: views }
}

async function getCard(ctx: Ctx): Promise<Reply> {
  const members = parseBoolParam(ctx.query, 'members')
  if (isReply(members)) return members
  const fields = parseFields(ctx.query)
  const memberFields = parseFields(ctx.query, 'member_fields')
  const view = await cardView(ctx.sql, ctx.tenant, ctx.params.card ?? '', {
    fields,
    members,
    memberFields,
  })
  return view === null ? notFound('card') : { status: 200, body: view }
}

async function cardActions(ctx: Ctx): Promise<Reply> {
  const cardId = ctx.params.card ?? ''
  const card = cardById(ctx.sql, ctx.tenant, cardId)
  if (card === null) return notFound('card')
  const memberCreator = parseBoolParam(ctx.query, 'memberCreator')
  if (isReply(memberCreator)) return memberCreator
  const filters = parseCsvParam(ctx.query, 'filter')
  if (isReply(filters)) return filters
  if (filters !== null && !filters.includes('all') && !filters.includes('commentCard')) {
    return { status: 200, body: [] }
  }
  const fields = parseFields(ctx.query)
  const memberCreatorFields = parseFields(ctx.query, 'memberCreator_fields')
  return {
    status: 200,
    body: await commentActions(ctx.sql, ctx.tenant, cardId, {
      fields,
      includeMemberCreator: memberCreator ?? true,
      memberCreatorFields,
    }),
  }
}

// Trello's search: matches cards (name + desc) and boards (name) over plain
// words, case folded. Omitted `modelTypes` defaults to `cards` for backwards
// compatibility; `organizations`, `members` and `actions` are accepted and
// answer `[]`.
async function search(ctx: Ctx): Promise<Reply> {
  const rawModels = parseCsvParam(ctx.query, 'modelTypes')
  if (isReply(rawModels)) return rawModels
  if (rawModels !== null) {
    for (const token of rawModels) {
      if (!SEARCH_MODEL_TYPES.has(token)) return badRequest('invalid value for modelTypes')
    }
  }
  const selected = new Set(
    rawModels === null
      ? ['cards']
      : rawModels.includes('all')
        ? ['cards', 'boards', 'organizations', 'members', 'actions']
        : rawModels,
  )
  const cardsLimit = parseLimitParam(ctx.query, 'cards_limit')
  if (isReply(cardsLimit)) return cardsLimit
  const boardsLimit = parseLimitParam(ctx.query, 'boards_limit')
  if (isReply(boardsLimit)) return boardsLimit
  for (const name of ['organizations_limit', 'members_limit', 'actions_limit'] as const) {
    const checked = parseLimitParam(ctx.query, name)
    if (isReply(checked)) return checked
  }
  const cardMembers = parseBoolParam(ctx.query, 'card_members')
  if (isReply(cardMembers)) return cardMembers

  const words = (ctx.query.get('query') ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== '')

  const body: Record<string, JsonValue> = {}
  if (selected.has('cards')) {
    const cardFields = parseFields(ctx.query, 'card_fields')
    const cardMemberFields = parseFields(ctx.query, 'card_member_fields')
    const rows = allCards(ctx.sql, ctx.tenant)
    const cards: JsonValue[] = []
    for (const row of rows) {
      if (cards.length >= cardsLimit) break
      const haystack = plainWords(`${row.name} ${row.desc}`).toLowerCase()
      if (words.length > 0 && words.every((word) => haystack.includes(word))) {
        const view = await cardView(ctx.sql, ctx.tenant, row.id, {
          fields: cardFields,
          members: cardMembers === true,
          memberFields: cardMemberFields,
        })
        if (view !== null) cards.push(view)
      }
    }
    body.cards = cards
  }
  if (selected.has('boards')) {
    const boardFields = parseFields(ctx.query, 'board_fields')
    const rows = allBoards(ctx.sql, ctx.tenant)
    const boards: JsonValue[] = []
    for (const row of rows) {
      if (boards.length >= boardsLimit) break
      const haystack = plainWords(row.name).toLowerCase()
      if (words.length > 0 && words.every((word) => haystack.includes(word))) {
        boards.push(projectFields(boardJson(row), boardFields))
      }
    }
    body.boards = boards
  }
  if (selected.has('organizations')) body.organizations = []
  if (selected.has('members')) body.members = []
  if (selected.has('actions')) body.actions = []
  return { status: 200, body }
}

async function createCard(ctx: Ctx): Promise<Reply> {
  const listId = ctx.query.get('idList')
  if (listId === null || listId === '') return notFound('list')
  const list = listById(ctx.sql, ctx.tenant, listId)
  if (list === null) return notFound('list')
  const cardId = ctx.minter.mint('crd')
  const seq = nextSeq(ctx.sql, 'TrelloCard', 'tenant = ? AND listId = ?', ctx.tenant, listId)
  exec(
    ctx.sql,
    'INSERT INTO TrelloCard (tenant, id, listId, name, "desc", due, dueComplete, closed, ' +
      'dateLastActivity, seq) VALUES (?, ?, ?, ?, ?, NULL, 0, 0, ?, ?)',
    ctx.tenant,
    cardId,
    listId,
    ctx.query.get('name') ?? '',
    ctx.query.get('desc') ?? '',
    WRITE_STAMP,
    seq,
  )
  return { status: 200, body: await cardView(ctx.sql, ctx.tenant, cardId) }
}

async function updateCard(ctx: Ctx): Promise<Reply> {
  const cardId = ctx.params.card ?? ''
  const card = cardById(ctx.sql, ctx.tenant, cardId)
  if (card === null) return notFound('card')
  const q = ctx.query
  const sets = ['dateLastActivity = ?']
  const values: SQLInputValue[] = [WRITE_STAMP]
  const name = q.get('name')
  if (name !== null) {
    sets.push('name = ?')
    values.push(name)
  }
  const desc = q.get('desc')
  if (desc !== null) {
    sets.push('"desc" = ?')
    values.push(desc)
  }
  const closed = q.get('closed')
  if (closed !== null) {
    sets.push('closed = ?')
    values.push(closed === 'true' ? 1 : 0)
  }
  const due = q.get('due')
  if (due !== null) {
    sets.push('due = ?')
    values.push(due)
  }
  const dueComplete = q.get('dueComplete')
  if (dueComplete !== null) {
    sets.push('dueComplete = ?')
    values.push(dueComplete === 'true' ? 1 : 0)
  }
  const newListId = q.get('idList')
  if (newListId !== null) {
    const list = listById(ctx.sql, ctx.tenant, newListId)
    if (list === null) return notFound('list')
    sets.push('listId = ?', 'seq = ?')
    values.push(
      newListId,
      nextSeq(ctx.sql, 'TrelloCard', 'tenant = ? AND listId = ?', ctx.tenant, newListId),
    )
  }
  if (
    exec(
      ctx.sql,
      `UPDATE TrelloCard SET ${sets.join(', ')} WHERE tenant = ? AND id = ?`,
      ...values,
      ctx.tenant,
      cardId,
    ) === 0
  ) {
    throw new Error('trello sim: no row matched')
  }
  return { status: 200, body: await cardView(ctx.sql, ctx.tenant, cardId) }
}

async function addMember(ctx: Ctx): Promise<Reply> {
  const cardId = ctx.params.card ?? ''
  const card = cardById(ctx.sql, ctx.tenant, cardId)
  if (card === null) return notFound('card')
  const memberId = ctx.query.get('value')
  if (memberId !== null && memberId !== '') {
    const ids = parseIds(card.idMembers)
    if (!ids.includes(memberId)) {
      ids.push(memberId)
      changeOne(
        ctx.sql,
        'UPDATE TrelloCard SET idMembers = ? WHERE tenant = ? AND id = ?',
        JSON.stringify(ids),
        ctx.tenant,
        cardId,
      )
    }
  }
  return { status: 200, body: await cardMemberIds(ctx.sql, ctx.tenant, cardId) }
}

async function addLabel(ctx: Ctx): Promise<Reply> {
  const cardId = ctx.params.card ?? ''
  const card = cardById(ctx.sql, ctx.tenant, cardId)
  if (card === null) return notFound('card')
  const labelId = ctx.query.get('value')
  if (labelId !== null && labelId !== '') {
    const ids = parseIds(card.labelIds)
    if (!ids.includes(labelId)) {
      ids.push(labelId)
      changeOne(
        ctx.sql,
        'UPDATE TrelloCard SET labelIds = ? WHERE tenant = ? AND id = ?',
        JSON.stringify(ids),
        ctx.tenant,
        cardId,
      )
    }
  }
  return { status: 200, body: await cardLabelIds(ctx.sql, ctx.tenant, cardId) }
}

async function removeLabel(ctx: Ctx): Promise<Reply> {
  const cardId = ctx.params.card ?? ''
  const card = cardById(ctx.sql, ctx.tenant, cardId)
  if (card === null) return notFound('card')
  const labelId = ctx.params.label ?? ''
  const kept = parseIds(card.labelIds).filter((id) => id !== labelId)
  changeOne(
    ctx.sql,
    'UPDATE TrelloCard SET labelIds = ? WHERE tenant = ? AND id = ?',
    JSON.stringify(kept),
    ctx.tenant,
    cardId,
  )
  return { status: 200, body: kept }
}

async function addComment(ctx: Ctx): Promise<Reply> {
  const cardId = ctx.params.card ?? ''
  const card = cardById(ctx.sql, ctx.tenant, cardId)
  if (card === null) return notFound('card')
  const commentId = ctx.minter.mint('cmt')
  const text = ctx.query.get('text') ?? ''
  const seq = nextSeq(ctx.sql, 'TrelloComment', 'tenant = ? AND cardId = ?', ctx.tenant, cardId)
  exec(
    ctx.sql,
    'INSERT INTO TrelloComment (tenant, id, cardId, memberId, text, date, seq) ' +
      'VALUES (?, ?, ?, NULL, ?, ?, ?)',
    ctx.tenant,
    commentId,
    cardId,
    text,
    WRITE_STAMP,
    seq,
  )
  return {
    status: 200,
    body: {
      id: commentId,
      type: 'commentCard',
      date: WRITE_STAMP,
      data: { text, card: { id: cardId } },
    },
  }
}

async function updateComment(ctx: Ctx): Promise<Reply> {
  const cardId = ctx.params.card ?? ''
  const commentId = ctx.params.comment ?? ''
  const comment = commentIn(ctx.sql, ctx.tenant, cardId, commentId)
  if (comment === null) return notFound('comment')
  const text = ctx.query.get('text') ?? ''
  changeOne(
    ctx.sql,
    'UPDATE TrelloComment SET text = ? WHERE tenant = ? AND id = ?',
    text,
    ctx.tenant,
    commentId,
  )
  return {
    status: 200,
    body: { id: commentId, type: 'commentCard', data: { text, card: { id: cardId } } },
  }
}

export function trelloRoutes(): Route[] {
  return [
    route('GET', '/members/me/organizations', listWorkspaces),
    route('GET', '/organizations/:workspace/boards', workspaceBoards),
    route('GET', '/boards/:board', getBoard),
    route('GET', '/boards/:board/lists', boardLists),
    route('GET', '/boards/:board/members', boardMembers),
    route('GET', '/boards/:board/labels', boardLabels),
    route('GET', '/lists/:list', getList),
    route('GET', '/lists/:list/cards', listCards),
    route('GET', '/search', search),
    route('POST', '/cards', createCard, { write: true }),
    route('GET', '/cards/:card', getCard),
    route('PUT', '/cards/:card', updateCard, { write: true }),
    route('GET', '/cards/:card/actions', cardActions),
    route('POST', '/cards/:card/idMembers', addMember, { write: true }),
    route('POST', '/cards/:card/idLabels', addLabel, { write: true }),
    route('DELETE', '/cards/:card/idLabels/:label', removeLabel, { write: true }),
    route('POST', '/cards/:card/actions/comments', addComment, { write: true }),
    route('PUT', '/cards/:card/actions/:comment/comments', updateComment, { write: true }),
  ]
}
