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

import { jsonBytes } from '../../../../../core/render/json.ts'
import type { LinearAccessor } from '../../../../../accessor/linear.ts'
import { issueCreate, resolveTeam } from '../../../../../core/linear/client.ts'
import { normalizeIssue } from '../../../../../core/linear/normalize.ts'
import { FlagView } from '../../../../spec/flag_view.ts'
import { IOResult } from '../../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../../config.ts'
import type { PathSpec } from '../../../../../types.ts'
import { stringOf } from '../../../../../utils/records.ts'
import { issueFields, textOrStdin } from '../util.ts'

export async function create(
  accessor: LinearAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const team = await resolveTeam(accessor.transport, fl.asStr('team', ''))
  let description: string | null = null
  if (fl.asStr('description') !== undefined || ctx.stdin !== null) {
    description = await textOrStdin(fl.asStr('description'), ctx.stdin, 'description is required')
  }
  const teamId = stringOf(team, 'id')
  const issue = await issueCreate(accessor.transport, {
    teamId,
    title: fl.asStr('title', ''),
    description,
    fields: await issueFields(accessor, fl, teamId),
  })
  return [jsonBytes(normalizeIssue(issue)), new IOResult()]
}
