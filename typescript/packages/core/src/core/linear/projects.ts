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
import { asObject, pickString, requireId, stringOf } from '../../utils/records.ts'
import { projectIssuePages, teamProjectPages } from './transport.ts'
import type { LinearTransport } from './graphql.ts'
import { normalizeProject, normalizeProjectIssue } from './normalize.ts'

async function groupIssues(
  transport: LinearTransport,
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

/** Pair each project with its document, fetching issues for one page of projects at a time. */
export async function* projectSummaries(
  transport: LinearTransport,
  team: JsonObject,
  options: { limit?: number | undefined; projectId?: string; matchName?: boolean } = {},
): AsyncGenerator<[JsonObject, ReturnType<typeof normalizeProject>]> {
  const teamId = requireId(team)
  for await (const page of teamProjectPages(transport, teamId, options.limit)) {
    const projects =
      options.projectId === undefined
        ? page
        : page.filter(
            (p) =>
              p.id === options.projectId || (options.matchName && p.name === options.projectId),
          )
    if (projects.length === 0) continue
    const grouped = await groupIssues(transport, teamId, projects)
    for (const project of projects) {
      yield [
        project,
        normalizeProject(project, {
          teamId,
          teamKey: pickString(team, 'key'),
          teamName: pickString(team, 'name'),
          issues: grouped.get(requireId(project)) ?? [],
        }),
      ]
    }
    if (options.projectId !== undefined) return
  }
}
