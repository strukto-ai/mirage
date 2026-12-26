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

import type { SlackClient } from './client.ts'
import type { SlackResponse } from './transport.ts'

/** Post a message at `postAt`, in Unix seconds. */
export function scheduleMessage(
  client: SlackClient,
  channelId: string,
  text: string,
  postAt: number,
  threadTs?: string,
): Promise<SlackResponse> {
  return client.transport.call('chat.scheduleMessage', undefined, {
    channel: channelId,
    text,
    post_at: postAt,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  })
}

/** The messages waiting to be posted, in one channel when it is given. */
export async function listScheduledMessages(
  client: SlackClient,
  channelId?: string,
): Promise<unknown[]> {
  const found: unknown[] = []
  let cursor = ''
  do {
    const data = await client.transport.call('chat.scheduledMessages.list', undefined, {
      ...(channelId ? { channel: channelId } : {}),
      ...(cursor === '' ? {} : { cursor }),
    })
    if (Array.isArray(data.scheduled_messages))
      found.push(...(data.scheduled_messages as unknown[]))
    const meta = data.response_metadata as { next_cursor?: string } | undefined
    cursor = meta?.next_cursor ?? ''
  } while (cursor !== '')
  return found
}

/** Cancel a message waiting to be posted. */
export function deleteScheduledMessage(
  client: SlackClient,
  channelId: string,
  scheduledId: string,
): Promise<SlackResponse> {
  return client.transport.call('chat.deleteScheduledMessage', undefined, {
    channel: channelId,
    scheduled_message_id: scheduledId,
  })
}
