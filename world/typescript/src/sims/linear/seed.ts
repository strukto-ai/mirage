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

import { all, update } from '../../engine/index.ts'
import type { RowsWritten } from '../../engine/index.ts'
import { identifierNumber } from './nodes.ts'
import { writeLabelLinks } from './world.ts'
import type { Db } from './world.ts'

function parseLabelIds(raw: string | null): string[] {
  if (raw === null || raw === '') return []
  const parsed = JSON.parse(raw) as unknown
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
}

// Two facts the fixture states only implicitly, resolved once per seeded
// tenant rather than on every read.
//
// The issue number is the identifier's trailing digits (PLAT-2 -> 2, and 0
// for anything that does not end in -<digits>), which is what issueCreate
// counts up from. The generic seeder cannot derive it, because it is a
// function of another column.
//
// The label list arrives as a scalar array on the issue, which the seeder
// JSON-stringifies into Issue.labelIds. Expanding it here into IssueLabel
// rows and clearing the column leaves the link table as the only place a
// label membership lives, so a read never has to decide which of the two to
// believe.
//
// Issue.seq is renumbered across teams into one global ordinal, because the
// old sim held every issue in one insertion-ordered dict and IssueSearch
// pages out of it. The seeder can only count within a team's nested list.
//
// A rows call writes beside the issues the tenant holds, so it resolves only
// what a row still states that way: a label list, and a number left at 0.
// Every other issue keeps its links, its number and its place.
export async function afterRows(sql: Db, tenant: string, written: RowsWritten): Promise<void> {
  const teams = all<{ id: string }>(
    sql,
    'SELECT id FROM Team WHERE tenant = ? ORDER BY seq',
    tenant,
  )
  let ordinal = 0
  for (const team of teams) {
    const issues = all<{ id: string; identifier: string; number: number; labelIds: string | null }>(
      sql,
      'SELECT id, identifier, number, labelIds FROM Issue WHERE tenant = ? AND teamId = ? ORDER BY seq',
      tenant,
      team.id,
    )
    for (const issue of issues) {
      const where = { tenant, id: issue.id }
      const number = identifierNumber(issue.identifier)
      if (written.reset) update(sql, 'Issue', { number, labelIds: null, seq: ordinal }, where)
      else if (issue.number === 0) update(sql, 'Issue', { number }, where)
      ordinal += 1
      if (!written.reset && issue.labelIds === null) continue
      update(sql, 'Issue', { labelIds: null }, where)
      await writeLabelLinks(sql, tenant, issue.id, parseLabelIds(issue.labelIds))
    }
  }
}
