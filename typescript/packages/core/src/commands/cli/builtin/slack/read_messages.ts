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
import { conversationId } from '../../../../core/slack/channels.ts'
import { fetchRecentMessages, fetchThreadMessages } from '../../../../core/slack/history.ts'
import { IOResult } from '../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import type { PathSpec } from '../../../../types.ts'
import type { SlackAccessor } from '../../../../accessor/slack.ts'
import { compactJsonBytes } from '../../../../core/render/json.ts'

export async function readMessages(
  accessor: SlackAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const channel = await conversationId(accessor, fl.asStr('channel', ''))
  const limit = fl.asInt('limit', 20)
  const after = fl.asStr('after')
  const before = fl.asStr('before')
  const threadTs = fl.asStr('thread_ts')
  const result = threadTs
    ? await fetchThreadMessages(accessor, channel, threadTs, limit, after, before)
    : await fetchRecentMessages(accessor, channel, limit, after, before)
  return [compactJsonBytes(result), new IOResult()]
}
