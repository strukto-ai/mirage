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

import type { LinearAccessor } from '../../../../../accessor/linear.ts'
import { listTeamCycles, listTeamLabels, resolveTeam } from '../../../../../core/linear/client.ts'
import { enoent } from '../../../../../errors/fs.ts'
import { asObject, records, stringOf } from '../../../../../utils/records.ts'
import { compareCodePoints } from '../../../../../utils/sort.ts'
import { UsageError } from '../../../../errors.ts'
import type { FlagView } from '../../../../spec/flag_view.ts'
import { findUser, resolveProjectId } from '../util.ts'

const DATE =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[Tt ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:[Zz]|[+-][0-9]{2}:[0-9]{2}))?$/
const TYPES = ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled']
const FOOTER = "\n\nFor more information, try '--help'."

function dateFilter(name: string, value: string): string {
  const day = value.slice(0, 10)
  const instant = new Date(value)
  const midnight = new Date(day)
  if (
    !DATE.test(value) ||
    value.startsWith('0000-') ||
    value.slice(11, 13) === '24' ||
    !Number.isFinite(instant.valueOf()) ||
    !Number.isFinite(midnight.valueOf()) ||
    midnight.toISOString().slice(0, 10) !== day ||
    instant.getUTCFullYear() < 1 ||
    instant.getUTCFullYear() > 9999
  ) {
    throw new UsageError(
      `error: invalid value '${value}' for '--${name} <DATE>': ` +
        `expected a YYYY-MM-DD date or an RFC 3339 date-time, got ${JSON.stringify(value)}` +
        FOOTER,
    )
  }
  return instant.toISOString()
}

function exclusive(fl: FlagView, options: Record<string, string>): void {
  const selected = fl.typedOrder(...Object.keys(options))
  const [first, second] = selected.map((key) => options[key])
  if (first && second) {
    throw new UsageError(`error: the argument '${first}' cannot be used with '${second}'` + FOOTER)
  }
}

function stateIds(team: Record<string, unknown>, values: string[]): string[] {
  const states = records(asObject(team.states).nodes)
  const ids = new Set<string>()
  for (const value of values.length > 0 ? values : ['unstarted']) {
    const word = value.toLowerCase()
    const matches = states.filter((row) =>
      TYPES.includes(word)
        ? word === row.type
        : [stringOf(row, 'id').toLowerCase(), stringOf(row, 'name').toLowerCase()].includes(word),
    )
    if (matches.length === 0 && !TYPES.includes(word)) throw enoent(value)
    for (const match of matches) ids.add(stringOf(match, 'id'))
  }
  return [...ids].sort(compareCodePoints)
}

async function cycleId(accessor: LinearAccessor, teamId: string, value: string): Promise<string> {
  const cycles = await listTeamCycles(accessor.transport, teamId)
  const offsets = new Map([
    ['active', 0],
    ['next', 1],
    ['previous', -1],
  ])
  const offset = /^[+-][0-9]{1,9}$/.test(value) ? Number(value) : offsets.get(value)
  if (offset !== undefined) {
    const active = cycles.find((cycle) => cycle.isActive)
    if (active === undefined) throw enoent(value)
    value = String(Number(active.number) + offset)
  }
  for (const cycle of cycles) {
    if (
      value === String(cycle.number) ||
      value.toLowerCase() === stringOf(cycle, 'name').toLowerCase()
    )
      return stringOf(cycle, 'id')
  }
  throw enoent(value)
}

export async function issueFilters(
  accessor: LinearAccessor,
  teamKey: string,
  fl: FlagView,
): Promise<{ teamId: string; filters: Record<string, unknown>; priority: boolean }> {
  exclusive(fl, { state: '--state <STATE>', all_states: '--all-states' })
  exclusive(fl, {
    assignee: '--assignee <USER>',
    all_assignees: '--all-assignees',
    unassigned: '--unassigned',
  })
  const sort = fl.asStr('sort', 'priority')
  if (sort !== 'priority' && sort !== 'manual') {
    throw new UsageError(
      `error: invalid value '${sort}' for '--sort <SORT>'\n  [possible values: manual, priority]` +
        FOOTER,
    )
  }
  const filters: Record<string, unknown> = {}
  for (const [name, field] of [
    ['created_after', 'createdAt'],
    ['updated_after', 'updatedAt'],
  ] as const) {
    const value = fl.asStr(name)
    if (value !== undefined) filters[field] = { gte: dateFilter(name.replace('_', '-'), value) }
  }
  const team = await resolveTeam(accessor, teamKey)
  const teamId = stringOf(team, 'id')
  if (!fl.asBool('all_states')) filters.state = { id: { in: stateIds(team, fl.asList('state')) } }
  if (fl.asBool('unassigned')) filters.assignee = { null: true }
  else if (!fl.asBool('all_assignees')) {
    const who = fl.asStr('assignee', '@me')
    const user = await findUser(accessor, who === '@me' ? who : who.replace(/^@/, ''))
    filters.assignee = { id: { eq: user.id } }
  }
  const project = fl.asStr('project')
  if (project !== undefined)
    filters.project = { id: { eq: await resolveProjectId(accessor, teamId, project) } }
  const cycle = fl.asStr('cycle')
  if (cycle !== undefined) filters.cycle = { id: { eq: await cycleId(accessor, teamId, cycle) } }
  const labels = fl.asList('label')
  if (labels.length > 0) {
    const known = new Set(
      (await listTeamLabels(accessor.transport, teamId)).map((row) =>
        stringOf(row, 'name').toLowerCase(),
      ),
    )
    for (const label of labels) if (!known.has(label.toLowerCase())) throw enoent(label)
    filters.labels = { and: labels.map((label) => ({ some: { name: { eqIgnoreCase: label } } })) }
  }
  return { teamId, filters, priority: sort === 'priority' }
}
