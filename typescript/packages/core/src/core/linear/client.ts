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

// Relation behavior adapted from schpet/linear-cli v3.1.0,
// 02571d34be662e5487204841fb80bf23ed79b4f0, ISC.
// Copyright (c) Peter Schilling and contributors.
// See licenses/third_party/schpet-linear-cli.txt for the permission notice.

import * as z from 'zod'
import type { LinearAccessor } from '../../accessor/linear.ts'
import { asObject, stringOf } from '../../utils/records.ts'

import { enoent, isAborting } from '../../errors/fs.ts'
import { LinearApiError } from './errors.ts'
import type { LinearTransport } from './graphql.ts'
import { connectionPages, nextCursor, paginateConnection } from './paginate.ts'
import {
  FILTERED_ISSUES_QUERY,
  INCOMING_RELATIONS_QUERY,
  OUTGOING_RELATIONS_QUERY,
  PROJECT_ISSUES_QUERY,
  RELATION_CREATE_MUTATION,
  RELATION_DELETE_MUTATION,
  RELATION_ISSUE_QUERY,
  COMMENT_TEAM_QUERY,
  ISSUE_TEAM_QUERY,
  COMMENT_CREATE_MUTATION,
  COMMENT_UPDATE_MUTATION,
  ISSUE_COMMENTS_QUERY,
  ISSUE_CONNECTIONS,
  ISSUE_DETAIL_FIELDS,
  COMMENT_LIST_QUERY,
  ISSUE_CREATE_MUTATION,
  ISSUE_LOOKUP_QUERY,
  ISSUE_QUERY,
  ISSUE_SEARCH_QUERY,
  ISSUE_UPDATE_MUTATION,
  TEAM_CYCLES_QUERY,
  TEAM_DOCUMENTS_QUERY,
  TEAM_ISSUES_QUERY,
  TEAM_LABELS_QUERY,
  TEAM_LIST_QUERY,
  TEAM_MEMBERS_QUERY,
  TEAM_PROJECTS_QUERY,
  USER_LOOKUP_QUERY,
  VIEWER_QUERY,
} from './queries.ts'

export async function listTeams(transport: LinearTransport): Promise<Record<string, unknown>[]> {
  return paginateConnection(transport, TEAM_LIST_QUERY, {}, ['teams'])
}

/** The teams the account shows: all of them, or those in `teamIds`. Mirrors Python's `filtered_teams`. */
export async function filteredTeams(accessor: LinearAccessor): Promise<Record<string, unknown>[]> {
  let teams = await listTeams(accessor.transport)
  if (accessor.teamIds !== null && accessor.teamIds.length > 0) {
    const allowed = new Set(accessor.teamIds)
    teams = teams.filter((t) => allowed.has(stringOf(t, 'id')))
  }
  return teams
}

export async function listTeamMembers(
  transport: LinearTransport,
  teamId: string,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  return paginateConnection(transport, TEAM_MEMBERS_QUERY, { teamId }, ['team', 'members'], limit)
}

export function listFilteredIssues(
  transport: LinearTransport,
  teamId: string,
  filters: Record<string, unknown>,
  priority: boolean,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  const sort: Record<string, unknown>[] = [{ workflowState: { order: 'Ascending' } }]
  if (priority) sort.push({ priority: { order: 'Descending', nulls: 'last' } })
  sort.push({ manual: { order: 'Ascending', nulls: 'last' } })
  const filter = { ...filters, team: { id: { eq: teamId } } }
  return paginateConnection(transport, FILTERED_ISSUES_QUERY, { filter, sort }, ['issues'], limit)
}

export function teamIssuePages(
  transport: LinearTransport,
  teamId: string,
  limit?: number,
): AsyncGenerator<Record<string, unknown>[]> {
  return connectionPages(transport, TEAM_ISSUES_QUERY, { teamId }, ['team', 'issues'], limit)
}

export async function listTeamIssues(
  transport: LinearTransport,
  teamId: string,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  const issues: Record<string, unknown>[] = []
  for await (const page of teamIssuePages(transport, teamId, limit)) issues.push(...page)
  return issues
}

export function projectIssuePages(
  transport: LinearTransport,
  teamId: string,
  projects: readonly string[],
): AsyncGenerator<Record<string, unknown>[]> {
  return connectionPages(
    transport,
    PROJECT_ISSUES_QUERY,
    { teamId, filter: { project: { id: { in: projects } } } },
    ['team', 'issues'],
    projects.length === 0 ? 0 : undefined,
  )
}

export function teamProjectPages(
  transport: LinearTransport,
  teamId: string,
  limit?: number,
): AsyncGenerator<Record<string, unknown>[]> {
  return connectionPages(transport, TEAM_PROJECTS_QUERY, { teamId }, ['team', 'projects'], limit)
}

export async function listTeamCycles(
  transport: LinearTransport,
  teamId: string,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  return paginateConnection(transport, TEAM_CYCLES_QUERY, { teamId }, ['team', 'cycles'], limit)
}

export async function listTeamLabels(
  transport: LinearTransport,
  teamId: string,
): Promise<Record<string, unknown>[]> {
  return paginateConnection(transport, TEAM_LABELS_QUERY, { teamId }, ['team', 'labels'])
}

export async function listTeamDocuments(
  transport: LinearTransport,
  teamId: string,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  return paginateConnection(transport, TEAM_DOCUMENTS_QUERY, { teamId }, ['documents'], limit)
}

export async function resolveTeam(
  accessor: LinearAccessor,
  keyOrId: string,
): Promise<Record<string, unknown>> {
  const teams = await filteredTeams(accessor)
  for (const team of teams) {
    if (
      [team.id, team.key, team.name].some(
        (key) => typeof key === 'string' && key.toLowerCase() === keyOrId.toLowerCase(),
      )
    )
      return team
  }
  throw enoent(keyOrId)
}

export async function getIssue(
  transport: LinearTransport,
  issueId: string,
): Promise<Record<string, unknown>> {
  const data = await transport.graphql(ISSUE_QUERY, { issueId })
  const issue = data.issue
  if (issue === null || issue === undefined || typeof issue !== 'object') {
    throw new LinearApiError(`issue not found: ${issueId}`)
  }
  return issue as Record<string, unknown>
}

export async function listIssueComments(
  transport: LinearTransport,
  issueId: string,
): Promise<Record<string, unknown>[]> {
  return paginateConnection(transport, ISSUE_COMMENTS_QUERY, { issueId }, ['issue', 'comments'])
}

export async function checkIssueScope(
  accessor: LinearAccessor,
  reference: string,
  comment = false,
): Promise<void> {
  const ids = accessor.teamIds
  if (ids === null || ids.length === 0) return
  const query = comment ? COMMENT_TEAM_QUERY : ISSUE_TEAM_QUERY
  const data = await accessor.transport.graphql(query, { id: reference })
  const issue = asObject(comment ? asObject(data.comment).issue : data.issue)
  if (!ids.includes(stringOf(asObject(issue.team), 'id'))) throw enoent(reference)
}

export async function resolveIssueId(
  transport: LinearTransport,
  issueId: string | null,
  issueKey: string | null,
): Promise<string> {
  if (issueId !== null && issueId !== '') return issueId
  if (issueKey === null || issueKey === '') {
    throw new Error('issue id or issue key is required')
  }
  const dash = issueKey.indexOf('-')
  if (dash === -1) throw new Error(`invalid issue key: ${issueKey}`)
  const teamKey = issueKey.slice(0, dash)
  const numberStr = issueKey.slice(dash + 1)
  if (!/^\d+$/.test(numberStr)) throw new Error(`invalid issue key: ${issueKey}`)
  const data = await transport.graphql(ISSUE_LOOKUP_QUERY, {
    teamKey,
    number: Number.parseFloat(numberStr),
  })
  const issuesField = data.issues
  const nodes =
    issuesField !== null && typeof issuesField === 'object'
      ? ((issuesField as Record<string, unknown>).nodes as Record<string, unknown>[] | undefined)
      : undefined
  const first = nodes?.[0]
  if (first === undefined) throw enoent(issueKey)
  const id = first.id
  if (typeof id !== 'string') throw enoent(issueKey)
  return id
}

/** The user the installed key acts as. */
export async function getViewer(transport: LinearTransport): Promise<Record<string, unknown>> {
  return (await transport.graphql(VIEWER_QUERY)).viewer as Record<string, unknown>
}

export async function resolveUserId(
  transport: LinearTransport,
  assigneeId: string | null,
  assigneeEmail: string | null,
): Promise<string> {
  if (assigneeId !== null && assigneeId !== '') return assigneeId
  if (assigneeEmail === null || assigneeEmail === '') {
    throw new Error('assignee id or assignee email is required')
  }
  const data = await transport.graphql(USER_LOOKUP_QUERY, { email: assigneeEmail })
  const usersField = data.users
  const nodes =
    usersField !== null && typeof usersField === 'object'
      ? ((usersField as Record<string, unknown>).nodes as Record<string, unknown>[] | undefined)
      : undefined
  const first = nodes?.[0]
  if (first === undefined) throw enoent(assigneeEmail)
  const id = first.id
  if (typeof id !== 'string') throw enoent(assigneeEmail)
  return id
}

/** The fields a create and an update both set, as Linear's inputs name them. */
export interface IssueFields {
  stateId?: string
  assigneeId?: string | null
  projectId?: string | null
  priority?: number
  labelIds?: string[]
  dueDate?: string | null
  parentId?: string | null
}

export interface IssueCreateInput {
  teamId: string
  title: string
  description?: string | null
  fields?: IssueFields
}

export async function issueCreate(
  transport: LinearTransport,
  input: IssueCreateInput,
): Promise<Record<string, unknown>> {
  if (input.teamId === '') {
    throw new Error('teamId is required')
  }
  const payload: Record<string, unknown> = {
    ...input.fields,
    title: input.title,
    teamId: input.teamId,
  }
  if (input.description !== undefined && input.description !== null && input.description !== '') {
    payload.description = input.description
  }
  const data = await transport.graphql(ISSUE_CREATE_MUTATION, { input: payload })
  const created = data.issueCreate as { issue?: { id?: string } } | undefined
  const id = created?.issue?.id
  if (typeof id !== 'string' || id === '') throw new LinearApiError('issueCreate returned no id')
  return getIssue(transport, id)
}

export interface IssueUpdateInput {
  issueId: string
  title?: string | null
  description?: string | null
  stateId?: string | null
  assigneeId?: string | null
  priority?: number | null
  projectId?: string | null
  labelIds?: readonly string[] | null
  fields?: IssueFields
}

export async function issueUpdate(
  transport: LinearTransport,
  input: IssueUpdateInput,
): Promise<Record<string, unknown>> {
  const payload: Record<string, unknown> = { ...input.fields }
  if (input.title !== undefined && input.title !== null) payload.title = input.title
  if (input.description !== undefined && input.description !== null) {
    payload.description = input.description
  }
  if (input.stateId !== undefined && input.stateId !== null) payload.stateId = input.stateId
  if (input.assigneeId !== undefined && input.assigneeId !== null) {
    payload.assigneeId = input.assigneeId
  }
  if (input.priority !== undefined && input.priority !== null) payload.priority = input.priority
  if (input.projectId !== undefined && input.projectId !== null) {
    payload.projectId = input.projectId
  }
  if (input.labelIds !== undefined && input.labelIds !== null) {
    payload.labelIds = [...input.labelIds]
  }
  if (Object.keys(payload).length === 0) {
    throw new Error('no updates provided')
  }
  await transport.graphql(ISSUE_UPDATE_MUTATION, { id: input.issueId, input: payload })
  return getIssue(transport, input.issueId)
}

export async function commentCreate(
  transport: LinearTransport,
  issueId: string,
  body: string,
): Promise<Record<string, unknown>> {
  const data = await transport.graphql(COMMENT_CREATE_MUTATION, { input: { issueId, body } })
  const created = data.commentCreate as
    | { comment?: { id?: string; issue?: { id?: string; identifier?: string } } }
    | undefined
  const comment = created?.comment ?? {}
  const issue = comment.issue ?? { id: issueId }
  for (const item of await listIssueComments(transport, issueId)) {
    if (item.id === comment.id) return { ...item, issue }
  }
  throw new LinearApiError("comment was created but is not among the issue's")
}

export async function commentUpdate(
  transport: LinearTransport,
  commentId: string,
  body: string,
): Promise<Record<string, unknown>> {
  const data = await transport.graphql(COMMENT_UPDATE_MUTATION, {
    id: commentId,
    input: { body },
  })
  const updated = data.commentUpdate as
    | { comment?: { id?: string; issue?: { id?: string } } }
    | undefined
  const comment = updated?.comment ?? {}
  const issueId = comment.issue?.id
  if (issueId !== undefined) {
    const comments = await listIssueComments(transport, issueId)
    for (const item of comments) {
      if (item.id === commentId) return { ...item, issue: comment.issue }
    }
  }
  return comment as Record<string, unknown>
}

export async function searchIssues(
  transport: LinearTransport,
  query: string,
  limit = 50,
  comments = false,
  teamId?: string,
  teamIds?: readonly string[] | null,
): Promise<Record<string, unknown>[]> {
  const variables: Record<string, unknown> = { term: query, first: limit }
  if (comments) variables.includeComments = true
  if (teamId) variables.filter = { team: { id: { eq: teamId } } }
  else if (teamIds && teamIds.length > 0) variables.filter = { team: { id: { in: teamIds } } }
  const data = await transport.graphql(ISSUE_SEARCH_QUERY, variables)
  const search = data.searchIssues
  const nodes =
    search !== null && typeof search === 'object'
      ? (search as Record<string, unknown>).nodes
      : undefined
  const valid =
    Array.isArray(nodes) &&
    nodes.every(
      (node: unknown) =>
        node !== null &&
        typeof node === 'object' &&
        typeof (node as Record<string, unknown>).id === 'string',
    )
  if (!valid) throw new LinearApiError('unexpected response from searchIssues')
  return nodes as Record<string, unknown>[]
}

export enum RelationType {
  BLOCKS = 'blocks',
  BLOCKED_BY = 'blocked-by',
  RELATED = 'related',
  DUPLICATE = 'duplicate',
}

const RELATION_DIRECTIONS: Record<RelationType, readonly [string, boolean]> = {
  [RelationType.BLOCKS]: ['blocks', false],
  [RelationType.BLOCKED_BY]: ['blocks', true],
  [RelationType.RELATED]: ['related', false],
  [RelationType.DUPLICATE]: ['duplicate', false],
}

export function relationInput(
  kind: RelationType,
  issueId: string,
  relatedIssueId: string,
): Record<'issueId' | 'relatedIssueId' | 'type', string> {
  const [type, reverse] = RELATION_DIRECTIONS[kind]
  return {
    issueId: reverse ? relatedIssueId : issueId,
    relatedIssueId: reverse ? issueId : relatedIssueId,
    type,
  }
}

const RELATION_ISSUE_SCHEMA = z.object({
  id: z.string().min(1),
  identifier: z.string(),
  title: z.string(),
})
const RELATION_SCHEMA = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  issue: RELATION_ISSUE_SCHEMA,
  relatedIssue: RELATION_ISSUE_SCHEMA,
})

export type Relation = z.infer<typeof RELATION_SCHEMA>

function relationIssue(value: unknown): z.infer<typeof RELATION_ISSUE_SCHEMA> {
  const result = RELATION_ISSUE_SCHEMA.safeParse(value)
  if (!result.success) throw new LinearApiError('unexpected issue in relation response')
  return result.data
}

export async function getRelationIssue(
  transport: LinearTransport,
  reference: string,
): Promise<z.infer<typeof RELATION_ISSUE_SCHEMA>> {
  const data = await transport.graphql(RELATION_ISSUE_QUERY, { issueId: reference })
  if (data.issue === null || data.issue === undefined) throw enoent(reference)
  return relationIssue(data.issue)
}

export async function listIssueRelations(
  transport: LinearTransport,
  issueId: string,
  incoming = false,
): Promise<Relation[]> {
  const field = incoming ? 'inverseRelations' : 'relations'
  const query = incoming ? INCOMING_RELATIONS_QUERY : OUTGOING_RELATIONS_QUERY
  let after: string | null = null
  const seen = new Set<string>()
  const nodes: Relation[] = []
  const pageSchema = z.object({
    nodes: z.array(RELATION_SCHEMA),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  })
  for (;;) {
    const data = await transport.graphql(query, { issueId, first: 100, after })
    if (data.issue === null || data.issue === undefined) throw enoent(issueId)
    const envelope = z.object({ [field]: pageSchema }).safeParse(data.issue)
    if (!envelope.success) throw new LinearApiError('unexpected relation page')
    const page = envelope.data[field]
    if (page === undefined) throw new LinearApiError('unexpected relation page')
    nodes.push(...page.nodes)
    after = nextCursor(page.pageInfo, seen, 'relation')
    if (after === null) return nodes
  }
}

async function relationMutation(
  transport: LinearTransport,
  query: string,
  variables: Record<string, unknown>,
  operation: 'create' | 'delete',
): Promise<Record<string, unknown>> {
  try {
    return await transport.graphql(query, variables)
  } catch (error) {
    if (
      isAborting(error) ||
      (error instanceof LinearApiError && (error.status === null || error.status < 500))
    )
      throw error
    const failure = new LinearApiError(
      `could not confirm ${operation} relation; the outcome is unknown, check relations before retrying`,
    )
    failure.cause = error
    throw failure
  }
}

export async function issueRelationCreate(
  transport: LinearTransport,
  payload: Record<string, string>,
): Promise<Relation> {
  const data = await relationMutation(
    transport,
    RELATION_CREATE_MUTATION,
    { input: payload },
    'create',
  )
  const result = z
    .object({ success: z.boolean(), issueRelation: z.unknown().optional() })
    .safeParse(data.issueRelationCreate)
  if (!result.success)
    throw new LinearApiError(
      'unexpected create relation response; the outcome is unknown, check relations before retrying',
    )
  if (!result.data.success) throw new LinearApiError('Linear did not create the relation')
  const created = RELATION_SCHEMA.safeParse(result.data.issueRelation)
  if (!created.success)
    throw new LinearApiError(
      'unexpected create relation response; the outcome is unknown, check relations before retrying',
    )
  if (
    created.data.type !== payload.type ||
    created.data.issue.id !== payload.issueId ||
    created.data.relatedIssue.id !== payload.relatedIssueId
  )
    throw new LinearApiError(
      'unexpected create relation response; the outcome is unknown, check relations before retrying',
    )
  return created.data
}

export async function issueRelationDelete(
  transport: LinearTransport,
  relationId: string,
): Promise<void> {
  const data = await relationMutation(
    transport,
    RELATION_DELETE_MUTATION,
    { id: relationId },
    'delete',
  )
  const result = z.object({ success: z.boolean() }).safeParse(data.issueRelationDelete)
  if (!result.success)
    throw new LinearApiError(
      'unexpected delete relation response; the outcome is unknown, check relations before retrying',
    )
  if (!result.data.success) throw new LinearApiError('Linear did not delete the relation')
}

function selection(name: string, more = false): string {
  let args = name === 'children' ? 'first: 250' : 'first: 50'
  if (more) args += ', after: $after'
  if (name === 'comments') args += ', orderBy: createdAt'
  return `${name}(${args}) { nodes { ${ISSUE_CONNECTIONS[name] ?? ''} } pageInfo { hasNextPage endCursor } }`
}

/** Load the issue and the first pages together. Follow only unfinished connections. */
export async function issueDetails(
  transport: LinearTransport,
  key: string,
  comments: boolean,
): Promise<Record<string, unknown> | null> {
  const operation = comments ? 'GetIssueDetailsWithComments' : 'GetIssueDetails'
  const names = Object.keys(ISSUE_CONNECTIONS).filter((name) => name !== 'comments' || comments)
  const parts = names.map((name) => selection(name))
  parts.splice(1, 0, 'parent { identifier title state { name color } }')
  const query = `query ${operation}($id: String!) { issue(id: $id) { ${ISSUE_DETAIL_FIELDS}${parts.join(' ')} } }`
  const data = await transport.graphql(query, { id: key })
  if (data.issue === null) return null
  const issue = data.issue as Record<string, unknown>
  for (const name of names) {
    let page = issue[name] as Record<string, unknown>
    const rows: unknown[] = []
    const seen = new Set<string>()
    for (;;) {
      rows.push(...(page.nodes as unknown[]))
      const after = nextCursor(page.pageInfo, seen, name)
      if (after === null) break
      const follow = `query IssueDetailsPage($id: String!, $after: String!) { issue(id: $id) { ${selection(name, true)} } }`
      const result = await transport.graphql(follow, { id: key, after })
      page = (result.issue as Record<string, Record<string, unknown>>)[name] ?? {}
    }
    issue[name] = rows
  }
  return issue
}

export async function commentList(
  transport: LinearTransport,
  key: string,
): Promise<Record<string, unknown>[]> {
  return paginateConnection(transport, COMMENT_LIST_QUERY, { id: key }, ['issue', 'comments'])
}
