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
import { obj } from '../../engine/json.ts'
import { all, exec, one, update } from '../../engine/sql.ts'
import { stem } from '../../engine/words.ts'
import type { Ctx } from '../../engine/route.ts'
import type { JsonValue, Reply } from '../../engine/types.ts'
import { URL_KEY, WRITE_STAMP } from './config.ts'
import { slugOf } from './slug.ts'
import {
  commentNode,
  connection,
  cycleNode,
  documentNode,
  historyNode,
  issueDescription,
  issueNode,
  issueTitle,
  labelNode,
  projectNode,
  searchNode,
  teamNode,
  userNode,
} from './nodes.ts'
import { pyDictOr, pyGe, pyInt, pyJoinPart, pyKey, pyList, pyStrOr, pyTruthy } from './pyval.ts'
import { isNaturalInt, isNaturalString, readRaw, stage, writeRaw } from './raw.ts'
import type { RawMap } from './raw.ts'
import {
  COMMENT,
  CYCLE,
  DOCUMENT,
  HISTORY,
  ISSUE,
  LABEL,
  PROJECT,
  RELATION,
  STATE,
  TEAM,
  byTeamThenSeq,
  changeOne,
  labelsOf,
  loadLabelLinks,
  loadRefs,
  loadTeams,
  nextIssueSeq,
  teamSeqOf,
  usersWhere,
  writeLabelLinks,
} from './world.ts'
import type {
  Comment,
  Cycle,
  Document,
  Issue,
  IssueHistory,
  IssueRelation,
  Label,
  Project,
  Team,
  User,
  WorkflowState,
} from './rows.ts'

// The raw `variables` value, not a parsed dict. `op_teams` ignored it, so a
// variables of `[1]` answered 200 there and 500 in every other op; opening the
// dict inside each op that reads one keeps that.
export type Op = (ctx: Ctx, vars: JsonValue | undefined) => Promise<Reply>

export function dataReply(payload: Record<string, JsonValue>): Reply {
  return { status: 200, body: { data: payload } }
}

// GraphQL reports a failure in band, and this sim also answers 400 on one.
// The client reads both: a 200 carrying `errors` and a 400 carrying `errors`
// raise the same LinearAPIError. The goldens are cut against the 400.
export function errorsReply(message: string, userPresentableMessage?: string): Reply {
  const extensions =
    userPresentableMessage === undefined ? {} : { extensions: { userPresentableMessage } }
  return { status: 400, body: { errors: [{ message, ...extensions }] } }
}

function asString(value: JsonValue | undefined): string | null {
  return typeof value === 'string' ? value : null
}

// An id read off the line. A list or an object raises (pyKey), and anything
// else that is not a string simply misses.
function idOf(value: JsonValue | undefined): string | null {
  return asString(pyKey(value))
}

// A label list the link table can hold is a list of strings and nothing else.
// A list holding anything else is stored as handed over and examined only when
// it renders: one holding a number renders short and one holding a list raises.
// Both are the overlay's job, not the link table's.
function plainLabels(labelIds: JsonValue[]): string[] | null {
  return labelIds.every((v) => typeof v === 'string') ? (labelIds as string[]) : null
}

// Stage a supplied label list against both stores: the link table gets it when
// every element is a string, and the overlay gets it otherwise.
async function applyLabels(
  ctx: Ctx,
  raw: RawMap,
  issueId: string,
  labelIds: JsonValue[],
): Promise<void> {
  const plain = plainLabels(labelIds)
  if (plain === null) raw.labelIds = labelIds
  else delete raw.labelIds
  await writeLabelLinks(ctx.sql, ctx.tenant, issueId, plain ?? [])
}

// The issues `where` selects within the tenant.
function issuesWhere(ctx: Ctx, where: string, ...params: SQLInputValue[]): Issue[] {
  return all<Issue>(ctx.sql, `${ISSUE} WHERE tenant = ? AND ${where}`, ctx.tenant, ...params)
}

function relationsWhere(ctx: Ctx, where: string, ...params: SQLInputValue[]): IssueRelation[] {
  return all<IssueRelation>(
    ctx.sql,
    `${RELATION} WHERE tenant = ? AND ${where}`,
    ctx.tenant,
    ...params,
  )
}

// A missing teamId is not an error in this sim: the connection comes back
// empty and the wrapper object is still there.
function teamIdOf(vars: JsonValue | undefined): string {
  return idOf(pyDictOr(vars).teamId) ?? ''
}

function matchesTeam(team: Team, filter: Record<string, JsonValue>): boolean {
  const ids = idFilterValues(pyDictOr(filter.id))
  if (ids !== null && !ids.includes(team.id)) return false
  for (const field of ['key', 'name'] as const) {
    const comparator = pyDictOr(filter[field])
    if (typeof comparator.eq === 'string' && team[field] !== comparator.eq) return false
    if (
      typeof comparator.eqIgnoreCase === 'string' &&
      team[field]?.toLowerCase() !== comparator.eqIgnoreCase.toLowerCase()
    )
      return false
  }
  return !Array.isArray(filter.or) || filter.or.some((part) => matchesTeam(team, pyDictOr(part)))
}

export const teams: Op = async (ctx, vars) => {
  const filter = obj(obj(vars).filter)
  const rows = (await loadTeams(ctx.sql, ctx.tenant)).filter((team) => matchesTeam(team, filter))
  const states = all<WorkflowState>(
    ctx.sql,
    `${STATE} WHERE tenant = ? ORDER BY seq ASC`,
    ctx.tenant,
  )
  const byTeam = new Map<string, WorkflowState[]>()
  for (const state of states) {
    const live = byTeam.get(state.teamId)
    if (live === undefined) byTeam.set(state.teamId, [state])
    else live.push(state)
  }
  return dataReply({
    teams: connection(
      rows.map((t) => teamNode(t, byTeam.get(t.id) ?? [])),
      vars,
    ),
  })
}

export const teamMembers: Op = async (ctx, vars) => {
  const rows = usersWhere(
    ctx.sql,
    'tenant = ? AND teamId = ? ORDER BY seq ASC',
    ctx.tenant,
    teamIdOf(vars),
  )
  return dataReply({ team: { members: connection(rows.map(userNode), vars) } })
}

function integerFilter(value: JsonValue | undefined): { valid: boolean; value: number | null } {
  if (value === undefined || value === null) return { valid: true, value: null }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { valid: true, value } : { valid: false, value: null }
  }
  return { valid: true, value: pyInt(value) }
}

function idFilterValues(comparator: Record<string, JsonValue>): string[] | null {
  const rawIn = comparator.in
  const inList =
    typeof rawIn === 'string'
      ? [rawIn]
      : typeof rawIn === 'number' && Number.isInteger(rawIn)
        ? [String(rawIn)]
        : Array.isArray(rawIn)
          ? rawIn
              .map((id) =>
                typeof id === 'string'
                  ? id
                  : typeof id === 'number' && Number.isInteger(id)
                    ? String(id)
                    : null,
              )
              .filter((id): id is string => id !== null)
          : null
  const eqVal =
    typeof comparator.eq === 'string'
      ? comparator.eq
      : typeof comparator.eq === 'number' && Number.isInteger(comparator.eq)
        ? String(comparator.eq)
        : null
  if (inList !== null && eqVal !== null) return inList.includes(eqVal) ? [eqVal] : []
  if (inList !== null) return inList
  if (eqVal !== null) return [eqVal]
  return null
}

async function issueConnection(
  ctx: Parameters<Op>[0],
  rows: Issue[],
  vars: JsonValue | undefined,
): Promise<JsonValue> {
  const refs = await loadRefs(ctx.sql, ctx.tenant)
  const links = await loadLabelLinks(ctx.sql, ctx.tenant)
  const filter = obj(obj(vars).filter)
  const states = obj(filter.state)
  const stateIds = idFilterValues(obj(states.id))
  const stateTypes = obj(states.type).in
  const cycles = idFilterValues(obj(obj(filter.cycle).id))
  const assignee = obj(filter.assignee)
  const users = idFilterValues(obj(assignee.id))
  const viewerId = assignee.isMe ? ((await holderOf(ctx)) ?? (await everyone(ctx))[0])?.id : null
  const labels = obj(filter.labels)
  const terms = Array.isArray(labels.and) ? labels.and : [labels]
  const names = terms.map((term) => obj(obj(obj(term).some).name).eqIgnoreCase)
  const created = obj(filter.createdAt).gte
  const updated = obj(filter.updatedAt).gte
  const selected = rows.filter((row) => {
    if (stateIds && !stateIds.includes(row.stateId ?? '')) return false
    if (
      Array.isArray(stateTypes) &&
      !stateTypes.includes(refs.states.get(row.stateId ?? '')?.type ?? null)
    )
      return false
    if (cycles && !cycles.includes(row.cycleId ?? '')) return false
    if (users && !users.includes(row.assigneeId ?? '')) return false
    if (assignee.isMe && row.assigneeId !== viewerId) return false
    if (typeof assignee.null === 'boolean' && (row.assigneeId === null) !== assignee.null)
      return false
    if (typeof created === 'string' && !(Date.parse(row.createdAt ?? '') >= Date.parse(created)))
      return false
    if (typeof updated === 'string' && !(Date.parse(row.updatedAt ?? '') >= Date.parse(updated)))
      return false
    return names.every(
      (name) =>
        typeof name !== 'string' ||
        labelsOf(links, row.id).some(
          (id) => refs.labels.get(id)?.name?.toLowerCase() === name.toLowerCase(),
        ),
    )
  })
  const sort = obj(vars).sort
  if (Array.isArray(sort)) {
    const order = ['triage', 'started', 'unstarted', 'backlog', 'completed', 'canceled']
    const rank = (row: Issue): number => {
      const index = order.indexOf(refs.states.get(row.stateId ?? '')?.type ?? '')
      return index < 0 ? order.length : index
    }
    const priority = sort.some((value) => obj(value).priority)
    selected.sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (priority ? (a.priority || 5) - (b.priority || 5) : 0) ||
        a.seq - b.seq,
    )
  }
  return connection(
    selected.map((row) => issueNode(refs, row, labelsOf(links, row.id))),
    vars,
  )
}

export const teamIssues: Op = async (ctx, vars) => {
  const tid = teamIdOf(vars)
  const filter = pyDictOr(pyDictOr(vars).filter)
  const projects = idFilterValues(pyDictOr(pyDictOr(filter.project).id))
  const teamFilter = pyDictOr(filter.team)
  const teamIdFilter = idFilterValues(pyDictOr(teamFilter.id))
  const teamKeyEq = pyDictOr(teamFilter.key).eq
  const num = integerFilter(pyDictOr(filter.number).eq)

  let empty = !num.valid || (teamIdFilter !== null && !teamIdFilter.includes(tid))
  if (!empty && typeof teamKeyEq === 'string') {
    const team = one<Team>(ctx.sql, `${TEAM} WHERE tenant = ? AND id = ? LIMIT 1`, ctx.tenant, tid)
    if (team === null || team.key !== teamKeyEq) empty = true
  }

  let rows: Issue[] = []
  if (!empty) {
    const clauses = ['teamId = ?']
    const params: SQLInputValue[] = [tid]
    if (projects !== null) {
      clauses.push('projectId IN (SELECT value FROM json_each(?))')
      params.push(JSON.stringify(projects))
    }
    if (num.value !== null) {
      clauses.push('number = ?')
      params.push(num.value)
    }
    rows = issuesWhere(ctx, `${clauses.join(' AND ')} ORDER BY seq ASC`, ...params)
  }
  return dataReply({ team: { issues: await issueConnection(ctx, rows, vars) } })
}

export const teamProjects: Op = async (ctx, vars) => {
  const rows = all<Project>(
    ctx.sql,
    `${PROJECT} WHERE tenant = ? AND teamId = ? ORDER BY seq ASC`,
    ctx.tenant,
    teamIdOf(vars),
  )
  return dataReply({ team: { projects: connection(rows.map(projectNode), vars) } })
}

export const teamCycles: Op = async (ctx, vars) => {
  const rows = all<Cycle>(
    ctx.sql,
    `${CYCLE} WHERE tenant = ? AND teamId = ? ORDER BY seq ASC`,
    ctx.tenant,
    teamIdOf(vars),
  )
  return dataReply({ team: { cycles: connection(rows.map(cycleNode), vars) } })
}

export function activeCycle(ctx: Ctx, teamId: string): Cycle | null {
  const now = stampOf(ctx)
  return one<Cycle>(
    ctx.sql,
    `${CYCLE} WHERE tenant = ? AND teamId = ? AND julianday(startsAt) <= julianday(?) ` +
      'AND julianday(endsAt) > julianday(?) ORDER BY seq LIMIT 1',
    ctx.tenant,
    teamId,
    now,
    now,
  )
}

export function cycleStatus(ctx: Ctx, id: string): Record<string, boolean> {
  const cycle = one<Cycle>(ctx.sql, `${CYCLE} WHERE tenant = ? AND id = ?`, ctx.tenant, id)
  if (cycle === null) return {}
  const number = activeCycle(ctx, cycle.teamId)?.number
  const offset = number == null || cycle.number === null ? null : cycle.number - number
  const now = Date.parse(stampOf(ctx))
  return {
    isActive: offset === 0,
    isNext: offset === 1,
    isPrevious: offset === -1,
    isFuture: cycle.startsAt !== null && Date.parse(cycle.startsAt) > now,
    isPast: cycle.endsAt !== null && Date.parse(cycle.endsAt) <= now,
  }
}

// Linear's team.labels: the team's own labels, then the workspace's.
export const teamLabels: Op = async (ctx, vars) => {
  const rows = all<Label>(
    ctx.sql,
    `${LABEL} WHERE tenant = ? AND (teamId = ? OR teamId IS NULL) ` +
      'ORDER BY teamId IS NULL, seq ASC',
    ctx.tenant,
    teamIdOf(vars),
  )
  return dataReply({ team: { labels: connection(rows.map(labelNode), vars) } })
}

export const teamDocuments: Op = async (ctx, vars) => {
  const v = pyDictOr(vars)
  const teamFilter = pyDictOr(pyDictOr(v.filter).team)
  const teamIds = idFilterValues(pyDictOr(teamFilter.id))
  const teamKeyEq = pyDictOr(teamFilter.key).eq
  let allowedIds: string[] | null = teamIds
  if (typeof teamKeyEq === 'string') {
    const keyIds = all<Team>(
      ctx.sql,
      `${TEAM} WHERE tenant = ? AND "key" = ?`,
      ctx.tenant,
      teamKeyEq,
    ).map((t) => t.id)
    allowedIds = allowedIds === null ? keyIds : allowedIds.filter((id) => keyIds.includes(id))
  }
  const hasExplicitTeamId = Object.hasOwn(v, 'teamId')
  const rows =
    allowedIds !== null
      ? all<Document>(
          ctx.sql,
          `${DOCUMENT} WHERE tenant = ? AND teamId IN (SELECT value FROM json_each(?)) ORDER BY seq ASC`,
          ctx.tenant,
          JSON.stringify(allowedIds),
        )
      : hasExplicitTeamId
        ? all<Document>(
            ctx.sql,
            `${DOCUMENT} WHERE tenant = ? AND teamId = ? ORDER BY seq ASC`,
            ctx.tenant,
            teamIdOf(vars),
          )
        : all<Document>(ctx.sql, `${DOCUMENT} WHERE tenant = ? ORDER BY seq ASC`, ctx.tenant)
  const refs = await loadRefs(ctx.sql, ctx.tenant)
  return dataReply({
    documents: connection(
      rows.map((d) => documentNode(refs, d)),
      vars,
    ),
  })
}

async function issueById(ctx: Ctx, id: string | null): Promise<Issue | null> {
  if (id === null) return null
  return issuesWhere(ctx, '(id = ? OR identifier = ?) LIMIT 1', id, id)[0] ?? null
}

export const issue: Op = async (ctx, vars) => {
  const row = await issueById(ctx, idOf(pyDictOr(vars).issueId ?? pyDictOr(vars).id))
  if (row === null) return dataReply({ issue: null })
  const refs = await loadRefs(ctx.sql, ctx.tenant)
  const links = await loadLabelLinks(ctx.sql, ctx.tenant)
  return dataReply({ issue: issueNode(refs, row, labelsOf(links, row.id)) })
}

export const issueChildren: Op = async (ctx, vars) => {
  const rows = issuesWhere(ctx, 'parentId = ? ORDER BY seq ASC', idOf(pyDictOr(vars).issueId))
  const children = rows.map((row) => ({
    id: row.id,
    identifier: row.identifier,
    title: issueTitle(row),
  }))
  return dataReply({ issue: { children: connection(children, vars) } })
}

// One comment by its id, with its issue, as Linear's comment(id:) answers.
export const commentById: Op = async (ctx, vars) => {
  const id = idOf(pyDictOr(vars).id)
  const row =
    id === null
      ? null
      : one<Comment>(ctx.sql, `${COMMENT} WHERE tenant = ? AND id = ?`, ctx.tenant, id)
  if (row === null) return dataReply({ comment: null })
  const refs = await loadRefs(ctx.sql, ctx.tenant)
  const parent = await issueById(ctx, row.issueId)
  const node = commentNode(refs, row) as Record<string, JsonValue>
  return dataReply({
    comment: {
      ...node,
      issue: parent === null ? null : { id: parent.id, identifier: parent.identifier },
    },
  })
}

// An issue's moves from state to state, the newest first, as Linear answers a
// page asked for by `first`.
export const issueHistory: Op = async (ctx, vars) => {
  const row = await issueById(ctx, idOf(pyDictOr(vars).issueId ?? pyDictOr(vars).id))
  if (row === null) return dataReply({ issue: null })
  const moves = all<IssueHistory>(
    ctx.sql,
    `${HISTORY} WHERE tenant = ? AND issueId = ? ORDER BY julianday(createdAt) DESC, seq DESC`,
    ctx.tenant,
    row.id,
  )
  const refs = await loadRefs(ctx.sql, ctx.tenant)
  return dataReply({
    issue: {
      id: row.id,
      history: connection(
        moves.map((move) => historyNode(refs, move)),
        vars,
      ),
    },
  })
}

export const issueComments: Op = async (ctx, vars) => {
  const row = await issueById(ctx, idOf(pyDictOr(vars).issueId ?? pyDictOr(vars).id))
  if (row === null) return dataReply({ issue: null })
  const rows = all<Comment>(
    ctx.sql,
    `${COMMENT} WHERE tenant = ? AND issueId = ? ORDER BY seq ASC`,
    ctx.tenant,
    row.id,
  )
  const refs = await loadRefs(ctx.sql, ctx.tenant)
  return dataReply({
    issue: {
      comments: connection(
        rows.map((c) => commentNode(refs, c)),
        vars,
      ),
    },
  })
}

export const issueLookup: Op = async (ctx, vars) => {
  const v = pyDictOr(vars)
  const filter = pyDictOr(v.filter)
  const teamFilter = pyDictOr(filter.team)
  const teamIds = idFilterValues(pyDictOr(teamFilter.id))
  const teamKeyRaw = pyDictOr(teamFilter.key).eq ?? v.teamKey
  const teamKey = idOf(teamKeyRaw)
  const projects = idFilterValues(pyDictOr(pyDictOr(filter.project).id))
  const num = integerFilter(pyDictOr(filter.number).eq ?? v.number)

  let allowedTeams: string[] | null = teamIds
  if (teamKey !== null) {
    const keyIds = all<Team>(
      ctx.sql,
      `${TEAM} WHERE tenant = ? AND "key" = ?`,
      ctx.tenant,
      teamKey,
    ).map((t) => t.id)
    allowedTeams = allowedTeams === null ? keyIds : allowedTeams.filter((id) => keyIds.includes(id))
  }

  let rows: Issue[] = []
  if (num.valid) {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (allowedTeams !== null) {
      clauses.push('teamId IN (SELECT value FROM json_each(?))')
      params.push(JSON.stringify(allowedTeams))
    }
    if (projects !== null) {
      clauses.push('projectId IN (SELECT value FROM json_each(?))')
      params.push(JSON.stringify(projects))
    }
    if (num.value !== null) {
      clauses.push('number = ?')
      params.push(num.value)
    }
    rows =
      clauses.length === 0
        ? all<Issue>(ctx.sql, `${ISSUE} WHERE tenant = ? ORDER BY seq ASC`, ctx.tenant)
        : issuesWhere(ctx, `${clauses.join(' AND ')} ORDER BY seq ASC`, ...params)
  }
  return dataReply({ issues: await issueConnection(ctx, rows, vars) })
}

async function everyone(ctx: Parameters<Op>[0]): Promise<User[]> {
  const teams = await loadTeams(ctx.sql, ctx.tenant)
  return byTeamThenSeq(
    usersWhere(ctx.sql, 'tenant = ? ORDER BY seq ASC', ctx.tenant),
    teamSeqOf(teams),
  )
}

// Whose key this is: a user's email is their key, and any other is no one's.
async function holderOf(ctx: Parameters<Op>[0]): Promise<User | undefined> {
  const key = ctx.headers.authorization
  return (await everyone(ctx)).find((user) => user.email !== null && user.email === key)
}

// A write's time: the one the goldens spell, or the clock's once it runs or an
// epoch started it.
const stampOf = (ctx: Parameters<Op>[0]): string =>
  ctx.clock.running || ctx.clock.pinned ? ctx.clock.nowIso() : WRITE_STAMP

// A write's time to an issue, never before a date the issue or its last move
// has: a world's rows or a clock set back may give one later than now, where
// Linear's time only runs on.
function stampAfterMoves(ctx: Ctx, issueId: string): string {
  const stamp = stampOf(ctx)
  const dates = ['createdAt', 'startedAt', 'completedAt', 'canceledAt'].map(
    (key) => `SELECT ${key} FROM Issue WHERE tenant = ?1 AND id = ?2`,
  )
  const later = one<{ at: string }>(
    ctx.sql,
    'SELECT at FROM (SELECT createdAt AS at FROM IssueHistory WHERE tenant = ?1 AND issueId = ?2 ' +
      `UNION ALL ${dates.join(' UNION ALL ')}) ` +
      'WHERE julianday(at) > julianday(?3) ORDER BY julianday(at) DESC LIMIT 1',
    ctx.tenant,
    issueId,
    stamp,
  )
  return later?.at ?? stamp
}

// The state an issue is in, for its history: the id a read renders, and
// none for a stored value that is no id. Unlike refValue it never raises on
// a list or dict the inbox kept, so recording a move cannot fail the write
// that repairs one, nor a duplicate relation after its rows are written.
function stateOf(issue: Issue): string | null {
  const map = readRaw(issue.raw)
  const state = 'stateId' in map ? map.stateId : issue.stateId
  return typeof state === 'string' ? state : null
}

type Times = Pick<Issue, 'startedAt' | 'completedAt' | 'canceledAt'>

// When an issue in this state began, ended and was canceled, as live Linear
// answered on 2026-12-22: going back before the start clears startedAt, leaving
// a completed or a canceled state clears that state's time, and an issue that
// goes straight to a completed state has no startedAt.
function timesIn(ctx: Parameters<Op>[0], stateId: string | null, at: string, held?: Times): Times {
  const type =
    one<{ type: string | null }>(
      ctx.sql,
      'SELECT type FROM WorkflowState WHERE tenant = ? AND id = ?',
      ctx.tenant,
      stateId,
    )?.type ?? ''
  const startedAt = held?.startedAt ?? (type === 'started' ? at : null)
  return {
    startedAt:
      stateId === null || ['triage', 'backlog', 'unstarted'].includes(type) ? null : startedAt,
    completedAt: type === 'completed' ? (held?.completedAt ?? at) : null,
    canceledAt: ['canceled', 'duplicate'].includes(type) ? (held?.canceledAt ?? at) : null,
  }
}

// Note a move of an issue's state in its history and its times, unless it
// stays put. A world may state moves of its own, under any id and place.
async function recordMove(
  ctx: Parameters<Op>[0],
  issue: Issue,
  to: string | null,
  at: string,
): Promise<void> {
  const from = stateOf(issue)
  if (from === to) return
  update(ctx.sql, 'Issue', { ...timesIn(ctx, to, at, issue) }, { tenant: ctx.tenant, id: issue.id })
  const held = one<{ n: number; last: number | null }>(
    ctx.sql,
    'SELECT COUNT(*) AS n, MAX(seq) AS last FROM IssueHistory WHERE tenant = ? AND issueId = ?',
    ctx.tenant,
    issue.id,
  )
  const idAt = (place: number): string => `${issue.id}-move-${String(place)}`
  const taken = 'SELECT 1 FROM IssueHistory WHERE tenant = ? AND id = ?'
  let place = (held?.n ?? 0) + 1
  while (one(ctx.sql, taken, ctx.tenant, idAt(place)) !== null) place += 1
  exec(
    ctx.sql,
    'INSERT INTO IssueHistory (tenant, id, issueId, fromStateId, toStateId, actorId, createdAt, seq) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ctx.tenant,
    idAt(place),
    issue.id,
    from,
    to,
    (await holderOf(ctx))?.id ?? null,
    at,
    (held?.last ?? -1) + 1,
  )
}

// A key that is no one's reads as the first user's.
export const viewer: Op = async (ctx) => {
  const first = (await holderOf(ctx)) ?? (await everyone(ctx))[0]
  return first === undefined
    ? errorsReply('Authentication required')
    : dataReply({ viewer: userNode(first) })
}

// Linear assigns an issue only to someone it knows.
async function strangeAssignee(
  ctx: Parameters<Op>[0],
  input: Record<string, JsonValue>,
): Promise<boolean> {
  const id = input.assigneeId
  return typeof id === 'string' && !(await everyone(ctx)).some((user) => user.id === id)
}

export const userLookup: Op = async (ctx, vars) => {
  const v = pyDictOr(vars)
  const emailFilter = pyDictOr(pyDictOr(v.filter).email)
  const hasEmailFilter = Object.hasOwn(emailFilter, 'eq') || Object.hasOwn(v, 'email')
  const email = (Object.hasOwn(emailFilter, 'eq') ? emailFilter.eq : v.email) ?? null
  const rows = await everyone(ctx)
  const matched = hasEmailFilter ? rows.filter((user) => (user.email ?? null) === email) : rows
  return dataReply({ users: connection(matched.map(userNode), vars) })
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

// What Linear's search finds, as the real one answered. Any of the words finds a
// text, in any form, and a word asked alone also by its start ("lines" finds
// "linear"). Quoted words stand together. It can miss a word inside a link, so
// this always does.
function searchFinds(text: string, term: string): boolean {
  const held = wordsOf(text.replace(/\S*:\/\/\S*/g, ' '))
  const asked = wordsOf(term)
  if (term.startsWith('"')) return ` ${held.join(' ')}`.includes(` ${asked.join(' ')}`)
  const start = (word: string): string => {
    const root = stem(word)
    return root.length > 2 && word.startsWith(root) ? root : word
  }
  return asked.some((word) =>
    held.some(
      (one) => stem(one) === stem(word) || (asked.length === 1 && one.startsWith(start(word))),
    ),
  )
}

// A falsy `first` means the default, so a first of 0 is 50 rather than an
// empty page, and a value that is not a number raises in the length comparison
// (pyGe). The scan stops as soon as the page is full, which for a match over
// every issue is the same set as filtering and slicing.
//
// The row order is the GLOBAL insertion order (Issue.seq, renumbered across
// teams by afterRows), not the per-team one: a newly created issue is last
// overall, and `first` therefore selects a different SET of rows than a
// team-major order would.
export const issueSearch: Op = async (ctx, vars) => {
  const v = pyDictOr(vars)
  const term = pyStrOr(v.term).trim().toLowerCase()
  const limit = pyTruthy(v.first) ? (v.first as JsonValue) : 50
  const filter = pyDictOr(v.filter).team
  const refs = await loadRefs(ctx.sql, ctx.tenant)
  const teams =
    filter == null
      ? null
      : new Set(
          Array.from(refs.teams.values())
            .filter((team) => matchesTeam(team, pyDictOr(filter)))
            .map((team) => team.id),
        )
  const rows = all<Issue>(ctx.sql, `${ISSUE} WHERE tenant = ? ORDER BY seq ASC`, ctx.tenant).filter(
    (row) => teams === null || teams.has(row.teamId),
  )
  const named = rows.filter((row) => row.identifier?.toLowerCase() === term)
  const said = new Map<string, string>()
  if (v.includeComments === true) {
    for (const { issueId, body } of all<Comment>(
      ctx.sql,
      `${COMMENT} WHERE tenant = ?`,
      ctx.tenant,
    ))
      said.set(issueId, `${said.get(issueId) ?? ''} ${body ?? ''}`)
  }
  const nodes: JsonValue[] = []
  for (const row of named.length > 0 ? named : rows) {
    const number = row.identifier?.split('-')[1] ?? ''
    const text = `${pyJoinPart(issueTitle(row))} ${pyJoinPart(issueDescription(row))} ${number}`
    if (named.length > 0 || searchFinds(`${text} ${said.get(row.id) ?? ''}`, term))
      nodes.push(searchNode(refs, row))
    if (pyGe(nodes.length, limit)) break
  }
  return dataReply({ searchIssues: { nodes } })
}

// The five reference ids a create accepts and an update does not. They are
// stored exactly as handed over, so an id that names nothing is stored and
// renders null later.
const CREATE_REFS = [
  'stateId',
  'projectId',
  'cycleId',
  'assigneeId',
  'creatorId',
  'dueDate',
  'parentId',
] as const

// The workspace's url key: the fixture's organization, else config's.
function urlKeyOf(ctx: Ctx): string {
  const org = one<{ urlKey: string }>(
    ctx.sql,
    'SELECT urlKey FROM Organization WHERE tenant = ?',
    ctx.tenant,
  )
  return org?.urlKey ?? URL_KEY
}

// How Linear links an issue: https://linear.app/<urlKey>/issue/<KEY>/<slug>.
function issueUrl(ctx: Ctx, identifier: string, title: string): string {
  const slug = slugOf(title)
  const base = `https://linear.app/${urlKeyOf(ctx)}/issue/${identifier}`
  return slug === '' ? base : `${base}/${slug}`
}

// Where Linear files an issue made with no state: the team's default state,
// its first backlog state, or its first unstarted one when it keeps no
// backlog.
function defaultStateOf(ctx: Ctx, teamId: string): string | null {
  for (const type of ['backlog', 'unstarted']) {
    const found = one<{ id: string }>(
      ctx.sql,
      'SELECT id FROM WorkflowState WHERE tenant = ? AND teamId = ? AND type = ? ' +
        'ORDER BY seq ASC LIMIT 1',
      ctx.tenant,
      teamId,
      type,
    )
    if (found !== null) return found.id
  }
  return null
}

// Linear's refusals of an estimate. It takes 0 only on a team set to allow it,
// which a world does not state.
function estimateRefusal(input: Record<string, JsonValue>): Reply | null {
  const { estimate } = input
  if (estimate === undefined || estimate === null) return null
  if (typeof estimate !== 'number' || !Number.isInteger(estimate)) {
    const value = JSON.stringify(estimate)
    return errorsReply(
      `Variable "$input" got invalid value ${value} at "input.estimate"; ` +
        `Int cannot represent non-integer value: ${value}`,
    )
  }
  if (estimate === 0) {
    return errorsReply('invalid issue estimate', "Team doesn't allow estimates to be 0.")
  }
  if (estimate > 0 && estimate <= 64) return null
  const bound = estimate < 0 ? 'less than 0' : 'greater than 64'
  return errorsReply('Argument Validation Error', `estimate must not be ${bound}.`)
}

function isDuplicateState(ctx: Ctx, stateId: JsonValue | undefined): boolean {
  if (typeof stateId !== 'string') return false
  const where = `${STATE} WHERE tenant = ? AND id = ? AND type = ? LIMIT 1`
  return one<WorkflowState>(ctx.sql, where, ctx.tenant, stateId, 'duplicate') !== null
}

export const issueCreate: Op = async (ctx, vars) => {
  const input = pyDictOr(pyDictOr(vars).input)
  const teamId = idOf(input.teamId)
  const team =
    teamId === null
      ? null
      : one<Team>(ctx.sql, `${TEAM} WHERE tenant = ? AND id = ?`, ctx.tenant, teamId)
  if (team === null) return errorsReply('team not found')
  if (await strangeAssignee(ctx, input)) return errorsReply('Entity not found: User')
  const refused = estimateRefusal(input)
  if (refused !== null) return refused
  if (isDuplicateState(ctx, input.stateId)) {
    return errorsReply('invalid state', 'Cannot create an issue in a duplicate state.')
  }
  // Every field is read before the first write, so a value that raises leaves
  // nothing behind. teamId is the ONLY id examined here; the five reference
  // ids are stored as handed over and examined when a later read renders them,
  // so a list in one of those slots creates the issue and then breaks every
  // read of it.
  const raw: RawMap = {}
  const title = stage(raw, 'title', 'title' in input ? input.title : '', isNaturalString)
  const description = stage(
    raw,
    'description',
    'description' in input ? input.description : '',
    isNaturalString,
  )
  const priority = stage(raw, 'priority', input.priority ?? null, isNaturalInt)
  const refIds: Record<string, string | null> = {}
  for (const key of CREATE_REFS) {
    refIds[key] = stage(raw, key, input[key] ?? null, isNaturalString) as string | null
  }
  const labelIds = pyList('labelIds' in input ? input.labelIds : [])
  if (plainLabels(labelIds) === null) raw.labelIds = labelIds
  const id = ctx.minter.mint('iss')
  // COALESCE(MAX(number), 0) + 1: the aggregate over a team with no issues at
  // all is null, not 0, and the first issue on an empty team is PLAT-1.
  const top = one<{ n: number | null }>(
    ctx.sql,
    'SELECT MAX(number) AS n FROM Issue WHERE tenant = ? AND teamId = ?',
    ctx.tenant,
    team.id,
  )
  const number = (top?.n ?? 0) + 1
  const stamp = stampOf(ctx)
  const identifier = `${team.key}-${String(number)}`
  const stateId =
    (input.stateId ?? null) === null ? defaultStateOf(ctx, team.id) : (refIds.stateId ?? null)
  const times = timesIn(ctx, stateId, stamp)
  exec(
    ctx.sql,
    'INSERT INTO Issue (tenant, id, teamId, identifier, number, title, description, priority, ' +
      'estimate, raw, url, createdAt, updatedAt, startedAt, completedAt, canceledAt, stateId, ' +
      'projectId, cycleId, assigneeId, creatorId, dueDate, parentId, seq) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ctx.tenant,
    id,
    team.id,
    identifier,
    number,
    title as string | null,
    description as string | null,
    priority as number | null,
    (input.estimate ?? null) as number | null,
    writeRaw(raw),
    issueUrl(ctx, identifier, typeof title === 'string' ? title : ''),
    stamp,
    stamp,
    times.startedAt,
    times.completedAt,
    times.canceledAt,
    stateId,
    refIds.projectId ?? null,
    refIds.cycleId ?? null,
    refIds.assigneeId ?? null,
    refIds.creatorId ?? (await holderOf(ctx))?.id ?? null,
    refIds.dueDate ?? null,
    refIds.parentId ?? null,
    await nextIssueSeq(ctx.sql, ctx.tenant),
  )
  await writeLabelLinks(ctx.sql, ctx.tenant, id, plainLabels(labelIds) ?? [])
  return dataReply({ issueCreate: { success: true, issue: { id, identifier } } })
}

// The updatable fields, and the list is not the create's list: cycleId and
// creatorId are settable at create and not afterwards. A key that is absent
// leaves the column alone; a key present with null clears it.
const UPDATABLE = [
  'title',
  'description',
  'stateId',
  'assigneeId',
  'priority',
  'estimate',
  'projectId',
  'dueDate',
  'parentId',
] as const

export const issueUpdate: Op = async (ctx, vars) => {
  const v = pyDictOr(vars)
  const row = await issueById(ctx, idOf(v.id))
  if (row === null) return errorsReply('issue not found')
  const input = pyDictOr(v.input)
  if (await strangeAssignee(ctx, input)) return errorsReply('Entity not found: User')
  const refused = estimateRefusal(input)
  if (refused !== null) return refused
  if (
    isDuplicateState(ctx, input.stateId) &&
    (one<{ n: number }>(
      ctx.sql,
      'SELECT COUNT(*) AS n FROM IssueRelation WHERE tenant = ? AND issueId = ? AND type = ?',
      ctx.tenant,
      row.id,
      'duplicate',
    )?.n ?? 0) === 0
  )
    return errorsReply(
      'missing duplicate relation',
      'Issues can only be moved to a duplicate state when a duplicate issue relation exists.',
    )
  const raw = readRaw(row.raw)
  const stamp = stampAfterMoves(ctx, row.id)
  const sets = ['updatedAt = ?']
  const values: SQLInputValue[] = [stamp]
  for (const key of UPDATABLE) {
    if (!(key in input)) continue
    const natural = key === 'priority' || key === 'estimate' ? isNaturalInt : isNaturalString
    sets.push(`${key} = ?`)
    values.push(stage(raw, key, input[key] ?? null, natural) as string | number | null)
  }
  // labelIds is stored verbatim, so an update may leave a value that is not a
  // list at all behind for the render to iterate and raise on.
  if ('labelIds' in input) {
    const supplied = input.labelIds ?? null
    if (Array.isArray(supplied)) await applyLabels(ctx, raw, row.id, supplied)
    else {
      raw.labelIds = supplied
      await writeLabelLinks(ctx.sql, ctx.tenant, row.id, [])
    }
  }
  sets.push('raw = ?')
  values.push(writeRaw(raw))
  changeOne(
    ctx.sql,
    `UPDATE Issue SET ${sets.join(', ')} WHERE tenant = ? AND id = ?`,
    ...values,
    ctx.tenant,
    row.id,
  )
  if ('stateId' in input) {
    const after = await issueById(ctx, row.id)
    await recordMove(ctx, row, after === null ? null : stateOf(after), stamp)
  }
  return dataReply({
    issueUpdate: { success: true, issue: { id: row.id, identifier: row.identifier } },
  })
}

// A reply names the comment it answers as parentId, and lands on that
// comment's issue, so it may leave issueId out.
export const commentCreate: Op = async (ctx, vars) => {
  const input = pyDictOr(pyDictOr(vars).input)
  const parentId = idOf(input.parentId)
  const parent =
    parentId === null
      ? null
      : one<Comment>(ctx.sql, `${COMMENT} WHERE tenant = ? AND id = ?`, ctx.tenant, parentId)
  if (parentId !== null && parent === null) return errorsReply('comment not found')
  const row = await issueById(ctx, idOf(input.issueId) ?? parent?.issueId ?? null)
  if (row === null) return errorsReply('issue not found')
  if (parent !== null && parent.issueId !== row.id)
    return errorsReply('the parent comment is on another issue')
  const id = ctx.minter.mint('cmt')
  const stamp = stampOf(ctx)
  const identifier = row.identifier
  const raw: RawMap = {}
  const body = stage(raw, 'body', 'body' in input ? input.body : '', isNaturalString)
  const seq =
    one<{ n: number }>(
      ctx.sql,
      'SELECT COUNT(*) AS n FROM Comment WHERE tenant = ? AND issueId = ?',
      ctx.tenant,
      row.id,
    )?.n ?? 0
  exec(
    ctx.sql,
    'INSERT INTO Comment (tenant, id, issueId, body, raw, url, createdAt, updatedAt, userId, ' +
      'parentId, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ctx.tenant,
    id,
    row.id,
    body as string | null,
    writeRaw(raw),
    `${row.url ?? issueUrl(ctx, identifier ?? '', row.title ?? '')}#comment-${id.slice(0, 8)}`,
    stamp,
    stamp,
    (await holderOf(ctx))?.id ?? null,
    parentId,
    seq,
  )
  return dataReply({
    commentCreate: {
      success: true,
      comment: { id, issue: { id: row.id, identifier } },
    },
  })
}

export const commentUpdate: Op = async (ctx, vars) => {
  const v = pyDictOr(vars)
  const id = idOf(v.id)
  const row: Comment | null =
    id === null
      ? null
      : one<Comment>(ctx.sql, `${COMMENT} WHERE tenant = ? AND id = ?`, ctx.tenant, id)
  if (row === null) return errorsReply('comment not found')
  const input = pyDictOr(v.input)
  const raw = readRaw(row.raw)
  if ('body' in input) {
    const body = stage(raw, 'body', input.body ?? null, isNaturalString) as string | null
    changeOne(
      ctx.sql,
      'UPDATE Comment SET updatedAt = ?, body = ?, raw = ? WHERE tenant = ? AND id = ?',
      stampOf(ctx),
      body,
      writeRaw(raw),
      ctx.tenant,
      row.id,
    )
  } else {
    changeOne(
      ctx.sql,
      'UPDATE Comment SET updatedAt = ? WHERE tenant = ? AND id = ?',
      stampOf(ctx),
      ctx.tenant,
      row.id,
    )
  }
  const parent = await issueById(ctx, row.issueId)
  return dataReply({
    commentUpdate: {
      success: true,
      comment: {
        id: row.id,
        issue: { id: row.issueId, identifier: parent === null ? null : parent.identifier },
      },
    },
  })
}

function displayIssue(value: Issue | null): JsonValue {
  return value === null
    ? null
    : { id: value.id, identifier: value.identifier, title: issueTitle(value) }
}

async function relationNode(ctx: Ctx, row: IssueRelation): Promise<JsonValue> {
  const source = await issueById(ctx, row.issueId)
  const target = await issueById(ctx, row.relatedIssueId)
  return {
    id: row.id,
    type: row.type,
    issue: displayIssue(source),
    relatedIssue: displayIssue(target),
  }
}

async function relationPage(
  ctx: Ctx,
  vars: JsonValue | undefined,
  incoming: boolean,
): Promise<JsonValue> {
  const v = pyDictOr(vars)
  const parent = await issueById(ctx, idOf(v.issueId ?? v.id))
  if (parent === null) return null
  const rows = incoming
    ? relationsWhere(ctx, 'relatedIssueId = ? ORDER BY seq ASC', parent.id)
    : relationsWhere(ctx, 'issueId = ? ORDER BY seq ASC', parent.id)
  const cursor = asString(v.after)
  const offset = cursor === null ? 0 : rows.findIndex((row) => row.id === cursor) + 1
  const first = typeof v.first === 'number' ? v.first : 100
  const page = rows.slice(offset, offset + first)
  return {
    nodes: await Promise.all(page.map((row) => relationNode(ctx, row))),
    pageInfo: { hasNextPage: offset + first < rows.length, endCursor: page.at(-1)?.id ?? null },
  }
}

export const outgoingRelations: Op = async (ctx, vars) => {
  const page = await relationPage(ctx, vars, false)
  return dataReply({ issue: page === null ? null : { relations: page } })
}

export const incomingRelations: Op = async (ctx, vars) => {
  const page = await relationPage(ctx, vars, true)
  return dataReply({ issue: page === null ? null : { inverseRelations: page } })
}

export async function loadTeamNode(
  ctx: Ctx,
  id: string | null,
): Promise<Record<string, JsonValue> | null> {
  if (id === null || id === '') return null
  const team = one<Team>(ctx.sql, `${TEAM} WHERE tenant = ? AND id = ? LIMIT 1`, ctx.tenant, id)
  if (team === null) return null
  const states = all<WorkflowState>(
    ctx.sql,
    `${STATE} WHERE tenant = ? AND teamId = ? ORDER BY seq ASC`,
    ctx.tenant,
    team.id,
  )
  return teamNode(team, states) as Record<string, JsonValue>
}

export async function resolveIssueSummary(
  ctx: Ctx,
  id: string | null,
): Promise<{ id: string; identifier: string | null; title: JsonValue } | null> {
  const row = await issueById(ctx, id)
  if (row === null) return null
  return { id: row.id, identifier: row.identifier, title: issueTitle(row) }
}

export async function loadUserNode(
  ctx: Ctx,
  id: string | null,
): Promise<Record<string, JsonValue> | null> {
  if (id === null || id === '') return null
  const user = usersWhere(ctx.sql, 'tenant = ? AND id = ? LIMIT 1', ctx.tenant, id)[0]
  return user === undefined ? null : (userNode(user) as Record<string, JsonValue>)
}

export async function loadCommentNode(
  ctx: Ctx,
  id: string | null,
): Promise<Record<string, JsonValue> | null> {
  if (id === null || id === '') return null
  const reply = await commentById(ctx, { id })
  const body = reply.body
  if (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    !Buffer.isBuffer(body) &&
    body.data !== null &&
    typeof body.data === 'object' &&
    !Array.isArray(body.data) &&
    body.data.comment !== null &&
    typeof body.data.comment === 'object' &&
    !Array.isArray(body.data.comment)
  ) {
    return body.data.comment
  }
  return null
}

export const createRelation: Op = async (ctx, vars) => {
  const input = pyDictOr(pyDictOr(vars).input)
  const source = await issueById(ctx, idOf(input.issueId))
  const target = await issueById(ctx, idOf(input.relatedIssueId))
  const type = asString(input.type)
  if (source === null || target === null) return errorsReply('issue not found')
  if (source.id === target.id) return errorsReply('an issue cannot relate to itself')
  if (type === null || !['blocks', 'related', 'duplicate'].includes(type))
    return errorsReply('invalid relation type')
  const existing =
    type === 'duplicate'
      ? relationsWhere(ctx, 'issueId = ? AND type = ? LIMIT 1', source.id, type)
      : relationsWhere(
          ctx,
          'issueId = ? AND type = ? AND relatedIssueId = ? LIMIT 1',
          source.id,
          type,
          target.id,
        )
  if (existing.length > 0) return errorsReply('relation already exists')
  const top = one<{ n: number | null }>(
    ctx.sql,
    'SELECT MAX(seq) AS n FROM IssueRelation WHERE tenant = ?',
    ctx.tenant,
  )
  const seq = (top?.n ?? -1) + 1
  const id = ctx.minter.mint('rel')
  exec(
    ctx.sql,
    'INSERT INTO IssueRelation (tenant, id, issueId, relatedIssueId, type, seq) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
    ctx.tenant,
    id,
    source.id,
    target.id,
    type,
    seq,
  )
  const row = relationsWhere(ctx, 'id = ?', id)[0]
  if (row === undefined) throw new Error(`linear sim: relation ${id} vanished as it was made`)
  if (type === 'duplicate') {
    let stateId = one<{ id: string }>(
      ctx.sql,
      'SELECT id FROM WorkflowState WHERE tenant = ? AND teamId = ? AND type = ? LIMIT 1',
      ctx.tenant,
      source.teamId,
      'duplicate',
    )?.id
    if (stateId === undefined) {
      stateId = `duplicate_${source.teamId}`
      exec(
        ctx.sql,
        'INSERT INTO WorkflowState (tenant, id, teamId, name, type, seq) VALUES (?, ?, ?, ?, ?, ?)',
        ctx.tenant,
        stateId,
        source.teamId,
        'Duplicate',
        'duplicate',
        1000,
      )
    }
    const raw = readRaw(source.raw)
    delete raw.stateId
    const stamp = stampAfterMoves(ctx, source.id)
    changeOne(
      ctx.sql,
      'UPDATE Issue SET stateId = ?, raw = ?, updatedAt = ? WHERE tenant = ? AND id = ?',
      stateId,
      writeRaw(raw),
      stamp,
      ctx.tenant,
      source.id,
    )
    await recordMove(ctx, source, stateId, stamp)
  }
  return dataReply({
    issueRelationCreate: { success: true, issueRelation: await relationNode(ctx, row) },
  })
}

// Deletes a relation. An issue that was a duplicate goes to its team's default
// state, as live Linear moved one on 2026-12-22, and not back to where it was.
export const deleteRelation: Op = async (ctx, vars) => {
  const id = idOf(pyDictOr(vars).id)
  const row = id === null ? null : (relationsWhere(ctx, 'id = ? LIMIT 1', id)[0] ?? null)
  if (row === null) return errorsReply('relation not found')
  if (row.type === 'duplicate') {
    const source = await issueById(ctx, row.issueId)
    if (source !== null) {
      const raw = readRaw(source.raw)
      delete raw.stateId
      const stateId = defaultStateOf(ctx, source.teamId)
      const stamp = stampAfterMoves(ctx, source.id)
      changeOne(
        ctx.sql,
        'UPDATE Issue SET stateId = ?, raw = ?, updatedAt = ? WHERE tenant = ? AND id = ?',
        stateId,
        writeRaw(raw),
        stamp,
        ctx.tenant,
        row.issueId,
      )
      await recordMove(ctx, source, stateId, stamp)
    }
  }
  changeOne(ctx.sql, 'DELETE FROM IssueRelation WHERE tenant = ? AND id = ?', ctx.tenant, row.id)
  return dataReply({ issueRelationDelete: { success: true } })
}
