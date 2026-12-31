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

import type { JsonValue } from '../../engine/types.ts'
import { pyKey, pyList } from './pyval.ts'
import { readRaw, refValue, verbatim } from './raw.ts'
import { slugOf } from './slug.ts'
import type {
  Comment,
  Cycle,
  Document,
  Issue,
  IssueHistory,
  Label,
  Project,
  Team,
  User,
  WorkflowState,
} from './rows.ts'
import { isObject, obj } from '../../engine/json.ts'

// The reference maps. A lookup here is global on purpose, not per team: an
// issue on WEB pointing at a PLAT state renders that state, and a reference
// to nothing renders null rather than failing.
export interface Refs {
  teams: Map<string, Team>
  states: Map<string, WorkflowState>
  projects: Map<string, Project>
  cycles: Map<string, Cycle>
  users: Map<string, User>
  labels: Map<string, Label>
}

function nodeId(node: JsonValue | undefined): string | null {
  if (!isObject(node)) return null
  return typeof node.id === 'string' ? node.id : null
}

// One page of a connection as Linear answers one: `first` nodes, 50 unless
// asked, after the node `after` names, and the last node's id to ask on from.
export function connection(nodes: JsonValue[], vars?: JsonValue): JsonValue {
  const v = obj(vars)
  const after = typeof v.after === 'string' ? v.after : null
  const offset = after === null ? 0 : nodes.findIndex((node) => nodeId(node) === after) + 1
  const first = typeof v.first === 'number' ? v.first : 50
  const page = nodes.slice(offset, offset + first)
  return {
    nodes: page,
    pageInfo: { hasNextPage: offset + first < nodes.length, endCursor: nodeId(page.at(-1)) },
  }
}

export function identifierNumber(identifier: string | null): number {
  if (identifier === null || !identifier.includes('-')) return 0
  const tail = identifier.slice(identifier.lastIndexOf('-') + 1)
  return /^[0-9]+$/.test(tail) ? Number(tail) : 0
}

function teamRef(refs: Refs, teamId: string | null): JsonValue {
  const team = teamId === null ? undefined : refs.teams.get(teamId)
  if (team === undefined) return null
  return { id: team.id, key: team.key, name: team.name }
}

function stateRef(refs: Refs, stateId: string | null): JsonValue {
  const state = stateId === null ? undefined : refs.states.get(stateId)
  if (state === undefined) return null
  return { id: state.id, name: state.name, type: state.type, color: '#808080', position: state.seq }
}

function projectRef(refs: Refs, projectId: string | null): JsonValue {
  const project = projectId === null ? undefined : refs.projects.get(projectId)
  if (project === undefined) return null
  return projectNode(project)
}

function cycleRef(refs: Refs, cycleId: string | null): JsonValue {
  const cycle = cycleId === null ? undefined : refs.cycles.get(cycleId)
  if (cycle === undefined) return null
  return cycleNode(cycle)
}

function userRef(refs: Refs, userId: string | null): JsonValue {
  const user = userId === null ? undefined : refs.users.get(userId)
  if (user === undefined) return null
  return userNode(user)
}

// An unknown label id is skipped, not rendered as null, and the list keeps
// duplicates: it is the stored order of the issue's label list, whatever is
// in it. An id that is not a string misses rather than matching, and a list
// or an object raises (pyKey).
function labelRefs(refs: Refs, labelIds: JsonValue[]): Label[] {
  const out: Label[] = []
  for (const labelId of labelIds) {
    const key = pyKey(labelId)
    const label = typeof key === 'string' ? refs.labels.get(key) : undefined
    if (label !== undefined) out.push(label)
  }
  return out
}

// issueUpdate assigns labelIds verbatim, so the stored value may be any JSON
// and the render is the one that iterates it.
function labelList(map: Record<string, JsonValue>, stored: string[]): JsonValue[] {
  return 'labelIds' in map ? pyList(map.labelIds) : stored
}

/** The labels an issue shows, which are the ones a filter reads. */
export function issueLabels(refs: Refs, issue: Issue, stored: string[]): Label[] {
  return labelRefs(refs, labelList(readRaw(issue.raw), stored))
}

export function teamNode(team: Team, states: WorkflowState[]): JsonValue {
  return {
    id: team.id,
    key: team.key,
    name: team.name,
    description: team.description,
    timezone: team.timezone,
    updatedAt: team.updatedAt,
    states: {
      nodes: states.map((s) => ({ id: s.id, name: s.name, type: s.type, position: s.seq })),
    },
  }
}

export function userNode(user: User): JsonValue {
  return {
    id: user.id,
    name: user.name,
    displayName: user.displayName,
    initials: (user.displayName || user.name || '')
      .split(/\s+/)
      .map((part) => part.slice(0, 1))
      .join('')
      .toUpperCase(),
    email: user.email,
    active: user.active,
    admin: user.admin,
    url: user.url,
    updatedAt: user.updatedAt,
  }
}

export function issueNode(
  refs: Refs,
  issue: Issue & { parentKey?: string | null },
  labelIds: string[],
): JsonValue {
  const map = readRaw(issue.raw)
  const labels = issueLabels(refs, issue, labelIds).map(labelNode)
  return {
    id: issue.id,
    identifier: issue.identifier,
    branchName: slugOf(`${issue.identifier ?? issue.id} ${issue.title ?? ''}`),
    title: verbatim(map, 'title', issue.title),
    description: verbatim(map, 'description', issue.description),
    priority: verbatim(map, 'priority', issue.priority ?? 0),
    priorityLabel:
      ['No priority', 'Urgent', 'High', 'Medium', 'Low'][issue.priority ?? 0] ?? 'No priority',
    estimate: verbatim(map, 'estimate', issue.estimate),
    dueDate: issue.dueDate,
    parent:
      issue.parentId === null ? null : { id: issue.parentId, identifier: issue.parentKey ?? null },
    url: issue.url,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    startedAt: issue.startedAt,
    completedAt: issue.completedAt,
    canceledAt: issue.canceledAt,
    team: teamRef(refs, issue.teamId),
    state: stateRef(refs, refValue(map, 'stateId', issue.stateId)),
    project: projectRef(refs, refValue(map, 'projectId', issue.projectId)),
    cycle: cycleRef(refs, refValue(map, 'cycleId', issue.cycleId)),
    assignee: userRef(refs, refValue(map, 'assigneeId', issue.assigneeId)),
    creator: userRef(refs, refValue(map, 'creatorId', issue.creatorId)),
    labels: {
      nodes: labels,
      pageInfo: { hasNextPage: false, endCursor: nodeId(labels.at(-1)) },
    },
  }
}

// The haystack IssueSearch matches on is three fields joined with a space,
// each one falling back to "" when it is falsy and raising when it is truthy
// and not a string (pyJoinPart).
export function issueTitle(issue: Issue): JsonValue {
  return verbatim(readRaw(issue.raw), 'title', issue.title)
}

export function issueDescription(issue: Issue): JsonValue {
  return verbatim(readRaw(issue.raw), 'description', issue.description)
}

export function projectNode(project: Project): JsonValue {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    status: { type: project.statusType },
    url: project.url,
    updatedAt: project.updatedAt,
    lead: project.leadId === null ? null : { id: project.leadId },
  }
}

export function cycleNode(cycle: Cycle): JsonValue {
  return {
    id: cycle.id,
    name: cycle.name,
    number: cycle.number,
    startsAt: cycle.startsAt,
    endsAt: cycle.endsAt,
    updatedAt: cycle.updatedAt,
    url: cycle.url,
  }
}

export function labelNode(label: Label): JsonValue {
  return { id: label.id, name: label.name, color: label.color ?? '#808080' }
}

export function documentNode(refs: Refs, document: Document): JsonValue {
  return {
    id: document.id,
    title: document.title,
    content: document.content,
    url: document.url,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
    project: projectRef(refs, document.projectId),
    creator: userRef(refs, document.creatorId),
  }
}

export function commentNode(refs: Refs, comment: Comment): JsonValue {
  return {
    id: comment.id,
    body: verbatim(readRaw(comment.raw), 'body', comment.body),
    url: comment.url,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    user: userRef(refs, comment.userId),
    parent: comment.parentId === null ? null : { id: comment.parentId },
  }
}

// One move of an issue's state, as Linear's IssueHistory answers it.
export function historyNode(refs: Refs, move: IssueHistory): JsonValue {
  return {
    id: move.id,
    createdAt: move.createdAt,
    fromState: stateRef(refs, move.fromStateId),
    toState: stateRef(refs, move.toStateId),
    actor: userRef(refs, move.actorId),
  }
}

// searchIssues renders a third user projection and a state ref, and nothing
// else: it is the only read whose node is not one of the ones above.
export function searchNode(refs: Refs, issue: Issue): JsonValue {
  const map = readRaw(issue.raw)
  const assigneeId = refValue(map, 'assigneeId', issue.assigneeId)
  const user = assigneeId === null ? undefined : refs.users.get(assigneeId)
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: verbatim(map, 'title', issue.title),
    state: stateRef(refs, refValue(map, 'stateId', issue.stateId)),
    assignee: user === undefined ? null : userNode(user),
    url: issue.url,
  }
}
