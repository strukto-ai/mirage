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

import type { JsonObject } from '../../types.ts'
import { asObject, requireId, stringOf } from '../../utils/records.ts'
import { projectIssuePages, teamProjectPages } from './transport.ts'
import type { HttpLinearTransport } from './graphql.ts'
import { normalizeProjectIssue } from './normalize.ts'

async function groupIssues(
  transport: HttpLinearTransport,
  teamId: string,
  projects: readonly JsonObject[],
) {
  const grouped = new Map<string, ReturnType<typeof normalizeProjectIssue>[]>()
  for (const project of projects) grouped.set(requireId(project), [])
  for await (const issues of projectIssuePages(transport, teamId, [...grouped.keys()])) {
    for (const issue of issues) {
      const key = stringOf(asObject(issue.project), 'id')
      grouped.get(key)?.push(normalizeProjectIssue(issue))
    }
  }
  return grouped
}

/** Attach issues to projects one page at a time, optionally selecting by ID or name. */
export async function* projectSummaries(
  transport: HttpLinearTransport,
  team: JsonObject,
  projectId?: string,
): AsyncGenerator<JsonObject> {
  const teamId = requireId(team)
  for await (const page of teamProjectPages(transport, teamId)) {
    const projects =
      projectId === undefined
        ? page
        : page.filter((p) => p.id === projectId || p.name === projectId)
    if (projects.length === 0) continue
    const grouped = await groupIssues(transport, teamId, projects)
    for (const project of projects) {
      const issues = grouped.get(requireId(project)) ?? []
      yield { ...project, issues, issue_count: issues.length }
    }
    if (projectId !== undefined) return
  }
}
