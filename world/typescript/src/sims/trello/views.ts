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

import type { DatabaseSync } from 'node:sqlite'
import { all, exec, one } from '../../engine/index.ts'
import type { JsonValue, Reply } from '../../engine/index.ts'

// The run's file over node:sqlite (engine sql.ts), on the tables schema.sql
// declares, booleans read back as booleans.
export type Db = DatabaseSync

export interface WorkspaceRow {
  id: string
  displayName: string
  name: string
}

export interface ListRow {
  id: string
  boardId: string
  name: string
  closed: boolean
  pos: number | null
}

export interface CardRow {
  id: string
  listId: string
  name: string
  desc: string
  idMembers: string
  labelIds: string
  due: string | null
  dueComplete: boolean
  closed: boolean
  dateLastActivity: string | null
  seq: number
}

export interface LabelRow {
  id: string
  boardId: string
  name: string
  color: string | null
}

export interface MemberRow {
  id: string
  username: string
  fullName: string
}

export interface CommentRow {
  id: string
  cardId: string
  memberId: string | null
  text: string
  date: string | null
}

type Flags<T, K extends keyof T> = Omit<T, K> & Record<K, number>

const BOARD = 'SELECT id, workspaceId, name, closed, url, dateLastActivity FROM TrelloBoard'
const LIST = 'SELECT id, boardId, name, closed, pos FROM TrelloList'
const CARD =
  'SELECT id, listId, name, "desc", idMembers, labelIds, due, dueComplete, closed, ' +
  'dateLastActivity, seq FROM TrelloCard'
const LABEL = 'SELECT id, boardId, name, color FROM TrelloLabel'
const MEMBER = 'SELECT id, username, fullName FROM TrelloMember'
const COMMENT = 'SELECT id, cardId, memberId, text, date FROM TrelloComment'

function toBoard(row: Flags<BoardRow, 'closed'>): BoardRow {
  return { ...row, closed: row.closed === 1 }
}

function toList(row: Flags<ListRow, 'closed'>): ListRow {
  return { ...row, closed: row.closed === 1 }
}

function toCard(row: Flags<CardRow, 'dueComplete' | 'closed'>): CardRow {
  return { ...row, dueComplete: row.dueComplete === 1, closed: row.closed === 1 }
}

export function workspacesOf(db: Db, tenant: string): WorkspaceRow[] {
  return all<WorkspaceRow>(
    db,
    'SELECT id, displayName, name FROM TrelloWorkspace WHERE tenant = ? ORDER BY seq',
    tenant,
  )
}

export function workspaceById(db: Db, tenant: string, id: string): WorkspaceRow | null {
  return one<WorkspaceRow>(
    db,
    'SELECT id, displayName, name FROM TrelloWorkspace WHERE tenant = ? AND id = ?',
    tenant,
    id,
  )
}

export type ClosedFilter = 'all' | 'open' | 'closed' | 'none'

// TrelloBoard has no visibility or star columns in schema.sql, so unmodeled
// board filters (members/organization/public/starred) fail loud with 400
// rather than silently falling back to all boards.
export const CLOSED_FILTERS: ReadonlySet<string> = new Set(['all', 'open', 'closed', 'none'])

export interface CardViewOptions {
  fields?: Set<string> | null
  members?: boolean | null
  memberFields?: Set<string> | null
}

export interface CommentActionsOptions {
  fields?: Set<string> | null
  includeMemberCreator?: boolean
  memberCreatorFields?: Set<string> | null
}

export function badRequest(message: string): Reply {
  return { status: 400, body: { message } }
}

function splitCsv(raw: string): string[] {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
}

// Parse a comma-separated query parameter. Omitted -> `null`. When present,
// every occurrence must yield at least one non-empty token.
export function parseCsvParam(query: URLSearchParams, name: string): string[] | null | Reply {
  const values = query.getAll(name)
  if (values.length === 0) return null
  const tokens: string[] = []
  for (const raw of values) {
    const parts = splitCsv(raw)
    if (parts.length === 0) return badRequest(`invalid value for ${name}`)
    tokens.push(...parts)
  }
  return tokens
}

export function parseFields(query: URLSearchParams, name = 'fields'): Set<string> | null {
  const tokens = query.getAll(name).flatMap(splitCsv)
  if (tokens.length === 0 || tokens.includes('all')) return null
  return new Set(tokens)
}

export function projectFields(
  record: Record<string, JsonValue>,
  fields: Set<string> | null,
): Record<string, JsonValue> {
  if (fields === null) return record
  const out: Record<string, JsonValue> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === 'id' || fields.has(key)) out[key] = value
  }
  return out
}

export function parseClosedFilter(query: URLSearchParams): ClosedFilter | Reply {
  const tokens = parseCsvParam(query, 'filter')
  if (tokens === null) return 'all'
  if (!Array.isArray(tokens)) return tokens
  for (const token of tokens) {
    if (!CLOSED_FILTERS.has(token)) return badRequest('invalid value for filter')
  }
  const set = new Set(tokens)
  if (set.has('all') || (set.has('open') && set.has('closed'))) return 'all'
  if (set.has('open')) return 'open'
  if (set.has('closed')) return 'closed'
  return 'none'
}

export function parseBoolParam(query: URLSearchParams, name: string): boolean | null | Reply {
  const values = query.getAll(name)
  if (values.length === 0) return null
  if (values.length > 1) return badRequest(`invalid value for ${name}`)
  const raw = values[0] ?? ''
  if (raw === 'true') return true
  if (raw === 'false') return false
  return badRequest(`invalid value for ${name}`)
}

export function parseLimitParam(
  query: URLSearchParams,
  name: string,
  fallback = 10,
  max = 1000,
): number | Reply {
  const values = query.getAll(name)
  if (values.length === 0) return fallback
  if (values.length > 1) return badRequest(`invalid value for ${name}`)
  const raw = values[0] ?? ''
  if (!/^\d+$/.test(raw)) return badRequest(`invalid value for ${name}`)
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) {
    return badRequest(`invalid value for ${name}`)
  }
  return parsed
}

function closedClause(filter: ClosedFilter): string {
  if (filter === 'open') return ' AND closed = 0'
  if (filter === 'closed') return ' AND closed = 1'
  return ''
}

export function boardsIn(
  db: Db,
  tenant: string,
  workspaceId: string,
  filter: ClosedFilter = 'all',
): BoardRow[] {
  if (filter === 'none') return []
  return all<Flags<BoardRow, 'closed'>>(
    db,
    `${BOARD} WHERE tenant = ? AND workspaceId = ?${closedClause(filter)} ORDER BY seq`,
    tenant,
    workspaceId,
  ).map(toBoard)
}

export function allBoards(db: Db, tenant: string): BoardRow[] {
  return all<Flags<BoardRow, 'closed'>>(db, `${BOARD} WHERE tenant = ? ORDER BY seq`, tenant).map(
    toBoard,
  )
}

export function boardById(db: Db, tenant: string, id: string): BoardRow | null {
  const row = one<Flags<BoardRow, 'closed'>>(db, `${BOARD} WHERE tenant = ? AND id = ?`, tenant, id)
  return row === null ? null : toBoard(row)
}

export function listsIn(
  db: Db,
  tenant: string,
  boardId: string,
  filter: ClosedFilter = 'all',
): ListRow[] {
  if (filter === 'none') return []
  return all<Flags<ListRow, 'closed'>>(
    db,
    `${LIST} WHERE tenant = ? AND boardId = ?${closedClause(filter)} ORDER BY seq`,
    tenant,
    boardId,
  ).map(toList)
}

export function listById(db: Db, tenant: string, id: string): ListRow | null {
  const row = one<Flags<ListRow, 'closed'>>(db, `${LIST} WHERE tenant = ? AND id = ?`, tenant, id)
  return row === null ? null : toList(row)
}

export function boardMemberIds(db: Db, tenant: string, boardId: string): string[] {
  return all<{ id: string }>(
    db,
    'SELECT id FROM TrelloBoardMember WHERE tenant = ? AND boardId = ? ORDER BY seq',
    tenant,
    boardId,
  ).map((row) => row.id)
}

export function labelsIn(db: Db, tenant: string, boardId: string): LabelRow[] {
  return all<LabelRow>(
    db,
    `${LABEL} WHERE tenant = ? AND boardId = ? ORDER BY seq`,
    tenant,
    boardId,
  )
}

export function cardsIn(
  db: Db,
  tenant: string,
  listId: string,
  filter: ClosedFilter = 'all',
): CardRow[] {
  if (filter === 'none') return []
  return all<Flags<CardRow, 'dueComplete' | 'closed'>>(
    db,
    `${CARD} WHERE tenant = ? AND listId = ?${closedClause(filter)} ORDER BY seq`,
    tenant,
    listId,
  ).map(toCard)
}

export function allCards(db: Db, tenant: string): CardRow[] {
  return all<Flags<CardRow, 'dueComplete' | 'closed'>>(
    db,
    `${CARD} WHERE tenant = ? ORDER BY seq`,
    tenant,
  ).map(toCard)
}

export function cardById(db: Db, tenant: string, id: string): CardRow | null {
  const row = one<Flags<CardRow, 'dueComplete' | 'closed'>>(
    db,
    `${CARD} WHERE tenant = ? AND id = ?`,
    tenant,
    id,
  )
  return row === null ? null : toCard(row)
}

export function memberById(db: Db, tenant: string, id: string): MemberRow | null {
  return one<MemberRow>(db, `${MEMBER} WHERE tenant = ? AND id = ?`, tenant, id)
}

export function commentIn(db: Db, tenant: string, cardId: string, id: string): CommentRow | null {
  return one<CommentRow>(
    db,
    `${COMMENT} WHERE tenant = ? AND id = ? AND cardId = ? LIMIT 1`,
    tenant,
    id,
    cardId,
  )
}

// One past the highest seq among the rows `where` selects, never below 0.
export function nextSeq(
  db: Db,
  table: 'TrelloCard' | 'TrelloComment',
  where: string,
  ...params: string[]
): number {
  const found = one<{ n: number }>(
    db,
    `SELECT max(COALESCE(MAX(seq) + 1, 0), 0) AS n FROM ${table} WHERE ${where}`,
    ...params,
  )
  return found?.n ?? 0
}

// Throws when nothing matched; every route looks the row up first.
export function changeOne(db: Db, sql: string, ...params: (string | number | null)[]): void {
  if (exec(db, sql, ...params) === 0) throw new Error('trello sim: no row matched')
}

export interface BoardRow {
  id: string
  workspaceId: string
  name: string
  closed: boolean
  url: string | null
  dateLastActivity: string | null
}

export function notFound(what: string): Reply {
  return { status: 404, body: { message: `${what} not found` } }
}

export function boardJson(b: BoardRow): Record<string, JsonValue> {
  return {
    id: b.id,
    name: b.name,
    idOrganization: b.workspaceId,
    closed: b.closed,
    url: b.url,
    dateLastActivity: b.dateLastActivity,
  }
}

// A card's members and labels are one ordered id list per card, stored as
// JSON. The vendor's add endpoints answer with exactly that list, so it is
// what both the write and the render read.
export function parseIds(raw: string): string[] {
  const parsed = JSON.parse(raw) as JsonValue
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
}

export async function cardMemberIds(db: Db, tenant: string, cardId: string): Promise<string[]> {
  const card = cardById(db, tenant, cardId)
  return card === null ? [] : parseIds(card.idMembers)
}

export async function cardLabelIds(db: Db, tenant: string, cardId: string): Promise<string[]> {
  const card = cardById(db, tenant, cardId)
  return card === null ? [] : parseIds(card.labelIds)
}

// idBoard is read through the card's list rather than stored a second time on
// the card: a move rewrites idList, and a board that disagreed with the list
// the card is in is a state the vendor cannot be in. The list is a separate
// point lookup rather than a join, because nothing enforces the relation: a
// dangling listId would drop the card from a join, where the lookup still
// renders the card.
export async function cardView(
  db: Db,
  tenant: string,
  cardId: string,
  opts?: CardViewOptions,
): Promise<JsonValue | null> {
  const card = cardById(db, tenant, cardId)
  if (card === null) return null
  const fields = opts?.fields ?? null
  const includeMembers =
    opts?.members === true
      ? true
      : opts?.members === false
        ? false
        : fields === null || fields.has('members')
  const needBoard = fields === null || fields.has('idBoard')
  const needLabels = fields === null || fields.has('labels')
  const list = needBoard ? listById(db, tenant, card.listId) : null
  const memberIds = parseIds(card.idMembers)
  const labels: JsonValue[] = []
  if (needLabels) {
    for (const labelId of parseIds(card.labelIds)) {
      const label = one<LabelRow>(db, `${LABEL} WHERE tenant = ? AND id = ?`, tenant, labelId)
      if (label !== null) {
        labels.push({ id: label.id, name: label.name, color: label.color, idBoard: label.boardId })
      }
    }
  }
  const members: JsonValue[] = []
  if (includeMembers) {
    const memberFields = opts?.memberFields ?? null
    for (const memberId of memberIds) {
      const member = memberById(db, tenant, memberId)
      if (member !== null) {
        members.push(
          projectFields(
            { id: member.id, username: member.username, fullName: member.fullName },
            memberFields,
          ),
        )
      }
    }
  }
  const shortUrl = `https://trello.com/c/${card.id}`
  const out = projectFields(
    {
      id: card.id,
      name: card.name,
      desc: card.desc,
      idBoard: list === null ? null : list.boardId,
      idList: card.listId,
      idMembers: memberIds,
      due: card.due,
      dueComplete: card.dueComplete,
      closed: card.closed,
      dateLastActivity: card.dateLastActivity,
      shortUrl,
      url: shortUrl,
      labels,
    },
    fields,
  )
  if (includeMembers) out.members = members
  return out
}

export async function commentActions(
  db: Db,
  tenant: string,
  cardId: string,
  opts?: CommentActionsOptions,
): Promise<JsonValue[]> {
  const comments = all<CommentRow>(
    db,
    `${COMMENT} WHERE tenant = ? AND cardId = ? ORDER BY seq`,
    tenant,
    cardId,
  )
  const fields = opts?.fields ?? null
  const includeCreator = opts?.includeMemberCreator ?? true
  const creatorFields = opts?.memberCreatorFields ?? null
  const rows: JsonValue[] = []
  for (const comment of comments) {
    let projectedCreator: Record<string, JsonValue> | undefined
    if (includeCreator) {
      const member = comment.memberId === null ? null : memberById(db, tenant, comment.memberId)
      projectedCreator = projectFields(
        {
          id: member?.id ?? null,
          fullName: member?.fullName ?? null,
          username: member?.username ?? null,
        },
        creatorFields,
      )
    }
    const base: Record<string, JsonValue> = {
      id: comment.id,
      type: 'commentCard',
      date: comment.date,
      ...(projectedCreator !== undefined ? { memberCreator: projectedCreator } : {}),
      data: { text: comment.text, card: { id: cardId } },
    }
    if (fields === null) {
      rows.push(base)
    } else {
      const out: Record<string, JsonValue> = {}
      for (const [key, value] of Object.entries(base)) {
        if (key === 'id' || fields.has(key) || (includeCreator && key === 'memberCreator')) {
          out[key] = value
        }
      }
      rows.push(out)
    }
  }
  return rows
}
