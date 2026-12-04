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

import type { JsonValue, Reply } from '../../kit/typescript/index.ts'
import type { GwsState } from '../store/state.ts'
import type { CalendarEntry, CalendarEvent, EventTime } from '../store/types.ts'
import { asObj, asObjArr, asStr } from '../wire/json.ts'
import { holdsPhrase, termsOf } from '../wire/words.ts'
import type { JsonObj } from '../wire/json.ts'
import { googleError, ok } from '../wire/reply.ts'
import {
  eventEndMs,
  eventStartMs,
  formatEventTime,
  isIanaZone,
  parseDate,
  parseDateTime,
  slotMs,
} from './zone.ts'

const DEFAULT_MAX_RESULTS = 250

export function calendarOr404(st: GwsState, id: string): CalendarEntry | null {
  const key = id === 'primary' ? st.account().emailAddress : id
  return st.calendars.get(key) ?? null
}

export function eventsOf(st: GwsState, calendarId: string): Map<string, CalendarEvent> {
  let bucket = st.events.get(calendarId)
  if (bucket === undefined) {
    bucket = new Map()
    st.events.set(calendarId, bucket)
  }
  return bucket
}

export function fmtEvent(cal: CalendarEntry, ev: CalendarEvent, renderTz?: string): JsonObj {
  // The calendar's zone is what a single event renders in; a list
  // renders in the zone its `timeZone` parameter asked for, which is
  // the only place the two differ.
  const tz = renderTz ?? cal.timeZone
  const out: JsonObj = {
    kind: 'calendar#event',
    id: ev.id,
    status: ev.status,
    start: { ...formatEventTime(ev.start, tz) },
    end: { ...formatEventTime(ev.end, tz) },
    created: ev.created,
    updated: ev.updated,
    iCalUID: `${ev.id}@google.com`,
    htmlLink: `https://www.google.com/calendar/event?eid=${ev.id}`,
  }
  // freeBusyReader sees availability only: no summary, description or
  // location ever reaches the caller, which is what makes a day directory
  // on such a calendar render opaque busy blocks.
  if (cal.accessRole !== 'freeBusyReader') {
    if (ev.summary !== undefined) out.summary = ev.summary
    if (ev.description !== undefined) out.description = ev.description
    if (ev.location !== undefined) out.location = ev.location
    if (ev.attendees !== undefined) out.attendees = ev.attendees
    Object.assign(out, ev.details)
  }
  return out
}

// Each word is looked for on its own and whole, among the event's text and its
// guests.
export function matchesQ(ev: CalendarEvent, q: string): boolean {
  const guests = asObjArr(ev.attendees).flatMap((guest) => [guest.displayName, guest.email])
  const text = [ev.summary, ev.description, ev.location, ...guests].join(' ')
  return termsOf(q).every((term) => holdsPhrase(text, term))
}

const STATUSES = ['confirmed', 'tentative', 'cancelled']
const DETAILS = [
  'anyoneCanAddSelf',
  'attachments',
  'colorId',
  'conferenceData',
  'eventType',
  'extendedProperties',
  'guestsCanInviteOthers',
  'guestsCanModify',
  'guestsCanSeeOtherGuests',
  'recurrence',
  'reminders',
  'source',
  'transparency',
  'visibility',
]

/** The status a body sets, `fallback` when it sets none, or the 400 for a bad one. */
export function statusOf(body: JsonObj, fallback: string): string | Reply {
  if (body.status === undefined) return fallback
  const status = asStr(body.status) ?? ''
  return STATUSES.includes(status) ? status : invalidArgument('Invalid event status.')
}

/** The other fields a body sets, kept as they came. */
export function detailsOf(body: JsonObj): JsonObj {
  return Object.fromEntries(Object.entries(body).filter(([name]) => DETAILS.includes(name)))
}

export function listCalendarEvents(
  st: GwsState,
  cal: CalendarEntry,
  query: URLSearchParams,
): Reply {
  const asked = query.get('timeZone')
  // Rendering in this zone means handing it to Intl, which throws a
  // RangeError for anything it cannot resolve. The request is refused
  // instead of crashing the read. (The generic refusal, not a probed
  // per-field wording.)
  if (asked !== null && !isIanaZone(asked)) return invalidFormat()
  const tz = asked ?? cal.timeZone
  const syncToken = query.get('syncToken')
  if (syncToken !== null) return syncedEvents(st, cal, query, syncToken, tz)
  const showDeleted = query.get('showDeleted') === 'true'
  const q = query.get('q')
  const timeMin = query.get('timeMin')
  const timeMax = query.get('timeMax')
  let rows = [...eventsOf(st, cal.id).values()]
  if (!showDeleted) rows = rows.filter((ev) => ev.status !== 'cancelled')
  // timeMin is a lower bound on the event's END and timeMax an upper bound on
  // its START, both exclusive: the pair is an OVERLAP query, not containment,
  // so a multi-day or midnight-crossing event is returned by every day window
  // it touches.
  if (timeMin !== null) {
    const bound = Date.parse(timeMin)
    rows = rows.filter((ev) => eventEndMs(ev, cal.timeZone) > bound)
  }
  if (timeMax !== null) {
    const bound = Date.parse(timeMax)
    rows = rows.filter((ev) => eventStartMs(ev, cal.timeZone) < bound)
  }
  if (q !== null) rows = rows.filter((ev) => matchesQ(ev, q))
  if (query.get('orderBy') === 'startTime') {
    rows.sort((a, b) => eventStartMs(a, cal.timeZone) - eventStartMs(b, cal.timeZone))
  }
  // The first page fixes the sync token the listing ends with, and each page
  // token carries it beside the next row's index, so an event edited between
  // pages stays after that token and reaches the next pull.
  const paging = /^(\d+)\.(\d+)$/.exec(query.get('pageToken') ?? `${syncTokenOf(st)}.0`)
  if (paging === null) return googleError(400, 'Bad Request', 'INVALID_ARGUMENT')
  const [, bound = '0', offset = '0'] = paging
  const max = Number(query.get('maxResults') ?? String(DEFAULT_MAX_RESULTS))
  const start = Number(offset)
  const page = rows.slice(start, start + max)
  const out: JsonObj = {
    kind: 'calendar#events',
    summary: cal.summary,
    timeZone: tz,
    accessRole: cal.accessRole,
    // The list reports `tz` as the collection's zone, so its items are
    // rendered in it: `?timeZone=UTC` on a non-UTC calendar otherwise
    // reported UTC and handed back calendar-offset times, and a caller
    // grouping by local date read the wrong day.
    items: page.map((ev) => fmtEvent(cal, ev, tz)),
  }
  if (start + max < rows.length) out.nextPageToken = `${bound}.${start + max}`
  else out.nextSyncToken = bound
  return ok(out)
}

export interface EventTimes {
  start: EventTime
  end: EventTime
}

const MISSING_END = 'Missing end time.'
const EMPTY_RANGE = 'The specified time range is empty.'
// Google's refusal for an end that falls strictly before its start. Equal
// ends are ACCEPTED, for a timed event and an all-day one alike (probed
// live 2026-09-15), so the comparison here is `<`, never `<=`.

function invalidArgument(message: string): Reply {
  return googleError(400, message, 'INVALID_ARGUMENT')
}

// Google's answer for a value its parser cannot read at all: a bare
// `Bad Request`, with no mention of the field or the value. Probed live
// against an unparseable dateTime and an impossible calendar date
// (2026-02-30), which answer identically.
function invalidFormat(): Reply {
  return invalidArgument('Bad Request')
}

function readSlot(
  raw: JsonValue | undefined,
  fallback: EventTime | undefined,
): EventTime | undefined {
  if (raw === undefined) return fallback
  const o = asObj(raw)
  const slot: EventTime = {}
  const date = asStr(o.date)
  const dateTime = asStr(o.dateTime)
  const timeZone = asStr(o.timeZone)
  if (date !== undefined) slot.date = date
  if (dateTime !== undefined) slot.dateTime = dateTime
  if (timeZone !== undefined) slot.timeZone = timeZone
  return slot
}

// The refusal one slot earns, or null when it is a well-formed event time.
// The Event resource takes `date` as yyyy-mm-dd, `dateTime` as RFC3339 with
// an offset unless the slot names its own `timeZone`, and never both in
// one slot. Checked here, before anything is stored, because a value that
// gets through is one the read side turns into NaN: a bounded list drops
// the event, orderBy=startTime sorts on garbage, and free/busy skips it.
function slotRefusal(slot: EventTime, which: 'start' | 'end'): Reply | null {
  if (slot.date !== undefined && slot.dateTime !== undefined) {
    return invalidArgument(`Invalid ${which} time.`)
  }
  if (slot.timeZone !== undefined && !isIanaZone(slot.timeZone)) {
    return invalidArgument(`Invalid time zone definition for ${which} time.`)
  }
  if (slot.dateTime !== undefined) {
    const parsed = parseDateTime(slot.dateTime)
    if (parsed === null) return invalidFormat()
    // A readable wall clock with nothing to resolve it by is a different
    // refusal from an unreadable value, and the live API says so.
    if (parsed.offset === null && slot.timeZone === undefined) {
      return invalidArgument(`Missing time zone definition for ${which} time.`)
    }
  }
  if (slot.date !== undefined && parseDate(slot.date) === null) return invalidFormat()
  return null
}

// The start and end an insert or patch body asks for, or the 400 that
// refuses it. A patch falls back to the stored slot it does not mention,
// and is refused before anything replaces the stored event.
export function readEventTimes(
  body: JsonObj,
  calendarTz: string,
  fallback?: CalendarEvent,
): EventTimes | Reply {
  const start = readSlot(body.start, fallback?.start)
  const end = readSlot(body.end, fallback?.end)
  if (start === undefined || end === undefined) return invalidArgument(MISSING_END)
  for (const t of [start, end]) {
    if (t.date === undefined && t.dateTime === undefined) return invalidArgument(MISSING_END)
  }
  const refused = slotRefusal(start, 'start') ?? slotRefusal(end, 'end')
  if (refused !== null) return refused
  // Ordering is checked only once both slots are known readable, so a
  // malformed value earns its own refusal rather than an empty-range one.
  // The zone is the calendar's, which is what an all-day slot resolves by
  // and what makes a cross-zone pair compare as instants rather than as
  // wall clocks.
  const from = slotMs(start, calendarTz)
  const to = slotMs(end, calendarTz)
  if (from !== null && to !== null && to < from) return invalidArgument(EMPTY_RANGE)
  return { start, end }
}

export function makeEvent(
  st: GwsState,
  body: JsonObj,
  times: EventTimes,
  id?: string,
): CalendarEvent {
  const now = st.now()
  const ev: CalendarEvent = {
    id: id ?? freeEventId(st),
    status: asStr(body.status) ?? 'confirmed',
    start: times.start,
    end: times.end,
    details: detailsOf(body),
    created: now,
    updated: now,
  }
  const summary = asStr(body.summary)
  const description = asStr(body.description)
  const location = asStr(body.location)
  if (summary !== undefined) ev.summary = summary
  if (description !== undefined) ev.description = description
  if (location !== undefined) ev.location = location
  if (body.attendees !== undefined) ev.attendees = body.attendees
  return ev
}

// An event id as Calendar takes one from a caller: base32hex, 5 to 1024
// characters.
export function isEventId(id: string): boolean {
  return /^[a-v0-9]{5,1024}$/.test(id)
}

// Whether any calendar of the account already holds an event of this id.
export function eventIdTaken(st: GwsState, id: string): boolean {
  return [...st.events.values()].some((bucket) => bucket.has(id))
}

// The next minted id no event holds: a caller may pin an id of the minted
// shape, and a minted one must not replace it.
function freeEventId(st: GwsState): string {
  let id = st.nextEventId()
  while (eventIdTaken(st, id)) id = st.nextEventId()
  return id
}

// The sync token an events listing hands out: the last event change recorded.
export function syncTokenOf(st: GwsState): string {
  return String(st.counters.get('calendarChange') ?? 0)
}

// An events listing asked with a sync token: each event of the calendar made,
// changed or deleted since, at its newest state, a deleted one as Calendar
// names it, `cancelled` with its id alone. Every change is kept, so no token
// is too old; a test that wants Calendar's 410 for one arms it.
// The first page fixes the last change the pull covers, and each page token
// carries that bound and the change its page ended at. An event changed
// between pages leaves this pull, so the pages after it stay where they
// were, and its change reaches the next pull. A page token that is not one
// earns the generic refusal, not a probed wording.
function syncedEvents(
  st: GwsState,
  cal: CalendarEntry,
  query: URLSearchParams,
  token: string,
  tz: string,
): Reply {
  if (!/^\d+$/.test(token)) return googleError(400, 'Invalid sync token value.', 'INVALID_ARGUMENT')
  const after = Number(token)
  const page = /^(\d+)\.(\d+)$/.exec(query.get('pageToken') ?? `${syncTokenOf(st)}.${after}`)
  if (page === null) return googleError(400, 'Bad Request', 'INVALID_ARGUMENT')
  const bound = Number(page[1])
  const from = Number(page[2])
  const latest = new Map<string, number>()
  for (const [seq, calendarId, eventId] of st.calendarChanges) {
    if (seq <= after || calendarId !== cal.id) continue
    latest.delete(eventId)
    latest.set(eventId, seq)
  }
  const due = [...latest].filter(([, seq]) => seq > from && seq <= bound)
  const max = Number(query.get('maxResults') ?? String(DEFAULT_MAX_RESULTS))
  const shown = due.slice(0, max)
  const bucket = eventsOf(st, cal.id)
  const items: JsonValue[] = shown.map(([id]) => {
    const ev = bucket.get(id)
    return ev === undefined
      ? { kind: 'calendar#event', id, status: 'cancelled' }
      : fmtEvent(cal, ev, tz)
  })
  const out: JsonObj = {
    kind: 'calendar#events',
    summary: cal.summary,
    timeZone: tz,
    accessRole: cal.accessRole,
    items,
  }
  const last = shown.at(-1)
  if (due.length > max && last !== undefined) out.nextPageToken = `${bound}.${last[1]}`
  else out.nextSyncToken = String(bound)
  return ok(out)
}
