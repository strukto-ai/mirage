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

import type { LinearClient } from '../../../../../core/linear/client.ts'
import { asObject, requireId, stringOf } from '../../../../../utils/records.ts'
import { getIssue, issueUpdate, listTeamLabels } from '../../../../../core/linear/transport.ts'
import { FlagView } from '../../../../spec/flag_view.ts'
import { IOResult } from '../../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../../config.ts'
import type { PathSpec } from '../../../../../types.ts'
import { confirmation, markdownInput, issueFields, resolveIssue, resolveLabelId } from '../util.ts'
import { firstText } from '../../../operand.ts'

export async function update(
  client: LinearClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const issueId = await resolveIssue(client, firstText(texts, 'issue key'))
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
  let current: Record<string, unknown> = {}
  if (
    fl.asStr('state') ||
    fl.asStr('project') ||
    labels.length > 0 ||
    add.length > 0 ||
    remove.length > 0
  ) {
    current = await getIssue(client.transport, issueId)
  }
  const teamId = stringOf(asObject(current.team), 'id')
  const fields = await issueFields(client, fl, teamId)
  if (add.length > 0 || remove.length > 0) {
    const nodes = asObject(current.labels).nodes
    if (!Array.isArray(nodes)) throw new Error('issue returned no labels')
    const existing = new Set(nodes.map((row) => requireId(asObject(row))))
    const available = await listTeamLabels(client.transport, teamId)
    for (const name of add) existing.add(resolveLabelId(available, name))
    for (const name of remove) existing.delete(resolveLabelId(available, name))
    fields.labelIds = [...existing]
  }
  if (fl.asBool('unassign')) fields.assigneeId = null
  if (fl.asBool('clear_project')) fields.projectId = null
  if (fl.asBool('clear_due_date')) fields.dueDate = null
  if (fl.asBool('clear_parent')) fields.parentId = null
  const issue = await issueUpdate(client.transport, {
    issueId,
    title: fl.asStr('title') ?? null,
    description,
    fields,
  })
  const message = `Updated issue ${stringOf(issue, 'identifier')}: ${stringOf(issue, 'title')}`
  return [confirmation(message, issue), new IOResult()]
}
