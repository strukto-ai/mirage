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
  issueDetails,
  listFilteredIssues,
  commentList as issueComments,
  listTeamCycles,
  listTeamDocuments,
  listTeamLabels,
  listTeamMembers,
  filteredTeams,
  checkIssueScope,
  resolveTeam,
  searchIssues,
} from '../../../../core/linear/transport.ts'
import { projectSummaries } from '../../../../core/linear/projects.ts'

import { enoent, isMissingPath } from '../../../../errors/fs.ts'
import { IOResult } from '../../../../io/types.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { UsageError } from '../../../errors.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { asObject, records, stringOf, firstText as firstField } from '../../../../utils/records.ts'
import { allUsers } from './util.ts'
import { issueFilters } from './issue/filters.ts'
import { prepareReference } from './issue/relation.ts'
import { firstText } from '../../operand.ts'
import { encodeText } from '../../../../shell/bytes.ts'

function project(
  item: Record<string, unknown>,
  document: Record<string, unknown>,
): Record<string, unknown> {
  const issues = records(document.issues).map((row) => ({
    id: row.issue_id,
    identifier: row.issue_key,
    title: row.title,
    url: row.url,
    state: { id: row.state_id, name: row.state_name },
  }))
  return { ...item, issues, issue_count: issues.length }
}

function localDate(value: string): string {
  const stamp = new Date(value)
  return new Date(stamp.getTime() - stamp.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}

function field(row: Record<string, unknown>, key: string): string {
  const value = row[key]
  if (value == null || value === '') return '-'
  if (typeof value === 'object') return firstField(asObject(value), 'name', 'type') || '-'
  if (typeof value !== 'string' && typeof value !== 'number') return '-'
  if (key === 'updatedAt') return localDate(String(value))
  if (key === 'startsAt' || key === 'endsAt') return String(value).slice(0, 10)
  return String(value)
}

function list(
  fl: FlagView,
  rows: Record<string, unknown>[],
  header: string,
  keys: string[],
): Uint8Array {
  if (fl.asBool('json')) return ENC.encode(JSON.stringify(rows, null, 2) + '\n')
  const table = [header.split(' '), ...rows.map((row) => keys.map((key) => field(row, key)))]
  const widths = keys.map(() => 0)
  for (const row of table) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, Array.from(cell).length)
    })
  }
  const lines = table.map(
    (row) =>
      row
        .map((cell, i) => cell + ' '.repeat((widths[i] ?? 0) - Array.from(cell).length))
        .join('  ')
        .trimEnd() + '\n',
  )
  return ENC.encode(lines.join(''))
}

function detail(
  fl: FlagView,
  row: Record<string, unknown>,
  heading: string,
  body: string,
): Uint8Array {
  if (fl.asBool('json')) return ENC.encode(JSON.stringify(row, null, 2) + '\n')
  return ENC.encode(`# ${stringOf(row, heading)}\n\n${stringOf(row, body)}\n`)
}

function requireTeam(fl: FlagView): string {
  const team = fl.asStr('team')
  if (team === undefined || team === '') throw new Error('--team is required')
  return team
}

/** Bind a read verb to its parsed flags and wrap its bytes in the CLI result. */
function dispatch(
  run: (client: LinearClient, texts: string[], fl: FlagView) => Promise<Uint8Array>,
) {
  return async (
    client: LinearClient,
    _paths: PathSpec[],
    texts: string[],
    ctx: Context,
  ): Promise<CommandFnResult> => {
    const data = await run(client, texts, new FlagView(ctx.flags, ctx.spec))
    return [data, new IOResult()]
  }
}

export const teamList = dispatch(async (client, _texts, fl) => {
  const teams = await filteredTeams(client)
  return list(fl, teams, 'KEY NAME UPDATED ID', ['key', 'name', 'updatedAt', 'id'])
})

export const teamStates = dispatch(async (client, texts, fl) => {
  const team = await resolveTeam(client, firstText(texts, 'team key'))
  return list(fl, records(asObject(team.states).nodes), 'NAME TYPE', ['name', 'type'])
})

export const teamMembers = dispatch(async (client, texts, fl) => {
  const team = await resolveTeam(client, firstText(texts, 'team key'))
  const teamId = stringOf(team, 'id')
  const users = await listTeamMembers(client.transport, teamId)
  return list(fl, users, 'NAME USERNAME EMAIL', ['name', 'displayName', 'email'])
})

async function scopeLinks(client: LinearClient, issues: Record<string, unknown>[]): Promise<void> {
  if (!client.teamIds?.length) return
  const keys = new Set((await filteredTeams(client)).map((team) => team.key))
  for (const issue of issues) {
    if (issue.parent && !keys.has(stringOf(asObject(issue.parent), 'identifier').split('-')[0]))
      issue.parent = null
    if (issue.children)
      issue.children = records(issue.children).filter((row) =>
        keys.has(stringOf(row, 'identifier').split('-')[0]),
      )
  }
}

function issueLimit(fl: FlagView): number | undefined {
  const value = fl.asStr('limit', '50')
  if (value === 'all') return undefined
  const n = Number(value)
  if (/^[0-9]+$/.test(value) && n > 0 && n < 2 ** 32) return n
  throw new UsageError(
    `error: invalid value '${value}' for '--limit <LIMIT>': ` +
      'expected a positive number or `all`, got ' +
      JSON.stringify(value) +
      "\n\nFor more information, try '--help'.",
  )
}

export const issueList = dispatch(async (client, _texts, fl) => {
  const limit = issueLimit(fl)
  const { teamId, filters, priority } = await issueFilters(client, requireTeam(fl), fl)
  const issues = await listFilteredIssues(client.transport, teamId, filters, priority, limit)
  await scopeLinks(client, issues)
  for (const issue of issues) issue.labels = asObject(issue.labels).nodes
  return list(fl, issues, 'ID TITLE STATE UPDATED', ['identifier', 'title', 'state', 'updatedAt'])
})

const ENC = new TextEncoder()

function handle(value: unknown): string {
  if (value == null) return 'Unassigned'
  return '@' + (firstField(asObject(value), 'displayName', 'name') || 'unknown')
}

function markdown(issue: Record<string, unknown>, showResolved: boolean): string {
  const priorities = ['---', '⚠⚠⚠', '▄▆█', '▄▆ ', '▄  ']
  const fields: [string, string][] = [
    ['State', stringOf(asObject(issue.state), 'name')],
    ['Priority', priorities[Number(issue.priority)] ?? '---'],
    ['Assignee', handle(issue.assignee)],
  ]
  if (issue.delegate != null) fields.push(['Delegate', handle(issue.delegate)])
  for (const [key, label] of [
    ['project', 'Project'],
    ['projectMilestone', 'Milestone'],
  ] as const) {
    if (issue[key] != null) fields.push([label, stringOf(asObject(issue[key]), 'name')])
  }
  if (issue.cycle != null) {
    const cycle = asObject(issue.cycle)
    const period =
      cycle.isActive === true
        ? ' (now)'
        : cycle.isNext === true
          ? ' (next)'
          : cycle.isPrevious === true
            ? ' (previous)'
            : ''
    fields.push(['Cycle', `#${String(cycle.number)} ${stringOf(cycle, 'name')}`.trimEnd() + period])
  }
  let text = `# ${stringOf(issue, 'identifier')}: ${stringOf(issue, 'title')}\n\n`
  text += fields.map(([key, value]) => `**${key}:** ${value}`).join(' | ')
  if (stringOf(issue, 'description') !== '') text += '\n\n' + stringOf(issue, 'description')
  for (const [name, rows] of [
    ['Parent', records([issue.parent])],
    ['Sub-issues', records(issue.children)],
  ] as const) {
    if (rows.length > 0) {
      text += `\n\n## ${name}\n\n`
      for (const row of rows) {
        const state = stringOf(asObject(row.state), 'name')
        text += `- **${stringOf(row, 'identifier')}**: ${stringOf(row, 'title')} _[${state}]_\n`
      }
    }
  }
  for (const [key, title] of [
    ['attachments', 'Attachments'],
    ['documents', 'Documents'],
  ] as const) {
    const items = records(issue[key])
    if (items.length > 0) {
      text += `\n\n## ${title}\n\n`
      for (const item of items) text += `- [${stringOf(item, 'title')}](${stringOf(item, 'url')})\n`
    }
  }
  const comments = records(issue.comments)
  const hidden = new Set(
    comments.filter((row) => row.resolvedAt != null && !showResolved).map((row) => row.id),
  )
  const shown = comments.filter(
    (row) => !hidden.has(row.id) && !hidden.has(asObject(row.parent).id),
  )
  if (shown.length > 0) {
    text += '\n\n## Comments\n\n'
    shown.sort(
      (a, b) => Date.parse(stringOf(a, 'createdAt')) - Date.parse(stringOf(b, 'createdAt')),
    )
    for (const row of shown) {
      const user = handle(row.user ?? row.externalUser)
      const date = localDate(stringOf(row, 'createdAt'))
      const resolved = row.resolvedAt != null ? ' [resolved]' : ''
      text += `- **${user}** commented *${date}* [${stringOf(row, 'id')}]${resolved}\n\n`
      text +=
        stringOf(row, 'body')
          .replace(/\r?\n$/, '')
          .split(/\r?\n/)
          .map((line) => '  ' + line)
          .join('\n') + '\n\n'
    }
  }
  if (hidden.size > 0) {
    const suffix = hidden.size > 1 ? 's' : ''
    text += `\n\nResolved thread${suffix} hidden: ${String(hidden.size)}. Use --show-resolved-threads to show them.`
  }
  return text + '\n'
}

function dates(rows: Record<string, unknown>[]): void {
  for (const row of rows) {
    for (const key of ['createdAt', 'updatedAt', 'resolvedAt', 'editedAt']) {
      if (typeof row[key] === 'string') row[key] = new Date(row[key]).toISOString()
    }
  }
}

function viewError(message: string, exitCode = 2): CommandFnResult {
  return [
    null,
    new IOResult({ stderr: encodeText(`✗ Failed to view issue: ${message}\n`), exitCode }),
  ]
}

export async function issueView(
  client: LinearClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  if (texts[0] === undefined)
    return viewError(
      'Not in a git repository\n  Pass an issue ID like ENG-123, or run from inside the repository.',
    )
  let key: string
  try {
    key = prepareReference(texts[0])
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('invalid issue reference'))
      throw error
    return viewError(
      'Could not determine issue ID\n  Pass an issue ID like ENG-123, or run from a git branch whose name contains one.',
    )
  }
  try {
    await checkIssueScope(client, key)
  } catch (error) {
    if (!isMissingPath(error)) throw error
    return viewError(`Issue not found: ${key}`, 3)
  }
  const issue = await issueDetails(client.transport, key, !fl.asBool('no_comments'))
  if (issue === null) return viewError(`Issue not found: ${key}`, 3)
  await scopeLinks(client, [issue])
  if (fl.asBool('json')) {
    for (const name of ['comments', 'attachments', 'documents']) dates(records(issue[name]))
    return [ENC.encode(JSON.stringify(issue, null, 2) + '\n'), new IOResult()]
  }
  return [ENC.encode(markdown(issue, fl.asBool('show_resolved_threads'))), new IOResult()]
}

export const projectList = dispatch(async (client, _texts, fl) => {
  const team = await resolveTeam(client, requireTeam(fl))
  const payload = []
  for await (const [item, document] of projectSummaries(client.transport, team)) {
    payload.push(project(item, document))
  }
  return list(fl, payload, 'NAME STATUS UPDATED', ['name', 'status', 'updatedAt'])
})

export const projectView = dispatch(async (client, texts, fl) => {
  const projectId = firstText(texts, 'project id')
  for (const team of await filteredTeams(client)) {
    for await (const [item, document] of projectSummaries(client.transport, team, {
      projectId,
      matchName: true,
    })) {
      return detail(fl, project(item, document), 'name', 'description')
    }
  }
  throw enoent(projectId)
})

export const cycleList = dispatch(async (client, _texts, fl) => {
  const team = await resolveTeam(client, requireTeam(fl))
  const teamId = stringOf(team, 'id')
  const cycles = await listTeamCycles(client.transport, teamId)
  return list(fl, cycles, '# NAME START END', ['number', 'name', 'startsAt', 'endsAt'])
})

export const cycleView = dispatch(async (client, texts, fl) => {
  const team = await resolveTeam(client, requireTeam(fl))
  const teamId = stringOf(team, 'id')
  const cycleId = firstText(texts, 'cycle id')
  const cycles = await listTeamCycles(client.transport, teamId)
  for (const cycle of cycles) {
    if (
      cycle.name === cycleId ||
      String(cycle.number) === cycleId ||
      (cycleId === 'active' && cycle.isActive === true)
    )
      return detail(fl, cycle, 'name', 'startsAt')
  }
  throw enoent(cycleId)
})

export const labelList = dispatch(async (client, _texts, fl) => {
  const team = await resolveTeam(client, requireTeam(fl))
  const teamId = stringOf(team, 'id')
  const labels = await listTeamLabels(client.transport, teamId)
  return list(fl, labels, 'ID NAME COLOR', ['id', 'name', 'color'])
})

export const commentList = dispatch(async (client, texts, fl) => {
  const key = prepareReference(firstText(texts, 'issue key'))
  await checkIssueScope(client, key)
  const comments = await issueComments(client.transport, key)
  dates(comments)
  if (fl.asBool('json')) return ENC.encode(JSON.stringify(comments, null, 2) + '\n')
  const lines = comments.map((row) => {
    const user = handle(row.user ?? row.externalUser)
    const date = localDate(stringOf(row, 'createdAt'))
    const resolved = row.resolvedAt != null ? ' [resolved]' : ''
    return `${user} commented ${date} [${stringOf(row, 'id')}]${resolved}\n${stringOf(row, 'body')}\n\n`
  })
  return ENC.encode(lines.join(''))
})

export const userList = dispatch(async (client, _texts, fl) => {
  const users = await allUsers(client)
  return list(fl, users, 'NAME USERNAME EMAIL', ['name', 'displayName', 'email'])
})

export const documentList = dispatch(async (client, _texts, fl) => {
  const team = await resolveTeam(client, requireTeam(fl))
  const teamId = stringOf(team, 'id')
  const documents = await listTeamDocuments(client.transport, teamId)
  return list(fl, documents, 'TITLE UPDATED', ['title', 'updatedAt'])
})

export const documentView = dispatch(async (client, texts, fl) => {
  const documentId = firstText(texts, 'document id')
  for (const team of await filteredTeams(client)) {
    for (const document of await listTeamDocuments(client.transport, stringOf(team, 'id'))) {
      if (document.id === documentId) return detail(fl, document, 'title', 'content')
    }
  }
  throw enoent(documentId)
})

export const issueQuery = dispatch(async (client, _texts, fl) => {
  const query = fl.asStr('search')
  if (!query) throw new Error('a search query is required')
  const team = fl.asStr('team')
  if (Boolean(team) === fl.asBool('all_teams'))
    throw new Error('specify either --team or --all-teams')
  const teamId = team ? stringOf(await resolveTeam(client, team), 'id') : undefined
  const results = await searchIssues(
    client.transport,
    query,
    50,
    fl.asBool('search_comments'),
    teamId,
    client.teamIds,
  )
  return list(fl, results, 'ID TITLE STATE', ['identifier', 'title', 'state'])
})
