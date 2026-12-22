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

import type { GmailChange, GmailDraft, GmailLabel, GmailMessage } from './types.ts'

export const GMAIL_DOMAIN = 'gmail.com'

export const SYSTEM_LABELS = [
  'INBOX',
  'SENT',
  'DRAFT',
  'UNREAD',
  'TRASH',
  'SPAM',
  'STARRED',
  'IMPORTANT',
  'CHAT',
  'CATEGORY_PERSONAL',
  'CATEGORY_SOCIAL',
  'CATEGORY_PROMOTIONS',
  'CATEGORY_UPDATES',
  'CATEGORY_FORUMS',
]

/** One account's mail: all that a key opening it can reach. */
export interface Mailbox {
  /** The address the world declares; null for the world's own account. */
  readonly address: string | null
  readonly messages: Map<string, GmailMessage>
  readonly labels: Map<string, GmailLabel>
  readonly drafts: Map<string, GmailDraft>
  readonly changes: GmailChange[]
}

/** An empty mailbox; a declared person's has the system labels built in. */
export function newMailbox(address: string | null): Mailbox {
  const system = address === null ? [] : SYSTEM_LABELS
  return {
    address,
    messages: new Map(),
    labels: new Map(system.map((id) => [id, { id, name: id, type: 'system' }])),
    drafts: new Map(),
    changes: [],
  }
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase()
}

/** The key mail is delivered by: no capitals or `+tag`, and no dots at gmail.com. */
export function mailboxKey(address: string): string {
  const domain = domainOf(address)
  const local = address.slice(0, address.lastIndexOf('@')).toLowerCase().split('+')[0] ?? ''
  return `${domain === GMAIL_DOMAIN ? local.replaceAll('.', '') : local}@${domain}`
}
