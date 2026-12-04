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

import type { SlackAccessor } from '../../accessor/slack.ts'
import { compactJsonBytes } from '../render/json.ts'

/** One page of the files shared in the workspace, newest first. */
export async function listFiles(
  accessor: SlackAccessor,
  channel: string | undefined,
  user: string | undefined,
  count: number,
  page: number,
): Promise<Uint8Array> {
  const params: Record<string, string> = { count: String(count), page: String(page) }
  if (channel) params.channel = channel
  if (user) params.user = user
  return compactJsonBytes(await accessor.transport.call('files.list', params))
}
