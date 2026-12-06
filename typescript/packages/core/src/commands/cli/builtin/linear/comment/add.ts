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
import { commentCreate } from '../../../../../core/linear/client.ts'
import { normalizeComment } from '../../../../../core/linear/normalize.ts'
import { FlagView } from '../../../../spec/flag_view.ts'
import { IOResult } from '../../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../../config.ts'
import type { PathSpec } from '../../../../../types.ts'
import { resolveIssue, textOrStdin } from '../util.ts'
import { firstText } from '../../../operand.ts'
import { asObject, pickString } from '../../../../../utils/records.ts'

export async function add(
  accessor: LinearAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const issueId = await resolveIssue(accessor, firstText(texts, 'issue key'))
  const body = await textOrStdin(fl.asStr('body'), ctx.stdin, 'comment body is required')
  const comment = await commentCreate(accessor.transport, issueId, body)
  const issueKey = pickString(asObject(comment.issue), 'identifier')
  return [jsonBytes(normalizeComment(comment, issueId, issueKey)), new IOResult()]
}
