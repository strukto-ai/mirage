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

import type { Relation } from './transport.ts'

import type { JsonObject } from '../../types.ts'
import { asObject, pickString } from '../../utils/records.ts'

export function normalizeProject(
  project: JsonObject,
  ctx: {
    teamId: string
    teamKey: string | null
    teamName: string | null
    issues: ReturnType<typeof normalizeProjectIssue>[]
  },
) {
  const lead = asObject(project.lead)
  return {
    project_id: pickString(project, 'id'),
    team_id: ctx.teamId,
    team_key: ctx.teamKey,
    team_name: ctx.teamName,
    name: pickString(project, 'name'),
    description: pickString(project, 'description'),
    state: pickString(asObject(project.status), 'type'),
    lead_id: pickString(lead, 'id'),
    updated_at: pickString(project, 'updatedAt'),
    url: pickString(project, 'url'),
    issue_count: ctx.issues.length,
    issues: ctx.issues,
  }
}

export function normalizeProjectIssue(issue: JsonObject) {
  const state = asObject(issue.state)
  return {
    issue_id: pickString(issue, 'id'),
    issue_key: pickString(issue, 'identifier'),
    title: pickString(issue, 'title'),
    state_id: pickString(state, 'id'),
    state_name: pickString(state, 'name'),
    url: pickString(issue, 'url'),
  }
}

export function normalizeRelation(relation: Relation, issueId: string) {
  const incoming = relation.issue.id !== issueId
  const issue = incoming ? relation.relatedIssue : relation.issue
  const related = incoming ? relation.issue : relation.relatedIssue
  return {
    relation_id: relation.id,
    type: incoming && relation.type === 'blocks' ? 'blocked-by' : relation.type,
    direction: incoming ? 'incoming' : 'outgoing',
    issue_id: issue.id,
    issue_key: issue.identifier,
    related_issue_id: related.id,
    related_issue_key: related.identifier,
    related_issue_title: related.title,
  }
}
