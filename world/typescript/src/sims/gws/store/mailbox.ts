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

import { GMAIL_DOMAIN, SYSTEM_LABELS } from './constants.ts'
import type { GmailChange, GmailDraft, GmailLabel, GmailMessage } from './types.ts'

/** One account's mail: all that a key opening it can reach. */
export interface Mailbox {
  /** The address the world declares; null for the world's own account. */
  readonly address: string | null
  readonly messages: Map<string, GmailMessage>
  readonly labels: Map<string, GmailLabel>
  readonly drafts: Map<string, GmailDraft>
  readonly changes: GmailChange[]
}

export function addSystemLabels(box: Mailbox): void {
  for (const id of SYSTEM_LABELS) box.labels.set(id, { id, name: id, type: 'system' })
}

export function newMailbox(address: string | null): Mailbox {
  return {
    address,
    messages: new Map(),
    labels: new Map(),
    drafts: new Map(),
    changes: [],
  }
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase()
}

/** An address as Gmail compares two: no capitals, and no dots at gmail.com. */
export function addressKey(address: string): string {
  const domain = domainOf(address)
  const local = address.slice(0, address.lastIndexOf('@')).toLowerCase()
  return `${domain === GMAIL_DOMAIN ? local.replaceAll('.', '') : local}@${domain}`
}

/** The key mail is delivered by: the address without its `+tag`. */
export function mailboxKey(address: string): string {
  const at = address.lastIndexOf('@')
  const local = address.slice(0, at)
  const tag = local.indexOf('+', local.lastIndexOf('@') + 1)
  return addressKey(tag === -1 ? address : local.slice(0, tag) + address.slice(at))
}
