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

import type { ACCOUNT } from './config.ts'

// What a record's link needs of the account it is in.
export type Account = Pick<typeof ACCOUNT, 'portalId' | 'uiDomain'>

interface Kind {
  typeId: string
  // What HubSpot's messages call the type.
  legacy: string
  // What a read answers when no property is named.
  shown: string[]
  // What a search's text is looked for in: HubSpot's default searchable properties.
  searched: string[]
  // The searched properties HubSpot also reads as phone numbers, by their digits.
  phones: string[]
}

export const KINDS: Record<string, Kind> = {
  contacts: {
    typeId: '0-1',
    legacy: 'CONTACT',
    shown: ['email', 'firstname', 'lastname'],
    searched: [
      'firstname',
      'lastname',
      'email',
      'phone',
      'hs_additional_emails',
      'fax',
      'mobilephone',
      'company',
      'hs_marketable_until_renewal',
    ],
    phones: ['phone', 'mobilephone'],
  },
  companies: {
    typeId: '0-2',
    legacy: 'COMPANY',
    shown: ['domain', 'name'],
    searched: ['website', 'phone', 'name', 'domain'],
    phones: [],
  },
  deals: {
    typeId: '0-3',
    legacy: 'DEAL',
    shown: ['amount', 'closedate', 'dealname', 'dealstage', 'pipeline'],
    searched: ['dealname', 'pipeline', 'dealstage', 'description', 'dealtype'],
    phones: [],
  },
  tickets: {
    typeId: '0-5',
    legacy: 'TICKET',
    shown: [
      'content',
      'hs_pipeline',
      'hs_pipeline_stage',
      'hs_ticket_category',
      'hs_ticket_priority',
      'subject',
    ],
    searched: ['subject', 'content', 'hs_pipeline_stage', 'hs_ticket_category', 'hs_ticket_id'],
    phones: [],
  },
  notes: { typeId: '0-46', legacy: 'NOTE', shown: [], searched: ['hs_note_body'], phones: [] },
  meetings: {
    typeId: '0-47',
    legacy: 'MEETING_EVENT',
    shown: [],
    searched: ['hs_meeting_title', 'hs_meeting_body'],
    phones: [],
  },
  calls: {
    typeId: '0-48',
    legacy: 'CALL',
    shown: [],
    // HubSpot lists hs_body_preview, the notes as plain text, yet its search
    // finds the words of the notes' markup too: it reads the notes as stored.
    searched: ['hs_call_title', 'hs_call_body'],
    phones: [],
  },
  emails: {
    typeId: '0-49',
    legacy: 'EMAIL',
    shown: [],
    searched: ['hs_email_subject'],
    phones: [],
  },
  tasks: {
    typeId: '0-27',
    legacy: 'TASK',
    shown: [],
    searched: ['hs_task_body', 'hs_task_subject'],
    phones: [],
  },
  products: {
    typeId: '0-7',
    legacy: 'PRODUCT',
    shown: ['description', 'name', 'price'],
    searched: ['name', 'description', 'price', 'hs_sku'],
    phones: [],
  },
  // HubSpot names no searched property of a line item.
  line_items: {
    typeId: '0-8',
    legacy: 'LINE_ITEM',
    shown: ['amount', 'price', 'quantity'],
    searched: [],
    phones: [],
  },
  quotes: {
    typeId: '0-14',
    legacy: 'QUOTE',
    shown: ['hs_expiration_date', 'hs_public_url_key', 'hs_status', 'hs_title'],
    searched: [
      'hs_sender_firstname',
      'hs_sender_lastname',
      'hs_proposal_slug',
      'hs_title',
      'hs_sender_company_name',
      'hs_sender_email',
      'hs_quote_number',
      'hs_public_url_key',
    ],
    phones: [],
  },
}

// Each name a type goes by: its own, its ID, and the one HubSpot's messages use,
// without its `_EVENT` too.
const NAMES = new Map(
  Object.entries(KINDS).flatMap(([kind, { typeId, legacy }]) =>
    [kind, typeId, legacy.toLowerCase(), legacy.toLowerCase().replace('_event', '')].map(
      (name): [string, string] => [name, kind],
    ),
  ),
)

/** The type a request names, in any case of letters. */
export const kindOf = (name: string): string | undefined => NAMES.get(name.toLowerCase())

const RECORDS = new Set(['contacts', 'companies', 'deals', 'tickets', 'products', 'line_items'])

export const isRecord = (kind: string): boolean => RECORDS.has(kind)

export const createdName = (kind: string): string =>
  isRecord(kind) ? 'createdate' : 'hs_createdate'

export const modifiedName = (kind: string): string =>
  kind === 'contacts' ? 'lastmodifieddate' : 'hs_lastmodifieddate'

// The type of the plain link from one kind to another.
export const LINK_TYPES: Record<string, Record<string, number>> = {
  contacts: {
    contacts: 449,
    companies: 279,
    deals: 4,
    tickets: 15,
    notes: 201,
    calls: 193,
    emails: 197,
    meetings: 199,
    tasks: 203,
    quotes: 70,
  },
  companies: {
    contacts: 280,
    companies: 450,
    deals: 342,
    tickets: 340,
    notes: 189,
    calls: 181,
    emails: 185,
    meetings: 187,
    tasks: 191,
    quotes: 72,
  },
  deals: {
    contacts: 3,
    companies: 341,
    deals: 451,
    tickets: 27,
    notes: 213,
    calls: 205,
    emails: 209,
    meetings: 211,
    tasks: 215,
    products: 630,
    line_items: 19,
    quotes: 63,
  },
  tickets: {
    contacts: 16,
    companies: 339,
    deals: 28,
    tickets: 452,
    notes: 227,
    calls: 219,
    emails: 223,
    meetings: 225,
    tasks: 229,
  },
  notes: { contacts: 202, companies: 190, deals: 214, tickets: 228 },
  calls: {
    contacts: 194,
    companies: 182,
    deals: 206,
    tickets: 220,
    calls: 1032,
    meetings: 399,
    tasks: 2957,
  },
  emails: { contacts: 198, companies: 186, deals: 210, tickets: 224, meetings: 1127 },
  meetings: {
    contacts: 200,
    companies: 188,
    deals: 212,
    tickets: 226,
    calls: 400,
    emails: 1128,
    tasks: 1094,
  },
  tasks: {
    contacts: 204,
    companies: 192,
    deals: 216,
    tickets: 230,
    calls: 2958,
    meetings: 1093,
    tasks: 1309,
  },
  products: { deals: 631 },
  line_items: { deals: 20, quotes: 68 },
  quotes: { line_items: 67, contacts: 69, companies: 71, deals: 64 },
}

export interface LinkType {
  typeId: number
  label: string | null
}

// A record's first company is its primary one: the extra link to it, and back.
export const PRIMARY: Record<string, [LinkType, LinkType]> = {
  contacts: [
    { typeId: 1, label: 'Primary' },
    { typeId: 2, label: 'Contact with Primary Company' },
  ],
  deals: [
    { typeId: 5, label: 'Primary' },
    { typeId: 6, label: 'Deal with Primary Company' },
  ],
  tickets: [
    { typeId: 26, label: 'Primary' },
    { typeId: 25, label: 'Ticket with Primary Company' },
  ],
}

/** The page HubSpot shows a record on; a meeting has none. */
export function urlOf(kind: string, id: string, { portalId, uiDomain }: Account): string {
  const app = `https://${uiDomain}`
  const typeId = KINDS[kind]?.typeId ?? ''
  const filter = [{ property: 'hs_object_id', operator: 'EQ', value: id }]
  const filters = encodeURIComponent(JSON.stringify(filter))
  if (isRecord(kind)) return `${app}/contacts/${portalId}/record/${typeId}/${id}`
  if (kind === 'calls') return `${app}/calls/${portalId}/review/${id}`
  if (kind === 'tasks') return `${app}/tasks/${portalId}/view/all/task/${id}`
  if (kind === 'emails') return `${app}/contacts/${portalId}/objects/${typeId}?filters=${filters}`
  if (kind === 'meetings') return ''
  return `${app}/contacts/${portalId}/objects/${typeId}/views/all/list?filters=${filters}`
}
