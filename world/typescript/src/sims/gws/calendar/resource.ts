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
import type { CalendarEntry, CalendarEvent } from '../store/types.ts'
import { asObj, asObjArr, asStr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { isPersonal, same } from './access.ts'
import type { SeenCalendar } from './access.ts'
import { instanceOf } from './recurrence.ts'
import { formatEventTime } from './zone.ts'

const GROUP = '@group.calendar.google.com'
const NO_TIME = [
  { dateTime: '2000-01-01T00:00:00Z', timeZone: 'UTC' },
  { dateTime: '2000-01-02T00:00:00Z', timeZone: 'UTC' },
] as const

/** What a request says of the events it answers with. */
export interface View {
  tz: string
  maxAttendees: number | undefined
}

// The default reminders are for events with a time.
function defaultsOf(ev: CalendarEvent): JsonObj {
  return { reminders: { useDefault: ev.start.date === undefined } }
}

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

// What a calendar somebody made is called where it stands for a person.
function nameOf(cal: CalendarEntry): string | undefined {
  return isPersonal(cal) ? undefined : cal.summary
}

/** Whose event it is: the calendar's it is on, unless that has a copy. */
export function organizerOf(cal: CalendarEntry, ev: CalendarEvent): JsonObj {
  const { email, displayName } = asObj(ev.details.organizer)
  const named = asStr(email) ?? cal.id
  if (!same(named, cal.id)) {
    return { email: named, ...(displayName === undefined ? {} : { displayName }) }
  }
  const name = displayName ?? nameOf(cal)
  return { email: named, ...(name === undefined ? {} : { displayName: name }), self: true }
}

/** Who made an event. A row need not say: then it is whose calendar it is on. */
export function creatorOf(cal: CalendarEntry, ev: CalendarEvent, holder: string): JsonObj {
  const email = asStr(asObj(ev.details.creator).email) ?? holder
  return { email, ...(same(email, cal.id) ? { self: true } : {}) }
}

function guestsOf(cal: CalendarEntry, ev: CalendarEvent, most?: number): JsonObj {
  if (asObjArr(ev.attendees).length === 0) return {}
  const organizer = asStr(organizerOf(cal, ev).email) ?? cal.id
  const is = (guest: JsonObj, address: string): boolean => same(asStr(guest.email) ?? '', address)
  const name = nameOf(cal)
  const guests = asObjArr(ev.attendees).map((guest): JsonObj => ({
    ...(name !== undefined && is(guest, cal.id) ? { displayName: name } : {}),
    ...guest,
    ...(is(guest, organizer) ? { organizer: true } : {}),
    ...(is(guest, cal.id) ? { self: true } : {}),
    responseStatus: guest.responseStatus ?? 'needsAction',
  }))
  return most === undefined || guests.length <= most
    ? { attendees: guests }
    : { attendees: guests.filter((guest) => guest.self === true), attendeesOmitted: true }
}

/** An event with the guests `address` may see: itself alone, where its organizer hides the rest. */
export function seenBy(address: string, cal: CalendarEntry, ev: CalendarEvent): CalendarEvent {
  const organizer = asStr(organizerOf(cal, ev).email) ?? cal.id
  if (ev.details.guestsCanSeeOtherGuests !== false || same(address, organizer)) return ev
  const own = asObjArr(ev.attendees).filter(({ email }) => same(asStr(email) ?? '', address))
  return { ...ev, attendees: own }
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
  cal: SeenCalendar,
  ev: CalendarEvent,
  { tz, maxAttendees }: View,
): JsonObj {
  const link = `${ev.id} ${cal.id.replace(GROUP, '@g')}`
  const { recurrence } = ev.details
  // One a guest was taken off, or that moved to another calendar, says only that it is gone.
  const gone =
    ev.status === 'cancelled' &&
    organizerOf(cal, ev).self !== true &&
    !asObjArr(guestsOf(cal, ev).attendees).some(({ self }) => self === true)
  const [start, end] = gone ? NO_TIME : [ev.start, ev.end]
  const out: JsonObj = {
    kind: 'calendar#event',
    etag: etagOf(ev),
    id: ev.id,
    status: ev.status,
    start: { ...formatEventTime(start, tz) },
    end: { ...formatEventTime(end, tz) },
    updated: ev.updated,
    iCalUID: uidOf(ev),
    htmlLink: `https://www.google.com/calendar/event?eid=${Buffer.from(link).toString('base64url')}`,
    ...(recurrence === undefined || gone || cal.accessRole === 'freeBusyReader'
      ? {}
      : { recurrence }),
    ...seriesFields(ev, tz),
  }
  if (gone) return { ...out, transparency: 'transparent' }
  // The rest never reaches a caller who may only see when the event is, which
  // is what makes a day directory on such a calendar render opaque busy blocks.
  if (!isVisible(cal, ev)) return { ...out, visibility: 'private' }
  const seen = seenBy(cal.id, cal, ev)
  const text: Record<string, JsonValue | undefined> = {
    summary: ev.summary,
    description: ev.description,
    location: ev.location,
  }
  for (const [name, value] of Object.entries(text)) if (value !== undefined) out[name] = value
  return {
    ...out,
    created: ev.created,
    eventType: 'default',
    sequence: 0,
    ...defaultsOf(ev),
    ...meetLinkOf(ev),
    ...ev.details,
    organizer: organizerOf(cal, ev),
    creator: creatorOf(cal, ev, cal.holder),
    ...guestsOf(cal, seen, maxAttendees),
    ...seriesFields(ev, tz),
  }
}
