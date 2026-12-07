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

import { TICK_MS } from '../../kit/typescript/index.ts'
import type { Clock } from '../../kit/typescript/index.ts'
import type {
  CalendarEntry,
  CalendarEvent,
  ContactGroup,
  DocBody,
  DriveEntry,
  DriveItem,
  FormDoc,
  GmailChange,
  GmailChangeKind,
  GmailDraft,
  GmailLabel,
  GmailMessage,
  Permission,
  Person,
  Presentation,
  Spreadsheet,
} from './types.ts'

export interface Account {
  emailAddress: string
  displayName: string
}

/** The name an address of the shape `first.last@` spells. */
export function nameOf(address: string): string {
  const words = (address.split('@')[0] ?? '').split('.')
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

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

// Non-UTC on purpose: a UTC default would hide exactly the day-bucketing
// bugs this mock exists to catch. /reset can pin a different one.
export const DEFAULT_CALENDAR_TZ = 'Asia/Hong_Kong'

export const ID_WIDTH = 4
export const EVENT_ID_WIDTH = 23

// A real Drive file id's length: 44 characters for a Docs, Sheets, Slides or
// Forms file, 33 for any other file or folder. A minted one is its kind
// zero-padded to that length, so it reads as the mock's and measures as
// Google's.
const DRIVE_ID_LENGTH: Readonly<Record<string, number>> = {
  doc: 44,
  sheet: 44,
  pres: 44,
  form: 44,
  f: 33,
}

// ONE TENANT'S WORLD, in the shapes the handlers and renderers read.
//
// This is a working copy, not the store: `loadState` fills it from the tenant's
// rows and `saveState` writes it back at the bottom of a write, with
// `store/cache.ts` holding it between requests on one run. SQLite is the
// authority either side of that, which is what buys the per-run persistence,
// the scoped /reset and the seeded-template copy that the in-memory version
// could not have.
//
// Whole-world load and whole-world flush, rather than per-entity queries in
// each handler, for two reasons. The Router serializes writes per run and makes
// a read wait for them, so read-modify-write of a whole tenant is atomic here
// in a way it would not be in a server that answered concurrently. And the
// alternative asks 38 handlers to remember to persist what they just mutated,
// where forgetting is silent: the request that mutated still answers correctly
// from the object in hand, and only the NEXT request sees the loss. A fake's
// world is bounded by its fixture, so paying for the whole of it is the cheaper
// side of that trade.
//
// The clock and the mint counters are gws's own here, not the kit's Clock and
// Minter, because both have to survive into a template copy; see Meta and
// Counter in integ/prisma/gws.prisma.
export class GwsState {
  files = new Map<string, DriveItem>()
  drives = new Map<string, DriveEntry>()
  docs = new Map<string, DocBody>()
  sheets = new Map<string, Spreadsheet>()
  presentations = new Map<string, Presentation>()
  messages = new Map<string, GmailMessage>()
  labels = new Map<string, GmailLabel>()
  drafts = new Map<string, GmailDraft>()
  calendars = new Map<string, CalendarEntry>()
  events = new Map<string, Map<string, CalendarEvent>>()
  forms = new Map<string, FormDoc>()
  people = new Map<string, Person>()
  contactGroups = new Map<string, ContactGroup>()
  counters = new Map<string, number>()
  // Each Drive change: its seq, the file, when it happened, and for a
  // removal, who could read the file as it went.
  changes: [number, string, string, Permission[]?][] = []
  gmailChanges: GmailChange[] = []
  calendarChanges: [number, string, string][] = []
  readonly epochMs: number
  ticks: number
  // Both are the request's: the person whose key it carries, in a world
  // several people share, and the run's clock while that runs on.
  viewer: string | undefined
  clock: Clock | undefined

  constructor(epochMs: number, ticks = 0) {
    this.epochMs = epochMs
    this.ticks = ticks
  }

  // The account a call acts as: the request's person, or the world's own.
  account(): Account {
    if (this.viewer !== undefined) {
      return { emailAddress: this.viewer, displayName: nameOf(this.viewer) }
    }
    return this.defaultAccount()
  }

  // The world's own account, which a call naming no person acts as and which
  // owns what such calls made: the one whose primary calendar this is.
  // Google names that calendar by the account's address.
  defaultAccount(): Account {
    const own = [...this.calendars.values()].find((cal) => cal.primary === true)
    return own === undefined
      ? { emailAddress: 'integ@example.com', displayName: 'Integ User' }
      : { emailAddress: own.id, displayName: own.summary }
  }

  // Record that a Drive file was made, changed or removed, for changes.list,
  // at the time of the request's last tick: the change happened then, and
  // reading the clock again would advance it. A removal names who could
  // read the file, the only people its change is then shown to.
  noteChange(fileId: string, audience?: Permission[]): void {
    const item = this.files.get(fileId)
    if (item !== undefined) item.modifiedBy = this.account().emailAddress
    const at = [this.next('change'), fileId, this.current()] as const
    this.changes.push(audience === undefined ? [...at] : [...at, audience])
  }

  // Record a change to a mailbox, for history.list; its seq is the history id
  // the profile then reports.
  noteGmail(kind: GmailChangeKind, msg: GmailMessage, labelIds: string[] = []): void {
    if ((kind === 'labelsAdded' || kind === 'labelsRemoved') && labelIds.length === 0) return
    this.gmailChanges.push({
      seq: this.next('history'),
      kind,
      messageId: msg.id,
      threadId: msg.threadId,
      labelIds,
    })
  }

  // Record that an event was made, changed or deleted, for an events listing
  // asked with a sync token.
  noteCalendarChange(calendarId: string, eventId: string): void {
    this.calendarChanges.push([this.next('calendarChange'), calendarId, eventId])
  }

  // Per kind, so a new Doc does not advance the next file id.
  next(kind: string): number {
    const n = (this.counters.get(kind) ?? 0) + 1
    this.counters.set(kind, n)
    return n
  }

  // Zero-padded per kind, a Drive file's to Drive's id length; the kit's own
  // `{kind}_new_{n}` format has no padding, so the width is applied here
  // rather than through Minter.mint.
  nextId(kind: string): string {
    const length = DRIVE_ID_LENGTH[kind]
    const width = length === undefined ? ID_WIDTH : length - kind.length
    return `${kind}${String(this.next(kind)).padStart(width, '0')}`
  }

  // Real Google event ids are 26 chars of base32hex (0-9a-v); filenames on a
  // gcal mount embed them, so the mock must produce the real shape, not a
  // short counter. Deterministic so integ truth files stay stable.
  nextEventId(): string {
    return `evt${String(this.next('event')).padStart(EVENT_ID_WIDTH, '0')}`
  }

  // Frozen at the epoch with a +1s tick per touch, which is the kit Clock's
  // arithmetic; only the storage differs.
  nowMs(): number {
    this.ticks += 1
    return this.readMs()
  }

  private readMs(): number {
    if (this.clock !== undefined) return Date.parse(this.clock.lastIso())
    return this.epochMs + this.ticks * TICK_MS
  }

  now(): string {
    return new Date(this.nowMs()).toISOString()
  }

  // The time of the last tick, without taking another.
  current(): string {
    return new Date(this.readMs()).toISOString()
  }
}
