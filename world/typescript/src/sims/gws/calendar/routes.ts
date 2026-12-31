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
import { selectionOf } from '../drive/resource.ts'
import { addressKey } from '../store/mailbox.ts'
import type { GwsState } from '../store/state.ts'
import type { CalendarEntry, CalendarEvent } from '../store/types.ts'
import { selectFields } from '../wire/fields.ts'
import type { Schema } from '../wire/fields.ts'
import { asObj, asObjArr, asStr, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { isReply, noContent, ok } from '../wire/reply.ts'
import { ROLES, calendarIn, calendarOr404, isPersonal, needsRole } from './access.ts'
import type { SeenCalendar } from './access.ts'
import { changeRule, deleteRule, getRule, insertRule, listRules } from './acl.ts'
import {
  clearCalendar,
  deleteCalendar,
  deleteEntry,
  getCalendar,
  getEntry,
  insertCalendar,
  insertEntry,
  listCalendars,
  listColors,
  writeCalendar,
  writeEntry,
} from './calendars.ts'
import { asSent, patched, writtenDetails } from './details.ts'
import {
  answeredBy,
  familyOf,
  guestNamed,
  idOn,
  isCopy,
  isInvited,
  sharing,
  tellOrganizer,
} from './guests.ts'
import { notify } from './invite.ts'
import { heldRecurrence, instanceOf, instancesOf, isSeries } from './recurrence.ts'
import {
  eventNamed,
  eventsOf,
  freeEventId,
  isEventId,
  keep,
  noteEventChange,
  listCalendarEvents,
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
  tagged,
  taken,
  zoneIn,
} from './request.ts'
import {
  creatorOf,
  fmtEvent,
  isVisible,
  organizerOf,
  strictness,
  uidOf,
  withVisibility,
} from './resource.ts'
import {
  ACL,
  ACL_RULE,
  CALENDAR,
  CALENDAR_LIST,
  CALENDAR_LIST_ENTRY,
  COLORS,
  EVENT,
  EVENTS,
  FREE_BUSY_RESPONSE,
  SETTING,
  SETTINGS,
} from './schema.ts'
import { eventEndMs, eventStartMs, formatEventTime, isDated, renderIn, slotMs } from './zone.ts'
import type { GwsCtx } from '../wire/route.ts'

const SEND_UPDATES = ['all', 'externalOnly', 'none']
const MOST_BUSY_MS = 92 * 86_400_000

// Refuses a write the account's role on the calendar does not allow: `ev` is
// the event it is to, undefined for a new one.
function checkWriter(cal: SeenCalendar, ev?: CalendarEvent): void {
  if (
    ROLES.indexOf(cal.accessRole) < ROLES.indexOf('writerWithoutPrivateAccess') ||
    (ev !== undefined && !isVisible(cal, ev))
  ) {
    throw needsRole('writer')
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

// Guests as Calendar keeps them: each once, and none marked as whose event it is.
function eachOnce(guests: JsonObj[]): JsonObj[] {
  const kept = guests.map(({ organizer: _, self: __, ...guest }) => guest)
  return [...new Map(kept.map((guest) => [addressKey(asStr(guest.email) ?? ''), guest])).values()]
}

type Written = Omit<CalendarEvent, 'id' | 'created' | 'updated'>

// The zones a write leaves its times in. A series has the one its start names.
// Live, a time that names none is in the other end's, or in the writer's own
// calendar's (2026-12-28).
function zoned(st: GwsState, cal: SeenCalendar, times: EventTimes, repeats: boolean): EventTimes {
  const { start, end } = times
  if (start.dateTime === undefined) return { start, end }
  const other = cal.primary === true ? undefined : calendarOr404(st, 'primary')?.timeZone
  const zone = start.timeZone ?? end.timeZone ?? other
  if (zone === undefined) return { start, end }
  const started = { ...start, timeZone: zone }
  if (!repeats) return { start: started, end: { ...end, timeZone: end.timeZone ?? zone } }
  const dateTime = renderIn(slotMs({ timeZone: zone, ...end }, zone) ?? 0, zone)
  return { start: started, end: { dateTime, timeZone: zone } }
}

// Live, `sequence` rises with a new start, a new status, and a recurrence that
// begins, ends or gives an instance it did not, as the same one in another zone may.
function moves(cal: CalendarEntry, was: CalendarEvent, is: CalendarEvent): boolean {
  if (was.status !== is.status || isSeries(was) !== isSeries(is)) return true
  if (eventStartMs(was, cal.timeZone) !== eventStartMs(is, cal.timeZone)) return true
  const rule = (ev: CalendarEvent): unknown[] => [ev.details.recurrence, ev.start.timeZone]
  if (!isSeries(is) || isDeepStrictEqual(rule(was), rule(is))) return false
  const had = new Set(instancesOf(was, cal.timeZone, null).map(({ id }) => id))
  return instancesOf(is, cal.timeZone, null).some(({ id }) => !had.has(id))
}

// The event with its `sequence`, which `rises` says a write that `moves` it raises: a guest's to
// their copy does not.
function withSequence(
  cal: CalendarEntry,
  was: CalendarEvent,
  is: CalendarEvent,
  rises: boolean,
): CalendarEvent {
  const [held, sent] = [sequenceOf(was), sequenceOf(is)]
  // The wording is from public error reports.
  if (is.details.sequence !== undefined && sent < held) {
    throw invalid(
      'Invalid sequence value. The specified sequence number is below the current sequence number of the resource. Re-fetch the resource and use its sequence number on the following request.',
    )
  }
  const sequence = Math.max(held, sent) + (rises && moves(cal, was, is) ? 1 : 0)
  const { sequence: _, ...details } = is.details
  return { ...is, details: sequence === 0 ? details : { ...details, sequence } }
}

// What a write leaves of an event's fields: a patch keeps what it does not name
// and deletes what it sets to null, a replacement starts from nothing.
function written(ctx: GwsCtx, cal: SeenCalendar, held?: CalendarEvent, replace = false): Written {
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
  const where = { primary: isPersonal(cal), allDay: times.start.date !== undefined }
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
  const { start, end } = names ? zoned(ctx.db, cal, times, Array.isArray(recurrence)) : times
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
    // Live, an event with a blank title has none.
    if (text !== undefined && (text !== '' || name !== 'summary')) next[name] = text
  }
  const guests = guestsLeft(body, held)
  const attendees = guests === undefined ? was?.attendees : guests
  // Whose entry is whose is worked out for each reader.
  if (attendees !== undefined && attendees !== null) next.attendees = eachOnce(asObjArr(attendees))
  return next
}

function createEvent(ctx: GwsCtx): Reply {
  const cal = calendarIn(ctx)
  checkWriter(cal)
  const view = viewOf(ctx.query, cal.timeZone)
  // A caller may name the event: base32hex (0-9 and a-v), 5 to 1024
  // characters, as Calendar takes one, and unique in the calendar.
  const { iCalUID, ...body } = asSent(asObj(ctx.json()))
  const pinned = asStr(body.id) || undefined
  const uid = asStr(iCalUID)
  if (pinned !== undefined && (uid !== undefined || !isEventId(pinned)))
    throw invalid('Invalid resource id value.')
  const held = [...eventsOf(ctx.db, cal.id).values()]
  if (
    held.some((ev) => ev.id === pinned) ||
    (uid !== undefined && held.some((ev) => uidOf(ev) === uid))
  ) {
    throw taken()
  }
  const next = written(ctx, cal)
  next.details.creator = { email: ctx.db.account().emailAddress }
  const now = ctx.db.now()
  const ev = { ...next, id: pinned ?? freeEventId(ctx.db), created: now, updated: now }
  if (isSeries(ev) && instancesOf(ev, cal.timeZone, null).length === 0) ev.status = 'cancelled'
  else if (ev.status === 'cancelled') ev.details.sequence = sequenceOf(ev) + 1
  sharing(ctx.db, cal, ev, () => {
    keep(ctx.db, cal, undefined, ev)
  })
  notify(ctx.db, cal, undefined, ev, ctx.query)
  return ok(fmtEvent(cal, ev, view))
}

function eventIn(ctx: GwsCtx): { cal: SeenCalendar; ev: CalendarEvent } {
  const cal = calendarIn(ctx)
  const ev = eventNamed(ctx.db, cal, ctx.params.eventId ?? '')
  if (ev === undefined) throw notFound()
  return { cal, ev }
}

// Whether a write changes an event's own data, which its reminders are not:
// Calendar's `updated` is the time of the last such write.
function isUpdate(cal: SeenCalendar, was: CalendarEvent, is: CalendarEvent): boolean {
  const view = { tz: cal.timeZone, maxAttendees: undefined }
  const [before, after] = [was, is].map((ev) => ({
    ...fmtEvent(cal, ev, view),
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
  const sent = { ...written(ctx, cal, ev, replace), id, created, updated: ev.updated }
  const copied = isInvited(cal, ev)
  // What is left of an event that is on this calendar no more takes no write (live).
  if (!copied && isCopy(cal, ev) && ev.status === 'cancelled') {
    throw new Refused(403, 'forbidden', 'Forbidden')
  }
  const next = withSequence(cal, ev, sent, !copied)
  if (copied) {
    // To cancel one's copy is to decline, as to delete it is.
    const left = next.status === 'cancelled' && ev.status !== 'cancelled'
    const said = left ? { responseStatus: 'declined' } : guestNamed(sent, cal.id)
    next.attendees = answeredBy(cal, ev, said)
    // Live, a guest cannot take back a copy they cancelled but by an answer, which the organizer's
    // event brings back to it.
    if (ev.status === 'cancelled') next.status = ev.status
    // What guests may do is the organizer's to say.
    const body = asObj(ctx.json())
    for (const name of ['guestsCanInviteOthers', 'guestsCanModify', 'guestsCanSeeOtherGuests']) {
      const right = ev.details[name]
      if (body[name] !== undefined && next.details[name] !== right) {
        throw new Refused(
          403,
          'forbiddenForNonOrganizer',
          'Shared properties can only be changed by the organizer of the event.',
          { domain: 'calendar' },
        )
      }
      if (right === undefined) Reflect.deleteProperty(next.details, name)
      else next.details[name] = right
    }
  } else if (sequenceOf(next) > sequenceOf(sent) && next.status === ev.status) {
    // Live, a new time is asked again.
    const own = guestNamed(next, cal.id)
    const guests = asObjArr(next.attendees)
    if (guests.length > 0) {
      next.attendees = guests.map((one) => {
        const { comment: _, ...asked } = one
        return one === own ? one : { ...asked, responseStatus: 'needsAction' }
      })
    }
  }
  const series = eventsOf(ctx.db, cal.id).get(instanceOf(ev) ?? '')
  const stricter = strictness(next) - strictness(ev)
  if (series !== undefined && stricter < 0) next.details = withVisibility(next, ev)
  // Live, a whole event sent back as it was is an update all the same.
  const updates = isUpdate(cal, ev, next)
  if (replace || updates) next.updated = ctx.db.now()
  sharing(ctx.db, cal, ev, () => {
    keep(ctx.db, cal, ev, next)
    if (series !== undefined && stricter > 0 && strictness(next) > strictness(series)) {
      const { updated } = next
      keep(ctx.db, cal, series, { ...series, details: withVisibility(series, next), updated })
    }
  })
  if (copied) tellOrganizer(ctx.db, cal, next)
  // As it is now: an answer may have brought the copy back.
  const is = eventNamed(ctx.db, cal, id) ?? next
  if (updates) notify(ctx.db, cal, ev, is, ctx.query)
  return ok(fmtEvent(cal, is, view))
}

function deleteEvent(ctx: GwsCtx): Reply {
  const { cal, ev } = eventIn(ctx)
  checkWriter(cal, ev)
  choicesIn(ctx.query, 'sendUpdates', SEND_UPDATES)
  if (ev.status === 'cancelled') throw new Refused(410, 'deleted', 'Resource has been deleted')
  flagIn(ctx.query, 'sendNotifications')
  const next = { ...ev, status: 'cancelled', updated: ctx.db.now() }
  const copied = isInvited(cal, ev)
  if (copied) next.attendees = answeredBy(cal, ev, { responseStatus: 'declined' })
  else next.details = { ...ev.details, sequence: sequenceOf(ev) + 1 }
  sharing(ctx.db, cal, ev, () => {
    keep(ctx.db, cal, ev, next)
  })
  if (copied) tellOrganizer(ctx.db, cal, next)
  notify(ctx.db, cal, ev, next, ctx.query)
  return noContent()
}

/** Puts an event on another calendar, whose it is from then on. */
function moveEvent(ctx: GwsCtx): Reply {
  const { cal, ev } = eventIn(ctx)
  const destination = ctx.query.get('destination')
  if (!destination) {
    const where = { locationType: 'parameter', location: 'destination' }
    throw new Refused(400, 'required', 'Required parameter: destination', where)
  }
  const to = calendarOr404(ctx.db, destination)
  if (to === null) throw notFound()
  choicesIn(ctx.query, 'sendUpdates', SEND_UPDATES)
  flagIn(ctx.query, 'sendNotifications')
  checkWriter(cal, ev)
  checkWriter(to)
  const view = viewOf(ctx.query, cal.timeZone)
  if (to.id === cal.id) return ok(fmtEvent(cal, ev, view))
  const kind = instanceOf(ev) !== undefined ? 'an instance' : 'attendees copy of the event'
  if (isCopy(cal, ev) || instanceOf(ev) !== undefined) {
    const reason = instanceOf(ev) === undefined ? '' : 'OfInstance'
    throw new Refused(
      400,
      `cannotChangeOrganizer${reason}`,
      `Cannot change the organizer of ${kind}.`,
      { domain: 'calendar' },
    )
  }
  const st = ctx.db
  const creator = creatorOf(cal, ev, cal.holder)
  const { self: _, ...organizer } = organizerOf(to, { ...ev, details: {} })
  const family = [...familyOf(st, cal, ev).values()]
  // What is there gives way: a copy of it, or an event with its id (live), and so one with a day's.
  const there = eventsOf(st, to.id)
  const left = new Map([
    ...familyOf(st, to, { ...ev, id: idOn(st, cal, to, ev) ?? ev.id }),
    ...familyOf(st, to, ev),
    ...[...there].filter(([id]) => family.some((one) => one.id === id)),
  ])
  for (const one of family) checkWriter(cal, one)
  for (const one of left.values()) checkWriter(to, one)
  const moved = (one: CalendarEvent): CalendarEvent => ({
    ...one,
    details: { ...one.details, creator, organizer },
  })
  const move = (): void => {
    // The series last: `syncedEvents` reads that order.
    for (const one of [...left.values()].reverse()) noteEventChange(st, to, undefined, one)
    for (const id of left.keys()) there.delete(id)
    for (const one of family) keep(st, to, undefined, moved(one))
  }
  sharing(st, to, ev, move, cal)
  // The old organizer keeps a guest copy on each day it still attends.
  for (const one of family) {
    const copy = moved(one)
    keep(st, cal, one, isInvited(cal, copy) ? copy : { ...copy, status: 'cancelled' })
  }
  const copy = moved(ev)
  if (isInvited(cal, copy)) return ok(fmtEvent(cal, copy, view))
  return ok({ ...fmtEvent(cal, ev, view), status: 'cancelled', organizer })
}

/** Takes in an event of another calendar program, which its iCalUID names. */
function importEvent(ctx: GwsCtx): Reply {
  const cal = calendarIn(ctx)
  checkWriter(cal)
  const view = viewOf(ctx.query, cal.timeZone)
  const body = asObj(ctx.json())
  const uid = asStr(body.iCalUID) || undefined
  if (uid === undefined) throw required('Missing iCalUID.')
  const { email, displayName } = asObj(body.organizer)
  const address = asStr(email)
  const events = eventsOf(ctx.db, cal.id)
  const held = [...events.values()].find((ev) => uidOf(ev) === uid && instanceOf(ev) === undefined)
  checkWriter(cal, held)
  const id = held?.id ?? `_${base32hex(uid)}`
  if (held === undefined && events.has(id)) throw taken()
  const next = written(ctx, cal, held, true)
  const now = ctx.db.now()
  const ev: CalendarEvent = {
    ...next,
    id,
    created: held?.created ?? now,
    updated: now,
  }
  ev.details.iCalUID = uid
  ev.details.creator = { email: ctx.db.account().emailAddress }
  if (address !== undefined) {
    ev.details.organizer = { email: address, ...(displayName ? { displayName } : {}) }
  }
  if (isCopy(cal, ev) && guestNamed(ev, cal.id) === undefined) {
    throw new Refused(
      400,
      'participantIsNeitherOrganizerNorAttendee',
      'The owner of the calendar must either be the organizer or an attendee of an event that is imported.',
      { domain: 'calendar' },
    )
  }
  keep(ctx.db, cal, held, ev)
  return ok(fmtEvent(cal, ev, view))
}

function base32hex(text: string): string {
  const bits = [...Buffer.from(text)].map((byte) => byte.toString(2).padStart(8, '0')).join('')
  const fives = bits.match(/.{1,5}/g) ?? []
  return fives.map((five) => parseInt(five.padEnd(5, '0'), 2).toString(32)).join('')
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
  if (!isDated(lo) || !isDated(hi)) throw badRequest()
  if (hi <= lo) throw emptyRange()
  if (hi - lo > MOST_BUSY_MS) {
    throw new Refused(400, 'timeRangeTooLong', 'The requested time range is too long.', {
      domain: 'calendar',
      locationType: 'parameter',
      location: 'timeMax',
    })
  }
  const zone = zoneIn(asStr(body.timeZone) ?? null, 'UTC')
  const at = (instant: number): string => renderIn(instant, zone)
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
      .filter((ev) => guestNamed(ev, cal.id)?.responseStatus !== 'declined')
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

// `schema` is what the answer's `fields` may name, checked before the handler
// writes; null for an answer with no body.
function served(
  method: string,
  path: string,
  schema: Schema | null,
  handler: (ctx: GwsCtx) => Reply,
  write = false,
): Route {
  const answer = (ctx: GwsCtx): Reply => {
    try {
      if (schema === null || !ctx.query.get('fields')) return handler(ctx)
      const picked = selectionOf(ctx.query, schema, null)
      if (isReply(picked)) return picked
      const reply = handler(ctx)
      return { ...reply, body: selectFields(reply.body as JsonObj, picked) }
    } catch (err) {
      if (err instanceof Refused) return err.reply()
      throw err
    }
  }
  return route(method, `/calendar/v3${path}`, answer, { write })
}

export function calendarRoutes(): Route[] {
  const calendar = '/calendars/:calendarId'
  const events = `${calendar}/events`
  const rules = `${calendar}/acl`
  const entry = '/users/me/calendarList/:calendarId'
  return [
    served('GET', '/users/me/settings', SETTINGS, (ctx) => {
      const held = settingsOf(ctx.db)
      return ok(pageOf('calendar#settings', ctx.query, held, held))
    }),
    served('GET', '/users/me/settings/:setting', SETTING, (ctx) => {
      const held = settingsOf(ctx.db).find((setting) => setting.id === ctx.params.setting)
      if (held === undefined) throw notFound()
      return ok(held)
    }),
    served('GET', '/colors', COLORS, listColors),
    served('GET', '/users/me/calendarList', CALENDAR_LIST, listCalendars),
    served('POST', '/users/me/calendarList', CALENDAR_LIST_ENTRY, insertEntry, true),
    served('GET', entry, CALENDAR_LIST_ENTRY, getEntry),
    served('PUT', entry, CALENDAR_LIST_ENTRY, (ctx) => writeEntry(ctx, true), true),
    served('PATCH', entry, CALENDAR_LIST_ENTRY, (ctx) => writeEntry(ctx, false), true),
    served('DELETE', entry, null, deleteEntry, true),
    served('POST', '/freeBusy', FREE_BUSY_RESPONSE, freeBusy),
    served('GET', events, EVENTS, (ctx) => listCalendarEvents(ctx.db, calendarIn(ctx), ctx.query)),
    served('POST', events, EVENT, createEvent, true),
    served('GET', `${events}/:eventId`, EVENT, (ctx) => {
      const { cal, ev } = eventIn(ctx)
      const view = viewOf(ctx.query, zoneIn(ctx.query.get('timeZone'), cal.timeZone))
      return ok(fmtEvent(cal, ev, view))
    }),
    served('GET', `${events}/:eventId/instances`, EVENTS, (ctx) =>
      listCalendarEvents(ctx.db, calendarIn(ctx), ctx.query, ctx.params.eventId),
    ),
    served('POST', `${events}/import`, EVENT, importEvent, true),
    served('POST', `${events}/:eventId/move`, EVENT, moveEvent, true),
    served('PUT', `${events}/:eventId`, EVENT, (ctx) => patchEvent(ctx, true), true),
    served('PATCH', `${events}/:eventId`, EVENT, patchEvent, true),
    served('DELETE', `${events}/:eventId`, null, deleteEvent, true),
    served('POST', '/calendars', CALENDAR, insertCalendar, true),
    served('GET', calendar, CALENDAR, getCalendar),
    served('PUT', calendar, CALENDAR, (ctx) => writeCalendar(ctx, true), true),
    served('PATCH', calendar, CALENDAR, (ctx) => writeCalendar(ctx, false), true),
    served('DELETE', calendar, null, deleteCalendar, true),
    served('POST', `${calendar}/clear`, null, clearCalendar, true),
    served('GET', rules, ACL, listRules),
    served('POST', rules, ACL_RULE, insertRule, true),
    served('GET', `${rules}/:ruleId`, ACL_RULE, getRule),
    served('PUT', `${rules}/:ruleId`, ACL_RULE, changeRule, true),
    served('PATCH', `${rules}/:ruleId`, ACL_RULE, changeRule, true),
    served('DELETE', `${rules}/:ruleId`, null, deleteRule, true),
  ]
}
