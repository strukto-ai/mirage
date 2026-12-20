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

import { FlagView } from '../../../spec/flag_view.ts'
import type { SlackUser } from '../../../../core/slack/types.ts'
import { listChannelMembers, listUsers } from '../../../../core/slack/users.ts'
import { IOResult } from '../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import type { PathSpec } from '../../../../types.ts'
import type { SlackAccessor } from '../../../../accessor/slack.ts'
import { compactJsonBytes } from '../../../../core/render/json.ts'

/** The users whose name, real name or email holds the text, in any case. */
function matchingUsers(users: SlackUser[], query: string): SlackUser[] {
  const q = query.toLowerCase()
  return users.filter((u) => {
    if ((u.name ?? '').toLowerCase().includes(q)) return true
    if ((u.real_name ?? '').toLowerCase().includes(q)) return true
    const email = u.profile?.email ?? ''
    if (email.toLowerCase().includes(q)) return true
    return false
  })
}

export async function listMembers(
  accessor: SlackAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const channel = fl.asStr('channel')
  const users = channel ? await listChannelMembers(accessor, channel) : await listUsers(accessor)
  return [compactJsonBytes(matchingUsers(users, fl.asStr('query', ''))), new IOResult()]
}
