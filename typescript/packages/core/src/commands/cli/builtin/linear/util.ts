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

import type { LinearClient } from '../../../../core/linear/client.ts'
import {
  getViewer,
  resolveIssueId,
  listTeamMembers,
  filteredTeams,
  checkIssueScope,
  listTeamLabels,
  teamProjectPages,
  resolveUserId,
} from '../../../../core/linear/transport.ts'
import { prepareReference } from './issue/relation.ts'
import { materialize, type ByteSource } from '../../../../io/types.ts'
import type { FlagView } from '../../../spec/flag_view.ts'
import type { Context } from '../../../types.ts'
import { enoent } from '../../../../errors/fs.ts'
import { asObject, records, requireId, stringOf } from '../../../../utils/records.ts'
import type { IssueFields } from '../../../../core/linear/types.ts'
import { rstripNewlines } from '../../../../stdlib/str.ts'

const ISSUE_KEY_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const DEC = new TextDecoder()

export async function resolveIssue(client: LinearClient, token: string): Promise<string> {
  if (token.includes('/')) token = prepareReference(token)
  await checkIssueScope(client, token)
  if (ISSUE_KEY_RE.test(token)) return resolveIssueId(client.transport, token.toUpperCase())
  return token
}

/**
 * A workflow state from its name, its ID or its type, in any case; a type such
 * as `started` is the first state of that type.
 */
async function resolveStateId(
  client: LinearClient,
  teamId: string,
  stateName: string,
): Promise<string> {
  const wanted = stateName.toLowerCase()
  for (const team of await filteredTeams(client)) {
    if (team.id !== teamId) continue
    const states = records(asObject(team.states).nodes)
    for (const key of ['name', 'id', 'type']) {
      const found = states.find((state) => stringOf(state, key).toLowerCase() === wanted)
      if (found !== undefined) return requireId(found)
    }
  }
  throw enoent(stateName)
}

/** Every member of every team, once. */
export async function allUsers(client: LinearClient): Promise<Record<string, unknown>[]> {
  const users = new Map<string, Record<string, unknown>>()
  for (const team of await filteredTeams(client)) {
    for (const user of await listTeamMembers(client.transport, stringOf(team, 'id'))) {
      const id = requireId(user)
      if (!users.has(id)) users.set(id, user)
    }
  }
  return [...users.values()]
}

/** The user an email, name or ID names, in any case, or `me`. */
export async function findUser(
  client: LinearClient,
  who: string,
): Promise<Record<string, unknown>> {
  if (who === 'me' || who === '@me') return getViewer(client.transport)
  if (who === '') throw enoent(who)
  const wanted = who.toLowerCase()
  const names = ['email', 'name', 'displayName', 'id']
  const found = (await allUsers(client)).find((user) =>
    names.some((key) => stringOf(user, key).toLowerCase() === wanted),
  )
  if (found === undefined) throw enoent(who)
  return found
}

async function assigneeId(client: LinearClient, who: string): Promise<string> {
  if (UUID_RE.test(who)) return who
  if (who.includes('@') && who !== '@me') return resolveUserId(client.transport, who)
  return requireId(await findUser(client, who))
}

/**
 * Read the fields `issue create` and `issue update` share; the state and
 * labels are named on the issue's team.
 */
export async function issueFields(
  client: LinearClient,
  fl: FlagView,
  teamId: string,
): Promise<IssueFields> {
  const fields: IssueFields = {}
  const assignee = fl.asStr('assignee')
  if (assignee) fields.assigneeId = await assigneeId(client, assignee)
  const priority = fl.asStr('priority')
  if (priority !== undefined) {
    const names = ['none', 'urgent', 'high', 'medium', 'low']
    const value = /^[0-4]$/.test(priority)
      ? Number(priority)
      : names.indexOf(priority.toLowerCase())
    if (value < 0) throw new Error('priority must be none, urgent, high, medium, low or 0-4')
    fields.priority = value
  }
  const project = fl.asStr('project')
  if (project) fields.projectId = await resolveProjectId(client, teamId, project)
  const state = fl.asStr('state')
  if (state) fields.stateId = await resolveStateId(client, teamId, state)
  const labels = fl.asList('label')
  if (labels.length > 0) {
    const available = await listTeamLabels(client.transport, teamId)
    fields.labelIds = labels.map((name) => resolveLabelId(available, name))
  }
  const dueDate = fl.asStr('due_date')
  if (dueDate) fields.dueDate = dueDate
  const parent = fl.asStr('parent')
  if (parent) fields.parentId = await resolveIssue(client, parent)
  return fields
}

export function resolveLabelId(labels: readonly Record<string, unknown>[], name: string): string {
  for (const label of labels) {
    if (label.id === name || label.name === name) return requireId(label)
  }
  throw enoent(name)
}

export async function resolveProjectId(
  client: LinearClient,
  teamId: string,
  name: string,
): Promise<string> {
  for await (const projects of teamProjectPages(client.transport, teamId)) {
    for (const project of projects) {
      if (project.id === name || project.name === name) return stringOf(project, 'id')
    }
  }
  throw enoent(name)
}

export async function markdownInput(
  fl: FlagView,
  ctx: Context,
  field: string,
): Promise<string | null> {
  const text = fl.asStr(field)
  const file = fl.asPath(field + '_file')
  if (file !== undefined) {
    if (text !== undefined) throw new Error(`choose either --${field} or --${field}-file`)
    if (file.rawPath !== '-') {
      if (ctx.vfs == null) throw new Error('no workspace files')
      return rstripNewlines(DEC.decode(await ctx.vfs.read(file)))
    }
  }
  return text ?? (await pipedText(ctx.stdin))
}

/**
 * Free text piped to the line, or null when nothing was piped. Empty input
 * counts as nothing piped: a line whose stdin is `/dev/null`, as every
 * command an agent runs without a terminal has, must not set a description
 * or a comment body to "". The pipe's trailing newline (`echo body | ...`)
 * is not part of the text.
 */
export async function pipedText(stdin: ByteSource | null): Promise<string | null> {
  if (stdin === null) return null
  const text = rstripNewlines(DEC.decode(await materialize(stdin)))
  return text === '' ? null : text
}

export function confirmation(message: string, record: Record<string, unknown>): Uint8Array {
  const url = stringOf(record, 'url')
  const link = url ? `${url}\n` : ''
  return new TextEncoder().encode(`✓ ${message}\n${link}`)
}
