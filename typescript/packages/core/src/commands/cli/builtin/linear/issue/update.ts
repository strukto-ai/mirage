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
import { asObject, records, stringOf } from '../../../../../utils/records.ts'
import { getIssue, issueUpdate } from '../../../../../core/linear/client.ts'
import { FlagView } from '../../../../spec/flag_view.ts'
import { IOResult } from '../../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../../config.ts'
import type { PathSpec } from '../../../../../types.ts'
import { confirmation, markdownInput, issueFields, resolveIssue, resolveLabelId } from '../util.ts'
import { firstText } from '../../../operand.ts'

export async function update(
  accessor: LinearAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const issueId = await resolveIssue(accessor, firstText(texts, 'issue key'))
  const description = await markdownInput(fl, ctx, 'description')
  const add = fl.asList('add_label')
  const remove = fl.asList('remove_label')
  const labels = fl.asList('label')
  if (labels.length > 0 && (add.length > 0 || remove.length > 0))
    throw new Error('--label cannot be combined with --add-label or --remove-label')
  for (const [option, clear] of [
    ['assignee', 'unassign'],
    ['project', 'clear_project'],
    ['parent', 'clear_parent'],
    ['due_date', 'clear_due_date'],
  ] as const) {
    if (fl.asStr(option) && fl.asBool(clear))
      throw new Error(
        `--${option.replaceAll('_', '-')} cannot be combined with --${clear.replaceAll('_', '-')}`,
      )
  }
  let teamId = ''
  const existing = new Set<string>()
  if (
    fl.asStr('state') ||
    fl.asStr('project') ||
    labels.length > 0 ||
    add.length > 0 ||
    remove.length > 0
  ) {
    const current = await getIssue(accessor.transport, issueId)
    teamId = stringOf(asObject(current.team), 'id')
    for (const row of records(asObject(current.labels).nodes)) existing.add(stringOf(row, 'id'))
  }
  const fields = await issueFields(accessor, fl, teamId)
  if (add.length > 0 || remove.length > 0) {
    for (const name of add) existing.add(await resolveLabelId(accessor, teamId, name))
    for (const name of remove) existing.delete(await resolveLabelId(accessor, teamId, name))
    fields.labelIds = [...existing]
  }
  if (fl.asBool('unassign')) fields.assigneeId = null
  if (fl.asBool('clear_project')) fields.projectId = null
  if (fl.asBool('clear_due_date')) fields.dueDate = null
  if (fl.asBool('clear_parent')) fields.parentId = null
  const issue = await issueUpdate(accessor.transport, {
    issueId,
    title: fl.asStr('title') ?? null,
    description,
    fields,
  })
  const message = `Updated issue ${stringOf(issue, 'identifier')}: ${stringOf(issue, 'title')}`
  return [confirmation(message, issue), new IOResult()]
}
