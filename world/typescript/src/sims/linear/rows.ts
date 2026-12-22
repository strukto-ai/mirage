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

// A row of each table, as the engine's `select` reads it (schema.sql).

export interface Team {
  tenant: string
  id: string
  key: string
  name: string | null
  description: string | null
  timezone: string | null
  updatedAt: string | null
  seq: number
}

export interface WorkflowState {
  tenant: string
  id: string
  teamId: string
  name: string | null
  type: string | null
  seq: number
}

export interface Label {
  tenant: string
  id: string
  teamId: string | null
  name: string | null
  color: string | null
  seq: number
}

export interface User {
  tenant: string
  id: string
  teamId: string
  name: string | null
  displayName: string | null
  email: string | null
  active: boolean | null
  admin: boolean | null
  url: string | null
  updatedAt: string | null
  seq: number
}

export interface Project {
  tenant: string
  id: string
  teamId: string
  name: string | null
  description: string | null
  statusType: string | null
  url: string | null
  updatedAt: string | null
  leadId: string | null
  seq: number
}

export interface Cycle {
  tenant: string
  id: string
  teamId: string
  name: string | null
  number: number | null
  startsAt: string | null
  endsAt: string | null
  updatedAt: string | null
  url: string | null
  seq: number
}

export interface Issue {
  tenant: string
  id: string
  teamId: string
  identifier: string | null
  number: number
  title: string | null
  description: string | null
  priority: number | null
  estimate: number | null
  url: string | null
  createdAt: string | null
  updatedAt: string | null
  startedAt: string | null
  completedAt: string | null
  canceledAt: string | null
  stateId: string | null
  projectId: string | null
  cycleId: string | null
  assigneeId: string | null
  creatorId: string | null
  dueDate: string | null
  parentId: string | null
  labelIds: string | null
  raw: string | null
  seq: number
}

export interface IssueHistory {
  tenant: string
  id: string
  issueId: string
  fromStateId: string | null
  toStateId: string | null
  actorId: string | null
  createdAt: string | null
  seq: number
}

export interface IssueRelation {
  tenant: string
  id: string
  issueId: string
  relatedIssueId: string
  type: string
  previousStateId: string | null
  seq: number
}

export interface Document {
  tenant: string
  id: string
  teamId: string
  title: string | null
  content: string | null
  url: string | null
  createdAt: string | null
  updatedAt: string | null
  projectId: string | null
  creatorId: string | null
  seq: number
}

export interface Comment {
  tenant: string
  id: string
  issueId: string
  body: string | null
  raw: string | null
  url: string | null
  createdAt: string | null
  updatedAt: string | null
  userId: string | null
  parentId: string | null
  seq: number
}
