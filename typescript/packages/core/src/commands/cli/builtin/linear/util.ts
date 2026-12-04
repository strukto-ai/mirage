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
  resolveIssueId,
  listTeams,
  listTeamLabels,
  listTeamProjects,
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
const DEC = new TextDecoder()

export async function resolveIssue(accessor: LinearAccessor, token: string): Promise<string> {
  if (ISSUE_KEY_RE.test(token)) return resolveIssueId(accessor.transport, null, token)
  return token
}

export async function resolveStateId(
  accessor: LinearAccessor,
  teamId: string,
  stateName: string,
): Promise<string> {
  const teams = await listTeams(accessor.transport)
  for (const team of teams) {
    if (team.id !== teamId) continue
    for (const state of records(asObject(team.states).nodes)) {
      if (state.name === stateName && typeof state.id === 'string') return state.id
    }
  }
  throw enoent(stateName)
}

/** The team an issue is on. */
export async function teamIdOf(accessor: LinearAccessor, issueId: string): Promise<string> {
  const issue = await getIssue(accessor.transport, issueId)
  return stringOf(asObject(issue.team), 'id')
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
  if (assignee) {
    fields.assigneeId = await resolveUserId(
      accessor.transport,
      assignee.includes('@') ? null : assignee,
      assignee.includes('@') ? assignee : null,
    )
  }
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
  for (const project of await listTeamProjects(accessor.transport, teamId)) {
    if (project.name === projectName && typeof project.id === 'string') return project.id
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

export async function textOrStdin(
  inlineText: string | null | undefined,
  stdin: ByteSource | null,
  errorMessage: string,
): Promise<string> {
  if (inlineText !== undefined && inlineText !== null && inlineText !== '') return inlineText
  if (stdin !== null) {
    // Piped text ends with the pipe's newline (echo body | ...); the
    // API body should not.
    return rstripNewlines(DEC.decode(await materialize(stdin)))
  }
  throw new Error(errorMessage)
}
