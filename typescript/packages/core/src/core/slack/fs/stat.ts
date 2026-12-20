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

import { dayStat, guardDay } from '../../time_range.ts'
import type { SlackAccessor } from '../../../accessor/slack.ts'
import { enoent } from '../../../errors/fs.ts'
import { makeStat, type StatHook } from '../../hierarchy/fs/stat.ts'
import { refusalsDenied } from '../client.ts'
import { sizedThreadJsonl } from '../history.ts'
import { detectScope } from '../scope.ts'

// A chat.jsonl, a files directory or a blob is what its day's listing names,
// which no day outside the mount's scope has; only a day itself exists beyond
// what is listed.
const day: StatHook<SlackAccessor> = dayStat<SlackAccessor>(guardDay)

// A listing names a thread without reading it and Slack reports no size, so
// the stat of one reads it for its own.
const thread: StatHook<SlackAccessor> = async (accessor, match, path, entry) => {
  await guardDay(accessor, match, path.virtual)
  if (entry === null) throw enoent(path)
  if (entry.size !== null) return entry
  const { channel_id: channelId, thread_ts: threadTs } = entry.extra
  const body = await refusalsDenied(path, () =>
    sizedThreadJsonl(accessor, String(channelId), String(threadTs)),
  )
  return entry.with({ size: body.byteLength })
}

export const stat = makeStat<SlackAccessor>(detectScope, { overrides: { day, thread } })
