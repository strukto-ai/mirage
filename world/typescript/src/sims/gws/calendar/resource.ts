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

import { createHash } from 'node:crypto'

import type { JsonValue } from '../../../engine/index.ts'
import type { GwsState } from '../store/state.ts'
import type { CalendarEntry, CalendarEvent } from '../store/types.ts'
import { asObj, asObjArr, asStr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { instanceOf } from './recurrence.ts'
import { formatEventTime } from './zone.ts'

const GROUP = '@group.calendar.google.com'

/** What a request says of the events it answers with. */
export interface View {
  tz: string
  maxAttendees: number | undefined
}

// The default reminders are for events with a time.
function defaultsOf(ev: CalendarEvent): JsonObj {
  return { reminders: { useDefault: ev.start.date === undefined } }
}

/** Calendar's access roles, the least first. */
export const ROLES = ['freeBusyReader', 'reader', 'writerWithoutPrivateAccess', 'writer', 'owner']

/** Whether the account sees more of an event than when it is. */
export function isVisible(cal: CalendarEntry, ev: CalendarEvent): boolean {
  const { visibility } = ev.details
  if (visibility === 'public' || cal.accessRole === 'owner' || cal.accessRole === 'writer') {
    return true
  }
  return (
    cal.accessRole !== 'freeBusyReader' && visibility !== 'private' && visibility !== 'confidential'
  )
}

/**
 * How much an event's visibility hides. Calendar gives a series a stricter one
 * set on an instance, and ignores a looser one.
 */
export function strictness({ details }: CalendarEvent): number {
  return ['public', 'default', 'private', 'confidential'].indexOf(
    asStr(details.visibility) ?? 'default',
  )
}

/** An event's details with the visibility of another. */
export function withVisibility({ details }: CalendarEvent, from: CalendarEvent): JsonObj {
  const { visibility } = from.details
  const { visibility: _, ...rest } = details
  return visibility === undefined ? rest : { ...rest, visibility }
}

/**
 * Live, twice the microseconds of the event's last write. A write of reminders
 * alone does not move `updated`, so it tells here in the part of a millisecond.
 */
function etagOf(ev: CalendarEvent): string {
  const { reminders } = ev.details
  const digest = createHash('sha256')
    .update(JSON.stringify(reminders ?? null))
    .digest()
  const part = reminders === undefined ? 0 : (digest.readUInt16BE() % 1000) * 2
  return `"${String(Date.parse(ev.updated) * 2000 + part)}"`
}

/** The id an event has in every calendar program, the same for each instance of a series. */
export function uidOf(ev: CalendarEvent): string {
  return asStr(ev.details.iCalUID) ?? `${instanceOf(ev) ?? ev.id}@google.com`
}

export function organizerOf(cal: CalendarEntry): JsonObj {
  return {
    email: cal.id,
    ...(cal.primary === true ? {} : { displayName: cal.summary }),
    self: true,
  }
}

// A row need not say who made it: on a calendar the account writes to that is
// the account, on any other the calendar.
function creatorOf(st: GwsState, cal: CalendarEntry, ev: CalendarEvent): JsonObj {
  const shared = cal.accessRole === 'freeBusyReader' || cal.accessRole === 'reader'
  const email =
    asStr(asObj(ev.details.creator).email) ?? (shared ? cal.id : st.account().emailAddress)
  return { email, ...(email === cal.id ? { self: true } : {}) }
}

function guestsOf(cal: CalendarEntry, ev: CalendarEvent, most?: number): JsonObj {
  if (ev.attendees === undefined) return {}
  const own = cal.id.toLowerCase()
  const guests = asObjArr(ev.attendees).map((guest): JsonObj => ({
    ...guest,
    ...(asStr(guest.email)?.toLowerCase() === own ? { organizer: true, self: true } : {}),
    responseStatus: guest.responseStatus ?? 'needsAction',
  }))
  return most === undefined || guests.length <= most
    ? { attendees: guests }
    : { attendees: guests.filter((guest) => guest.self === true), attendeesOmitted: true }
}

function meetLinkOf(ev: CalendarEvent): JsonObj {
  const { conferenceSolution, entryPoints } = asObj(ev.details.conferenceData)
  const meets = asObj(asObj(conferenceSolution).key).type === 'hangoutsMeet'
  const uri = asObjArr(entryPoints).find((point) => point.entryPointType === 'video')?.uri
  return meets && uri !== undefined ? { hangoutLink: uri } : {}
}

function seriesFields(ev: CalendarEvent, tz: string): JsonObj {
  const recurringEventId = instanceOf(ev)
  if (recurringEventId === undefined) return {}
  const originalStartTime = { ...formatEventTime(asObj(ev.details.originalStartTime), tz) }
  return { recurringEventId, originalStartTime }
}

/** An event with what every answer fills in, so that a caller may send it back and change nothing. */
export function asRead(cal: CalendarEntry, ev: CalendarEvent): CalendarEvent {
  return { ...ev, ...guestsOf(cal, ev), details: { ...defaultsOf(ev), ...ev.details } }
}

/** A cancelled event where a listing does not show it whole: what names it, and no more. */
export function cancelledStub(ev: CalendarEvent, tz: string): JsonObj {
  return {
    kind: 'calendar#event',
    etag: etagOf(ev),
    id: ev.id,
    status: 'cancelled',
    ...seriesFields(ev, tz),
  }
}

export function fmtEvent(
  st: GwsState,
  cal: CalendarEntry,
  ev: CalendarEvent,
  { tz, maxAttendees }: View,
): JsonObj {
  const link = `${ev.id} ${cal.id.replace(GROUP, '@g')}`
  const { recurrence } = ev.details
  const out: JsonObj = {
    kind: 'calendar#event',
    etag: etagOf(ev),
    id: ev.id,
    status: ev.status,
    start: { ...formatEventTime(ev.start, tz) },
    end: { ...formatEventTime(ev.end, tz) },
    created: ev.created,
    updated: ev.updated,
    iCalUID: uidOf(ev),
    htmlLink: `https://www.google.com/calendar/event?eid=${Buffer.from(link).toString('base64url')}`,
    eventType: 'default',
    ...(recurrence === undefined || cal.accessRole === 'freeBusyReader' ? {} : { recurrence }),
    ...seriesFields(ev, tz),
  }
  // The rest never reaches a caller who may only see when the event is, which
  // is what makes a day directory on such a calendar render opaque busy blocks.
  if (!isVisible(cal, ev)) return out
  const text: Record<string, JsonValue | undefined> = {
    summary: ev.summary,
    description: ev.description,
    location: ev.location,
  }
  for (const [name, value] of Object.entries(text)) if (value !== undefined) out[name] = value
  return {
    ...out,
    organizer: organizerOf(cal),
    sequence: 0,
    ...defaultsOf(ev),
    ...meetLinkOf(ev),
    ...ev.details,
    creator: creatorOf(st, cal, ev),
    ...guestsOf(cal, ev, maxAttendees),
    ...seriesFields(ev, tz),
  }
}
