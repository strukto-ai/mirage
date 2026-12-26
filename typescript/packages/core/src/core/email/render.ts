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

import type { fetchMessage } from './transport.ts'

const encoder = new TextEncoder()

/**
 * Projects a fetched message onto the document mirage serves.
 *
 * INTERNALDATE is dropped: it is the mailbox's own arrival stamp, which
 * picks the date directory when the `Date:` header is missing, not a
 * field of the message. The gmail backend keeps its internalDate out of
 * the rendered JSON the same way.
 */
function messageDocument(
  message: Awaited<ReturnType<typeof fetchMessage>>,
): Partial<Awaited<ReturnType<typeof fetchMessage>>> {
  const transport: readonly string[] = TRANSPORT_KEYS
  return Object.fromEntries(
    Object.entries(message).filter(([key]) => !transport.includes(key)),
  ) as Partial<Awaited<ReturnType<typeof fetchMessage>>>
}

export function messageJsonText(message: Awaited<ReturnType<typeof fetchMessage>>): string {
  return JSON.stringify(messageDocument(message))
}

export function messageJsonBytes(message: Awaited<ReturnType<typeof fetchMessage>>): Uint8Array {
  // Single renderer for .email.json: the listing fetches the full message
  // source and parses it exactly like read() does, so sizing a listed
  // header dict here yields the byte length read() will return. Every
  // other serializer of a fetched message routes through here too, so
  // `himalaya message read` cannot drift from `cat`.
  return encoder.encode(messageJsonText(message))
}

const TRANSPORT_KEYS = ['internalDate', 'rawSize', 'attached'] as const
