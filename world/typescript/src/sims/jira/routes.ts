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

import { first, remove, select } from '../../engine/index.ts'
import type { Ctx, JsonValue, Reply, Route } from '../../engine/index.ts'
import {
  add,
  api,
  body,
  byId,
  drop,
  edit,
  fail,
  fields,
  get,
  integer,
  nextId,
  rows,
  text,
  url,
} from '../rest.ts'
import type { Fields } from '../rest.ts'
import { filterRows } from '../query.ts'

type Project = { id: string; key: string; name: string; description: string }
type Issue = {
  id: string
  key: string
  projectId: string
  summary: string
  description: string
  issuetype: string
  status: string
  priority: string
  assignee: string | null
  reporter: string
  labels: string
  created: string
  updated: string
}
type Comment = {
  id: string
  issueId: string
  body: string
  author: string
  created: string
  updated: string
}
type User = { id: string; displayName: string; emailAddress: string }
const statuses = ['To Do', 'In Progress', 'Done']
const actions = ['11', '21', '31']
const issueTypes = ['Task', 'Bug', 'Story', 'Epic'].map((name, index) => ({
  id: String(10001 + index),
  name,
  subtask: false,
}))
const issueFields = [
  'summary',
  'description',
  'project',
  'issuetype',
  'status',
  'priority',
  'labels',
  'assignee',
  'reporter',
  'created',
  'updated',
  'comment',
].map((id) => ({
  id,
  key: id,
  name: id === 'issuetype' ? 'Issue Type' : id.charAt(0).toUpperCase() + id.slice(1),
  custom: false,
  searchable: true,
  navigable: true,
  clauseNames: [id],
}))

function issueType(value: JsonValue): string {
  const name = reference(value)
  return (
    issueTypes.find((t) => t.id === name || t.name.toLowerCase() === name.toLowerCase())?.name ??
    name
  )
}
export function error(status: number, message: string): Reply {
  return { status, body: { errorMessages: [message], errors: {} } }
}
const handle = api(error)
function lookup<T>(ctx: Ctx, table: string, key: string): T | null {
  return first<T>(
    ctx.sql,
    table,
    'tenant = ? AND (id = ? OR key = ? COLLATE NOCASE)',
    ctx.tenant,
    key,
    key,
  )
}
function issue(ctx: Ctx): Issue {
  return (
    lookup<Issue>(ctx, 'JiraIssue', ctx.params.issueIdOrKey ?? '') ??
    fail(404, 'Issue does not exist')
  )
}
function user(ctx: Ctx, id: string): Fields {
  const found = byId<User>(ctx, 'JiraUser', id)
  return {
    accountId: id,
    displayName: found?.displayName ?? id,
    emailAddress: found?.emailAddress ?? '',
    active: true,
  }
}
function reference(value: JsonValue | undefined): string {
  if (typeof value === 'string') return value
  const o = fields(value)
  return text(o.accountId ?? o.key ?? o.name ?? o.id, 'identifier')
}
function project(ctx: Ctx, id: string): Project {
  return lookup<Project>(ctx, 'JiraProject', id) ?? fail(404, 'Project not found')
}
function projectView(ctx: Ctx, p: Project): Fields {
  return {
    id: p.id,
    key: p.key,
    name: p.name,
    description: p.description,
    self: url(ctx, `/rest/api/3/project/${p.id}`),
  }
}
function createProject(ctx: Ctx): Reply {
  const input = body(ctx)
  const key = text(input.key, 'key').toUpperCase()
  if (!/^[A-Z][A-Z0-9]+$/.test(key) || lookup(ctx, 'JiraProject', key))
    fail(400, 'Invalid or duplicate project key')
  const name = text(input.name, 'name')
  const made = add<Project>(ctx, 'JiraProject', {
    id: nextId(ctx, 'JiraProject', (n) => String(9999 + n)),
    key,
    name,
    description: String(input.description ?? ''),
  })
  return { status: 201, body: projectView(ctx, made) }
}
function rich(raw: string): JsonValue {
  if (raw.startsWith('{')) {
    try {
      return JSON.parse(raw) as JsonValue
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e
    }
  }
  return raw
}
function content(value: JsonValue | undefined): string {
  if (typeof value === 'string') return value
  if (fields(value).type !== 'doc') fail(400, 'Expected an Atlassian document')
  return JSON.stringify(value)
}
function changes(data: Fields) {
  if ('status' in data) fail(400, 'Use a transition to change status')
  if (
    data.labels !== undefined &&
    (!Array.isArray(data.labels) || data.labels.some((l) => typeof l !== 'string'))
  )
    fail(400, 'Invalid labels')
  return {
    summary: data.summary === undefined ? undefined : text(data.summary, 'summary'),
    description:
      data.description === undefined
        ? undefined
        : data.description === null
          ? ''
          : content(data.description),
    issuetype: data.issuetype === undefined ? undefined : issueType(data.issuetype),
    assignee: data.assignee == null ? data.assignee : reference(data.assignee),
    reporter: data.reporter === undefined ? undefined : reference(data.reporter),
    priority: data.priority === undefined ? undefined : reference(data.priority),
    labels: data.labels === undefined ? undefined : JSON.stringify(data.labels),
  }
}
function identity(ctx: Ctx, row: Issue): Fields {
  return { id: row.id, key: row.key, self: url(ctx, `/rest/api/3/issue/${row.id}`) }
}
function createIssue(ctx: Ctx): Reply {
  const data = fields(body(ctx).fields)
  const p = project(ctx, reference(data.project))
  const values = changes(data)
  if (!values.summary) fail(400, 'summary is required')
  const key = nextKey(ctx, p)
  const id = nextId(ctx, 'JiraIssue', (n) => String(9999 + n))
  const created = ctx.clock.nowIso()
  const row = add<Issue>(ctx, 'JiraIssue', {
    ...values,
    id,
    key,
    projectId: p.id,
    created,
    updated: created,
  })
  return { status: 201, body: identity(ctx, row) }
}
function nextKey(ctx: Ctx, p: Project): string {
  const existing = select<Issue>(
    ctx.sql,
    'JiraIssue',
    'tenant = ? AND projectId = ?',
    ctx.tenant,
    p.id,
  )
  const largest = existing.reduce((n, r) => {
    const suffix = Number(r.key.slice(p.key.length + 1))
    return Number.isSafeInteger(suffix) ? Math.max(n, suffix) : n
  }, 0)
  const number = ctx.minter.next('key:' + p.id, largest)
  return p.key + '-' + String(number)
}
function comments(ctx: Ctx, i: Issue): Fields[] {
  return select<Comment>(
    ctx.sql,
    'JiraComment',
    'tenant = ? AND issueId = ? ORDER BY seq',
    ctx.tenant,
    i.id,
  ).map((row) => commentView(ctx, row))
}
function commentView(ctx: Ctx, row: Comment): Fields {
  return {
    id: row.id,
    self: url(ctx, `/rest/api/3/issue/${row.issueId}/comment/${row.id}`),
    body: rich(row.body),
    author: user(ctx, row.author),
    created: row.created,
    updated: row.updated,
  }
}
function view(ctx: Ctx, i: Issue, withComments = false): Fields {
  const result: Fields = {
    summary: i.summary,
    description: i.description ? rich(i.description) : null,
    project: projectView(ctx, project(ctx, i.projectId)),
    issuetype: issueTypes.find((t) => t.name === i.issuetype) ?? { name: i.issuetype },
    status: { name: i.status },
    priority: { name: i.priority },
    labels: JSON.parse(i.labels) as JsonValue,
    assignee: i.assignee ? user(ctx, i.assignee) : null,
    reporter: user(ctx, i.reporter),
    created: i.created,
    updated: i.updated,
  }
  if (withComments) {
    const all = comments(ctx, i)
    result.comment = { comments: all, startAt: 0, total: all.length, maxResults: all.length }
  }
  return { ...identity(ctx, i), fields: result }
}
function search(ctx: Ctx): Reply {
  const data = { ...Object.fromEntries(ctx.query), ...body(ctx) }
  const projects = new Map(rows<Project>(ctx, 'JiraProject').map((p) => [p.id, p.key]))
  const found = filterRows(
    rows<Issue>(ctx, 'JiraIssue'),
    String(data.jql ?? ''),
    (i) => ({
      project: projects.get(i.projectId) ?? '',
      key: i.key,
      issuekey: i.key,
      summary: i.summary,
      description: i.description,
      text: i.summary + ' ' + i.description,
      status: i.status,
      priority: i.priority,
      issuetype: i.issuetype,
      type: i.issuetype,
      assignee: i.assignee,
      reporter: i.reporter,
      labels: JSON.parse(i.labels) as JsonValue,
      created: i.created,
      updated: i.updated,
    }),
    ['=', '!=', 'in', '~', '>', '<', '>=', '<='],
  )
  const startAt = integer(data.nextPageToken ?? data.startAt, 0)
  const maxResults = integer(data.maxResults, 50, 1, 1000)
  const issues = found.slice(startAt, startAt + maxResults).map((i) => view(ctx, i))
  const next = startAt + issues.length
  return {
    status: 200,
    body: ctx.url.pathname.endsWith('/jql')
      ? {
          issues,
          isLast: next >= found.length,
          ...(next < found.length ? { nextPageToken: String(next) } : {}),
        }
      : { issues, startAt, maxResults, total: found.length },
  }
}
function updateIssue(ctx: Ctx): Reply {
  const i = issue(ctx)
  const values = fields(body(ctx).fields)
  if ('project' in values) fail(400, 'Moving issues is unsupported')
  const changed = edit<Issue>(ctx, 'JiraIssue', i.id, {
    ...changes(values),
    updated: ctx.clock.nowIso(),
  })
  return ctx.query.get('returnIssue') === 'true'
    ? { status: 200, body: view(ctx, changed) }
    : { status: 204 }
}
function transition(ctx: Ctx): Reply {
  const i = issue(ctx)
  const input = body(ctx)
  const action = fields(input.transition)
  const status = statuses[actions.indexOf(String(action.id))]
  if (!status || status === i.status) fail(400, 'Invalid transition')
  edit(ctx, 'JiraIssue', i.id, {
    ...changes(fields(input.fields ?? {})),
    status,
    updated: ctx.clock.nowIso(),
  })
  return { status: 204 }
}
function comment(ctx: Ctx): Comment {
  const i = issue(ctx)
  const c = get<Comment>(ctx, 'JiraComment', ctx.params.id ?? '')
  if (c.issueId !== i.id) fail(404, 'Comment not found')
  return c
}
function addComment(ctx: Ctx): Reply {
  const i = issue(ctx)
  const value = content(body(ctx).body)
  if (!value) fail(400, 'Comment body is required')
  const created = ctx.clock.nowIso()
  const row = add<Comment>(ctx, 'JiraComment', {
    id: nextId(ctx, 'JiraComment', (n) => String(10000 + n)),
    issueId: i.id,
    body: value,
    created,
    updated: created,
  })
  edit(ctx, 'JiraIssue', i.id, { updated: created })
  return { status: 201, body: commentView(ctx, row) }
}
export function routes(): Route[] {
  return ['/rest/api/3', '/rest/api/2'].flatMap((base) => {
    const item = base + '/issue/:issueIdOrKey'
    const path = item + '/comment'
    return [
      handle('GET', base + '/serverInfo', (ctx) => ({
        status: 200,
        body: {
          baseUrl: url(ctx, ''),
          deploymentType: 'Cloud',
          version: '1001.0.0',
          versionNumbers: [1001, 0, 0],
          serverTitle: 'Simworld Jira',
        },
      })),
      handle('GET', base + '/field', () => ({ status: 200, body: issueFields })),
      handle('GET', base + '/issuetype', () => ({ status: 200, body: issueTypes })),
      handle('GET', base + '/myself', (ctx) => ({ status: 200, body: user(ctx, 'me') })),
      handle('GET', base + '/user/search', (ctx) => ({
        status: 200,
        body: rows<User>(ctx, 'JiraUser')
          .filter((u) =>
            (u.displayName + ' ' + u.emailAddress)
              .toLowerCase()
              .includes((ctx.query.get('query') ?? '').toLowerCase()),
          )
          .map((u) => user(ctx, u.id)),
      })),
      handle('GET', base + '/project', (ctx) => ({
        status: 200,
        body: rows<Project>(ctx, 'JiraProject').map((p) => projectView(ctx, p)),
      })),
      handle('POST', base + '/project', createProject),
      handle('GET', base + '/project/search', (ctx) => {
        const all = rows<Project>(ctx, 'JiraProject').filter((p) =>
          (p.key + ' ' + p.name)
            .toLowerCase()
            .includes((ctx.query.get('query') ?? '').toLowerCase()),
        )
        const startAt = integer(ctx.query.get('startAt'), 0),
          maxResults = integer(ctx.query.get('maxResults'), 50, 1)
        return {
          status: 200,
          body: {
            values: all.slice(startAt, startAt + maxResults).map((p) => projectView(ctx, p)),
            startAt,
            maxResults,
            total: all.length,
            isLast: startAt + maxResults >= all.length,
          },
        }
      }),
      handle('GET', base + '/project/:projectIdOrKey', (ctx) => ({
        status: 200,
        body: projectView(ctx, project(ctx, ctx.params.projectIdOrKey ?? '')),
      })),
      ...['/search', '/search/jql'].flatMap((s) => [
        handle('GET', base + s, search),
        handle('POST', base + s, search),
      ]),
      handle('POST', base + '/issue', createIssue),
      handle('GET', item, (ctx) => ({ status: 200, body: view(ctx, issue(ctx), true) })),
      handle('PUT', item, updateIssue),
      handle('DELETE', item, (ctx) => {
        const i = issue(ctx)
        remove(ctx.sql, 'JiraComment', { tenant: ctx.tenant, issueId: i.id })
        return drop(ctx, 'JiraIssue', i.id)
      }),
      handle('PUT', item + '/assignee', (ctx) => {
        const i = issue(ctx)
        const value = body(ctx).accountId
        edit(ctx, 'JiraIssue', i.id, {
          assignee: value === null ? null : text(value, 'accountId'),
          updated: ctx.clock.nowIso(),
        })
        return { status: 204 }
      }),
      handle('GET', item + '/transitions', (ctx) => {
        const i = issue(ctx)
        return {
          status: 200,
          body: {
            transitions: statuses.flatMap((name, k) =>
              name === i.status ? [] : [{ id: actions[k] ?? '', name, to: { name } }],
            ),
          },
        }
      }),
      handle('POST', item + '/transitions', transition),
      handle('GET', path, (ctx) => {
        const all = comments(ctx, issue(ctx))
        const startAt = integer(ctx.query.get('startAt'), 0),
          maxResults = integer(ctx.query.get('maxResults'), 50, 1)
        return {
          status: 200,
          body: {
            comments: all.slice(startAt, startAt + maxResults),
            startAt,
            maxResults,
            total: all.length,
          },
        }
      }),
      handle('POST', path, addComment),
      handle('GET', path + '/:id', (ctx) => ({
        status: 200,
        body: commentView(ctx, comment(ctx)),
      })),
      handle('PUT', path + '/:id', (ctx) => {
        const c = comment(ctx)
        return {
          status: 200,
          body: commentView(
            ctx,
            edit<Comment>(ctx, 'JiraComment', c.id, {
              body: content(body(ctx).body),
              updated: ctx.clock.nowIso(),
            }),
          ),
        }
      }),
      handle('DELETE', path + '/:id', (ctx) => drop(ctx, 'JiraComment', comment(ctx).id)),
    ]
  })
}
