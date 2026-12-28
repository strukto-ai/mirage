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

import { isDeepStrictEqual } from 'node:util'

import type { JsonValue, Route, Reply } from '../../../engine/index.ts'
import { route } from '../wire/route.ts'
import type { GwsState } from '../store/state.ts'
import type { CalendarEntry, CalendarEvent } from '../store/types.ts'
import { asObj, asObjArr, asStr, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { noContent, ok } from '../wire/reply.ts'
import { asSent, patched, writtenDetails } from './details.ts'
import { heldRecurrence, instanceOf, instancesOf, isSeries } from './recurrence.ts'
import {
  calendarOr404,
  eventIdTaken,
  eventNamed,
  eventsOf,
  followSeries,
  freeEventId,
  isEventId,
  listCalendarEvents,
  noteEventChange,
  readEventTimes,
  sequenceOf,
  singleEventsOf,
  statusOf,
  viewOf,
} from './event.ts'
import type { EventTimes } from './event.ts'
import {
  Refused,
  badRequest,
  choicesIn,
  emptyRange,
  flagIn,
  instantIn,
  invalid,
  notFound,
  pageOf,
  required,
  syncAlone,
  tagged,
  zoneIn,
} from './request.ts'
import { ROLES, fmtEvent, isVisible, uidOf } from './resource.ts'
import { eventEndMs, eventStartMs, formatEventTime, isIanaZone, renderIn, slotMs } from './zone.ts'
import type { GwsCtx } from '../wire/route.ts'

const SEND_UPDATES = ['all', 'externalOnly', 'none']
const MOST_BUSY_MS = 92 * 86_400_000
const MEET = { allowedConferenceSolutionTypes: ['hangoutsMeet'] }

function calendarIn(ctx: GwsCtx): CalendarEntry {
  const cal = calendarOr404(ctx.db, ctx.params.calendarId ?? '')
  if (cal === null) throw notFound()
  return cal
}

// Refuses a write the account's role on the calendar does not allow: `ev` is
// the event it is to, undefined for a new one.
function checkWriter(cal: CalendarEntry, ev?: CalendarEvent): void {
  if (
    ROLES.indexOf(cal.accessRole) < ROLES.indexOf('writerWithoutPrivateAccess') ||
    (ev !== undefined && !isVisible(cal, ev))
  ) {
    throw new Refused(
      403,
      'requiredAccessLevel',
      'You need to have writer access to this calendar.',
      { domain: 'calendar' },
    )
  }
}

// The guests a write leaves. A caller who says some may be missing changes only
// the ones it names.
function guestsLeft(body: JsonObj, held?: CalendarEvent): JsonValue | undefined {
  const { attendees } = body
  if (body.attendeesOmitted !== true || held?.attendees === undefined) return attendees
  const key = (guest: JsonObj): string => (asStr(guest.email) ?? '').toLowerCase()
  const named = new Map(asObjArr(attendees).map((guest) => [key(guest), guest]))
  const others = asObjArr(held.attendees).map((guest) => {
    const sent = named.get(key(guest)) ?? {}
    named.delete(key(guest))
    return { ...guest, ...sent, email: guest.email ?? null }
  })
  return [...others, ...named.values()]
}
type Written = Omit<CalendarEvent, 'id' | 'created' | 'updated'>

// The zones a write leaves its times in. A series has the one its start names.
// Live, a time that names none is in the other end's, or in UTC on a secondary
// calendar (2026-12-28); a primary one's was seen in the calendar's (2026-09-15).
function zoned(cal: CalendarEntry, { start, end }: EventTimes, repeats: boolean): EventTimes {
  if (start.dateTime === undefined) return { start, end }
  const other = cal.primary === true ? undefined : 'UTC'
  const zone = start.timeZone ?? end.timeZone ?? other
  if (zone === undefined) return { start, end }
  const started = { ...start, timeZone: zone }
  if (!repeats) return { start: started, end: { ...end, timeZone: end.timeZone ?? zone } }
  const dateTime = renderIn(slotMs({ timeZone: zone, ...end }, zone) ?? 0, zone)
  return { start: started, end: { dateTime, timeZone: zone } }
}

// Live, `sequence` rises with a new start, a new status, and a recurrence that
// begins, ends or gives an instance it did not.
function moves(cal: CalendarEntry, was: CalendarEvent, is: CalendarEvent): boolean {
  if (was.status !== is.status || isSeries(was) !== isSeries(is)) return true
  if (eventStartMs(was, cal.timeZone) !== eventStartMs(is, cal.timeZone)) return true
  if (!isSeries(is) || isDeepStrictEqual(was.details.recurrence, is.details.recurrence))
    return false
  const had = new Set(instancesOf(was, cal.timeZone, null).map(({ id }) => id))
  return instancesOf(is, cal.timeZone, null).some(({ id }) => !had.has(id))
}

function withSequence(cal: CalendarEntry, was: CalendarEvent, is: CalendarEvent): CalendarEvent {
  const [held, sent] = [sequenceOf(was), sequenceOf(is)]
  // The wording is from public error reports.
  if (is.details.sequence !== undefined && sent < held) {
    throw invalid(
      'Invalid sequence value. The specified sequence number is below the current sequence number of the resource. Re-fetch the resource and use its sequence number on the following request.',
    )
  }
  const sequence = Math.max(held, sent) + (moves(cal, was, is) ? 1 : 0)
  const { sequence: _, ...details } = is.details
  return { ...is, details: sequence === 0 ? details : { ...details, sequence } }
}

// What a write leaves of an event's fields: a patch keeps what it does not name
// and deletes what it sets to null, a replacement starts from nothing.
function written(ctx: GwsCtx, cal: CalendarEntry, held?: CalendarEvent, replace = false): Written {
  const body = asSent(asObj(ctx.json()))
  choicesIn(ctx.query, 'sendUpdates', SEND_UPDATES)
  flagIn(ctx.query, 'sendNotifications')
  const was = replace ? undefined : held
  const sent = { ...body }
  for (const name of ['start', 'end'] as const) {
    const shown = was === undefined ? {} : { ...formatEventTime(was[name], cal.timeZone) }
    if (isObj(body[name])) sent[name] = patched(shown, body[name])
  }
  const times = readEventTimes(sent, cal.timeZone, was)
  const where = { primary: cal.primary === true, allDay: times.start.date !== undefined }
  const details = writtenDetails(
    body,
    ctx.query,
    held,
    replace,
    where,
    String(ctx.db.calendarChanges.length),
  )
  const { recurrence } = details
  // A repeating event says which zone it repeats in; one it already had may say none.
  for (const name of ['start', 'end'] as const) {
    const { dateTime, timeZone } = times[name]
    if (Array.isArray(recurrence) && isObj(body[name]) && dateTime !== undefined && !timeZone) {
      throw required(`Missing time zone definition for ${name} time.`)
    }
  }
  const names = isObj(body.start) || isObj(body.end)
  const { start, end } = names ? zoned(cal, times, Array.isArray(recurrence)) : times
  if (Array.isArray(recurrence) && Array.isArray(body.recurrence)) {
    details.recurrence = heldRecurrence(recurrence, { timeZone: cal.timeZone, ...start })
  }
  const next: Written = {
    status: statusOf(body, was?.status ?? 'confirmed'),
    start,
    end,
    details,
  }
  for (const name of ['summary', 'description', 'location'] as const) {
    const text = body[name] === undefined ? was?.[name] : asStr(body[name])
    if (text !== undefined) next[name] = text
  }
  const guests = guestsLeft(body, held)
  const attendees = guests === undefined ? was?.attendees : guests
  if (attendees !== undefined && attendees !== null) next.attendees = attendees
  return next
}

function createEvent(ctx: GwsCtx): Reply {
  const cal = calendarIn(ctx)
  checkWriter(cal)
  const view = viewOf(ctx.query, cal.timeZone)
  // A caller may name the event: base32hex (0-9 and a-v), 5 to 1024
  // characters, as Calendar takes one. Calendar asks it to be unique in the
  // calendar; here every calendar's events share one table, so it is unique
  // in the account.
  const { iCalUID, ...body } = asSent(asObj(ctx.json()))
  const pinned = asStr(body.id) || undefined
  const uid = asStr(iCalUID)
  if (pinned !== undefined && (uid !== undefined || !isEventId(pinned)))
    throw invalid('Invalid resource id value.')
  const held = [...eventsOf(ctx.db, cal.id).values()]
  if (
    (pinned !== undefined && eventIdTaken(ctx.db, pinned)) ||
    (uid !== undefined && held.some((ev) => uidOf(ev) === uid))
  ) {
    throw new Refused(409, 'duplicate', 'The requested identifier already exists.')
  }
  const next = written(ctx, cal)
  next.details.creator = { email: ctx.db.account().emailAddress }
  const now = ctx.db.now()
  const ev = { ...next, id: pinned ?? freeEventId(ctx.db), created: now, updated: now }
  if (isSeries(ev) && instancesOf(ev, cal.timeZone, null).length === 0) ev.status = 'cancelled'
  else if (ev.status === 'cancelled') ev.details.sequence = sequenceOf(ev) + 1
  eventsOf(ctx.db, cal.id).set(ev.id, ev)
  noteEventChange(ctx.db, cal, undefined, ev)
  return ok(fmtEvent(ctx.db, cal, ev, view))
}

function eventIn(ctx: GwsCtx): { cal: CalendarEntry; ev: CalendarEvent } {
  const cal = calendarIn(ctx)
  const ev = eventNamed(ctx.db, cal, ctx.params.eventId ?? '')
  if (ev === undefined) throw notFound()
  return { cal, ev }
}

function keep(ctx: GwsCtx, cal: CalendarEntry, was: CalendarEvent, is: CalendarEvent): void {
  eventsOf(ctx.db, cal.id).set(is.id, is)
  followSeries(ctx.db, cal, was, is)
  noteEventChange(ctx.db, cal, was, is)
}

// How much an event's visibility hides. Calendar gives a series a stricter one
// set on an instance, and ignores a looser one.
function strictness({ details }: CalendarEvent): number {
  return ['public', 'default', 'private', 'confidential'].indexOf(
    asStr(details.visibility) ?? 'default',
  )
}

function withVisibility({ details }: CalendarEvent, from: CalendarEvent): JsonObj {
  const { visibility } = from.details
  const { visibility: _, ...rest } = details
  return visibility === undefined ? rest : { ...rest, visibility }
}

// Whether a write changes an event's own data, which its reminders are not:
// Calendar's `updated` is the time of the last such write.
function isUpdate(
  st: GwsState,
  cal: CalendarEntry,
  was: CalendarEvent,
  is: CalendarEvent,
): boolean {
  const view = { tz: cal.timeZone, maxAttendees: undefined }
  const [before, after] = [was, is].map((ev) => ({
    ...fmtEvent(st, cal, ev, view),
    etag: null,
    reminders: null,
  }))
  return !isDeepStrictEqual(before, after)
}

function patchEvent(ctx: GwsCtx, replace = false): Reply {
  const { cal, ev } = eventIn(ctx)
  checkWriter(cal, ev)
  const view = viewOf(ctx.query, cal.timeZone)
  const { id, created } = ev
  const next = withSequence(cal, ev, {
    ...written(ctx, cal, ev, replace),
    id,
    created,
    updated: ev.updated,
  })
  const series = eventsOf(ctx.db, cal.id).get(instanceOf(ev) ?? '')
  const stricter = strictness(next) - strictness(ev)
  if (series !== undefined && stricter < 0) next.details = withVisibility(next, ev)
  // Live, a whole event sent back as it was is an update all the same.
  if (replace || isUpdate(ctx.db, cal, ev, next)) next.updated = ctx.db.now()
  keep(ctx, cal, ev, next)
  if (series !== undefined && stricter > 0 && strictness(next) > strictness(series)) {
    const { updated } = next
    keep(ctx, cal, series, { ...series, details: withVisibility(series, next), updated })
  }
  return ok(fmtEvent(ctx.db, cal, next, view))
}

function deleteEvent(ctx: GwsCtx): Reply {
  const { cal, ev } = eventIn(ctx)
  checkWriter(cal, ev)
  choicesIn(ctx.query, 'sendUpdates', SEND_UPDATES)
  if (ev.status === 'cancelled') throw new Refused(410, 'deleted', 'Resource has been deleted')
  flagIn(ctx.query, 'sendNotifications')
  const details = { ...ev.details, sequence: sequenceOf(ev) + 1 }
  keep(ctx, cal, ev, { ...ev, status: 'cancelled', details, updated: ctx.db.now() })
  return noContent()
}

// calendars.patch: the owner changes a calendar's title or zone. The zone is
// what each of its events renders in, and so the day an event falls on. A
// calendar shared with the account is not its to change; the refusal is the
// generic one, not a probed wording, as is the one for a zone Intl cannot
// resolve.
function patchCalendar(ctx: GwsCtx): Reply {
  const cal = calendarIn(ctx)
  if (cal.accessRole !== 'owner') throw new Refused(403, 'forbidden', 'Forbidden')
  const body = asObj(ctx.json())
  const summary = asStr(body.summary)
  const timeZone = asStr(body.timeZone) ?? cal.timeZone
  if (!isIanaZone(timeZone)) throw badRequest()
  if (summary !== undefined) cal.summary = summary
  cal.timeZone = timeZone
  return ok(calendarResource(cal))
}

function calendarResource(cal: CalendarEntry): JsonValue {
  const { id, summary, timeZone } = cal
  return tagged({ kind: 'calendar#calendar', id, summary, timeZone, conferenceProperties: MEET })
}

function freeBusy(ctx: GwsCtx): Reply {
  const body = asObj(ctx.json())
  const { timeMin = null, timeMax = null } = body
  const items = asObjArr(body.items)
  const lo = instantIn(asStr(timeMin) ?? null)
  const hi = instantIn(asStr(timeMax) ?? null)
  if (lo === null || hi === null) {
    throw required(`Missing ${lo === null ? 'timeMin' : 'timeMax'} parameter.`)
  }
  if (hi <= lo) throw emptyRange()
  if (hi - lo > MOST_BUSY_MS) {
    throw new Refused(400, 'timeRangeTooLong', 'The requested time range is too long.', {
      domain: 'calendar',
      locationType: 'parameter',
      location: 'timeMax',
    })
  }
  const zone = zoneIn(asStr(body.timeZone) ?? null, 'UTC')
  const at = (instant: number): string => renderIn(instant, zone).replace('+00:00', 'Z')
  const calendars: Record<string, JsonValue> = {}
  for (const item of items) {
    const wanted = String(item.id ?? '')
    const cal = calendarOr404(ctx.db, wanted)
    if (cal === null) {
      calendars[wanted] = { errors: [{ domain: 'global', reason: 'notFound' }], busy: [] }
      continue
    }
    const busy = singleEventsOf(ctx.db, cal, hi)
      .filter((ev) => ev.status !== 'cancelled' && ev.details.transparency !== 'transparent')
      .filter((ev) => eventEndMs(ev, cal.timeZone) > lo && eventStartMs(ev, cal.timeZone) < hi)
      .map((ev) => [
        Math.max(eventStartMs(ev, cal.timeZone), lo),
        Math.min(eventEndMs(ev, cal.timeZone), hi),
      ])
      .sort(([a = 0], [b = 0]) => a - b)
    // Times that touch are one.
    const joined: { start: number; end: number }[] = []
    for (const [start = 0, end = 0] of busy) {
      const last = joined.at(-1)
      if (last !== undefined && start <= last.end) last.end = Math.max(last.end, end)
      else joined.push({ start, end })
    }
    calendars[wanted] = {
      busy: joined.map(({ start, end }) => ({ start: at(start), end: at(end) })),
    }
  }
  return ok({
    kind: 'calendar#freeBusy',
    timeMin: new Date(lo).toISOString(),
    timeMax: new Date(hi).toISOString(),
    ...(items.length > 0 ? { calendars } : {}),
  })
}

// What the account's calendar settings page holds; the time zone is its own
// calendar's.
function settingsOf(st: GwsState): JsonObj[] {
  const values = {
    autoAddHangouts: 'false',
    dateFieldOrder: 'MDY',
    defaultEventLength: '60',
    format24HourTime: 'false',
    hideInvitations: 'false',
    hideWeekends: 'false',
    locale: 'en',
    remindOnRespondedEventsOnly: 'false',
    showDeclinedEvents: 'true',
    timezone: calendarOr404(st, 'primary')?.timeZone ?? 'UTC',
    useKeyboardShortcuts: 'true',
    weekStart: '0',
  }
  return Object.entries(values).map(([id, value]) =>
    tagged({ kind: 'calendar#setting', id, value }),
  )
}

function listCalendars(ctx: GwsCtx): Reply {
  const { query } = ctx
  const [least = 'freeBusyReader'] = choicesIn(query, 'minAccessRole', ROLES)
  const hidden = flagIn(query, 'showHidden')
  flagIn(query, 'showDeleted')
  if (query.get('syncToken')) {
    const other = ['minAccessRole', 'showDeleted', 'showHidden'].find((name) =>
      name === 'minAccessRole' ? query.has(name) : query.get(name)?.toLowerCase() === 'false',
    )
    if (other !== undefined) throw syncAlone(other)
  }
  const held = [...ctx.db.calendars.values()]
  const asked = held
    .filter((cal) => hidden || cal.hidden !== true)
    .filter((cal) => ROLES.indexOf(cal.accessRole) >= ROLES.indexOf(least))
  return ok(pageOf('calendar#calendarList', query, held.map(entryOf), asked.map(entryOf)))
}

function entryOf({ id, summary, timeZone, accessRole, primary, hidden }: CalendarEntry): JsonObj {
  return tagged({
    kind: 'calendar#calendarListEntry',
    id,
    summary,
    timeZone,
    accessRole,
    ...(primary === true ? { primary } : {}),
    ...(hidden === true ? { hidden } : {}),
    defaultReminders: [],
    conferenceProperties: MEET,
  })
}

function served(
  method: string,
  path: string,
  handler: (ctx: GwsCtx) => Reply,
  write = false,
): Route {
  const answer = (ctx: GwsCtx): Reply => {
    try {
      return handler(ctx)
    } catch (err) {
      if (err instanceof Refused) return err.reply()
      throw err
    }
  }
  return route(method, `/calendar/v3${path}`, answer, { write })
}

export function calendarRoutes(): Route[] {
  const events = '/calendars/:calendarId/events'
  return [
    served('GET', '/users/me/settings', (ctx) => {
      const held = settingsOf(ctx.db)
      return ok(pageOf('calendar#settings', ctx.query, held, held))
    }),
    served('GET', '/users/me/settings/:setting', (ctx) => {
      const held = settingsOf(ctx.db).find((setting) => setting.id === ctx.params.setting)
      if (held === undefined) throw notFound()
      return ok(held)
    }),
    served('GET', '/users/me/calendarList', listCalendars),
    served('POST', '/freeBusy', freeBusy),
    served('GET', events, (ctx) => listCalendarEvents(ctx.db, calendarIn(ctx), ctx.query)),
    served('POST', events, createEvent, true),
    served('GET', `${events}/:eventId`, (ctx) => {
      const { cal, ev } = eventIn(ctx)
      const view = viewOf(ctx.query, zoneIn(ctx.query.get('timeZone'), cal.timeZone))
      return ok(fmtEvent(ctx.db, cal, ev, view))
    }),
    served('PUT', `${events}/:eventId`, (ctx) => patchEvent(ctx, true), true),
    served('PATCH', `${events}/:eventId`, patchEvent, true),
    served('DELETE', `${events}/:eventId`, deleteEvent, true),
    served('GET', '/calendars/:calendarId', (ctx) => ok(calendarResource(calendarIn(ctx)))),
    served('PATCH', '/calendars/:calendarId', patchCalendar, true),
  ]
}
