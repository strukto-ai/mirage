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

import { stringOf } from '../../../../../utils/records.ts'
import type { LinearAccessor } from '../../../../../accessor/linear.ts'
import { issueCreate, resolveTeam } from '../../../../../core/linear/client.ts'
import { FlagView } from '../../../../spec/flag_view.ts'
import { IOResult } from '../../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../../config.ts'
import type { PathSpec } from '../../../../../types.ts'
import { confirmation, markdownInput, issueFields } from '../util.ts'

export async function create(
  accessor: LinearAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const team = await resolveTeam(accessor, fl.asStr('team', ''))
  const description = await markdownInput(fl, ctx, 'description')
  const teamId = stringOf(team, 'id')
  const issue = await issueCreate(accessor.transport, {
    teamId,
    title: fl.asStr('title', ''),
    description,
    fields: await issueFields(accessor, fl, teamId),
  })
  const message = `Created issue ${stringOf(issue, 'identifier')}: ${stringOf(issue, 'title')}`
  return [
    confirmation(message, issue),
    new IOResult({
      stderr: new TextEncoder().encode(`Creating issue in ${stringOf(team, 'key')}\n`),
    }),
  ]
}
