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

import type { LinearAccessor } from '../../../../accessor/linear.ts'
import {
  getViewer,
  resolveIssueId,
  listTeamMembers,
  listTeams,
  listTeamLabels,
  teamProjectPages,
  resolveUserId,
  type IssueFields,
} from '../../../../core/linear/client.ts'
import { getIssue } from '../../../../core/linear/client.ts'
import { materialize, type ByteSource } from '../../../../io/types.ts'
import type { FlagView } from '../../../spec/flag_view.ts'
import { firstText } from '../../operand.ts'
import { enoent } from '../../../../errors/fs.ts'
import { asObject, records, stringOf } from '../../../../utils/records.ts'
import { rstripNewlines } from '../../../../utils/text.ts'

const ISSUE_KEY_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const DEC = new TextDecoder()

export async function resolveIssue(accessor: LinearAccessor, token: string): Promise<string> {
  if (ISSUE_KEY_RE.test(token)) return resolveIssueId(accessor.transport, null, token)
  return token
}

/**
 * A workflow state from its name, its ID or its type, in any case; a type such
 * as `started` is the first state of that type.
 */
export async function resolveStateId(
  accessor: LinearAccessor,
  teamId: string,
  stateName: string,
): Promise<string> {
  const teams = await listTeams(accessor.transport)
  for (const team of teams) {
    if (team.id !== teamId) continue
    const states = records(asObject(team.states).nodes)
    for (const key of ['name', 'id', 'type']) {
      const wanted = stateName.toLowerCase()
      const found = states.find((state) => stringOf(state, key).toLowerCase() === wanted)
      if (found !== undefined) return stringOf(found, 'id')
    }
  }
  throw enoent(stateName)
}

/** The team an issue is on. */
export async function teamIdOf(accessor: LinearAccessor, issueId: string): Promise<string> {
  const issue = await getIssue(accessor.transport, issueId)
  return stringOf(asObject(issue.team), 'id')
}

/** Every member of every team, once. */
export async function allUsers(accessor: LinearAccessor): Promise<Record<string, unknown>[]> {
  const users = new Map<string, Record<string, unknown>>()
  for (const team of await listTeams(accessor.transport)) {
    for (const user of await listTeamMembers(accessor.transport, stringOf(team, 'id'))) {
      const id = stringOf(user, 'id')
      if (!users.has(id)) users.set(id, user)
    }
  }
  return [...users.values()]
}

/** The user an email, name or ID names, in any case, or `me`. */
export async function findUser(
  accessor: LinearAccessor,
  who: string,
): Promise<Record<string, unknown>> {
  if (who === 'me') return getViewer(accessor.transport)
  const names = ['email', 'name', 'displayName', 'id']
  const found = (await allUsers(accessor)).find((user) =>
    names.some((key) => stringOf(user, key).toLowerCase() === who.toLowerCase()),
  )
  if (found === undefined) throw enoent(who)
  return found
}

async function assigneeId(accessor: LinearAccessor, who: string): Promise<string> {
  if (UUID_RE.test(who)) return who
  if (who.includes('@')) return resolveUserId(accessor.transport, null, who)
  return stringOf(await findUser(accessor, who), 'id')
}

/**
 * Read the fields `issue create` and `issue update` share; the state and
 * labels are named on the issue's team.
 */
export async function issueFields(
  accessor: LinearAccessor,
  fl: FlagView,
  teamId: string,
): Promise<IssueFields> {
  const fields: IssueFields = {}
  const assignee = fl.asStr('assignee')
  if (assignee) fields.assigneeId = await assigneeId(accessor, assignee)
  const priority = fl.asInt('priority')
  if (priority !== undefined) fields.priority = priority
  const state = fl.asStr('state')
  if (state) fields.stateId = await resolveStateId(accessor, teamId, state)
  const labels = fl.asList('label')
  if (labels.length > 0) {
    fields.labelIds = []
    for (const name of labels) {
      fields.labelIds.push(await resolveLabelId(accessor, teamId, null, name))
    }
  }
  const dueDate = fl.asStr('due_date')
  if (dueDate) fields.dueDate = dueDate
  const parent = fl.asStr('parent')
  if (parent) fields.parentId = await resolveIssue(accessor, parent)
  return fields
}

export async function resolveLabelId(
  accessor: LinearAccessor,
  teamId: string,
  labelId: string | null | undefined,
  labelName: string | null | undefined,
): Promise<string> {
  if (labelId !== undefined && labelId !== null && labelId !== '') return labelId
  if (labelName === undefined || labelName === null || labelName === '') {
    throw new Error('--label or --label-name is required')
  }
  for (const label of await listTeamLabels(accessor.transport, teamId)) {
    if (label.name === labelName && typeof label.id === 'string') return label.id
  }
  throw enoent(labelName)
}

export async function resolveProjectId(
  accessor: LinearAccessor,
  teamId: string,
  projectId: string | null | undefined,
  projectName: string | null | undefined,
): Promise<string> {
  if (projectId !== undefined && projectId !== null && projectId !== '') return projectId
  if (projectName === undefined || projectName === null || projectName === '') {
    throw new Error('--project or --project-name is required')
  }
  for await (const projects of teamProjectPages(accessor.transport, teamId)) {
    for (const project of projects) {
      if (project.name === projectName && typeof project.id === 'string') return project.id
    }
  }
  throw enoent(projectName)
}

/** Resolve what add-label and remove-label act on. */
export async function issueLabels(
  accessor: LinearAccessor,
  texts: readonly string[],
  fl: FlagView,
): Promise<{ issueId: string; existing: string[]; labelId: string }> {
  const issueId = await resolveIssue(accessor, firstText(texts, 'issue key'))
  const issue = await getIssue(accessor.transport, issueId)
  const teamId = stringOf(asObject(issue.team), 'id')
  const labelId = await resolveLabelId(accessor, teamId, fl.asStr('label'), fl.asStr('label_name'))
  const existing = records(asObject(issue.labels).nodes).flatMap((node) =>
    typeof node.id === 'string' ? [node.id] : [],
  )
  return { issueId, existing, labelId }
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

export async function textOrStdin(
  inlineText: string | null | undefined,
  stdin: ByteSource | null,
  errorMessage: string,
): Promise<string> {
  if (inlineText !== undefined && inlineText !== null && inlineText !== '') return inlineText
  const text = await pipedText(stdin)
  if (text === null) throw new Error(errorMessage)
  return text
}

/**
 * An issue's new description, or null to leave it as it is. The flag is the
 * text as given, so `--description ''` clears it; stdin is read only when
 * the flag is absent.
 */
export async function descriptionOf(
  inlineText: string | undefined,
  stdin: ByteSource | null,
): Promise<string | null> {
  if (inlineText !== undefined) return inlineText
  return pipedText(stdin)
}
