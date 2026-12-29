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

import type { JsonValue } from '../../../engine/index.ts'
import { addressKey } from '../store/mailbox.ts'
import type { GwsState } from '../store/state.ts'
import type { CalendarEntry, CalendarEvent, EventTime } from '../store/types.ts'
import { asObj, asObjArr, asStr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { calendarRow, holderOf } from './access.ts'
import { eventNamed, eventsOf, keep, withChanges } from './event.ts'
import { instanceNamed, instanceOf, isSeries, seriesIdIn, slotIdOf } from './recurrence.ts'
import { creatorOf, organizerOf, uidOf } from './resource.ts'
import { eventEndMs, eventStartMs } from './zone.ts'

// What each guest has for themselves, and where the event came from, which is its creator's to see.
const THEIR_OWN = ['colorId', 'reminders', 'source']
const TEXTS = ['description', 'location', 'summary'] as const
const ANSWER = ['additionalGuests', 'comment', 'responseStatus']

/** The entry an address has among an event's guests. */
export function guestNamed(ev: CalendarEvent | undefined, address: string): JsonObj | undefined {
  const key = addressKey(address)
  return asObjArr(ev?.attendees).find(({ email }) => addressKey(asStr(email) ?? '') === key)
}

// Whose event a calendar's row is, as `addressKey` gives it.
function whoseIs(cal: CalendarEntry, ev: CalendarEvent): string {
  return addressKey(asStr(organizerOf(cal, ev).email) ?? '')
}

/** Whether an event is somebody else's, which this calendar has a copy of. */
export function isCopy(cal: CalendarEntry, ev: CalendarEvent): boolean {
  return organizerOf(cal, ev).self !== true
}

// The id of an event, or of the series it is or was an instance of.
function baseOf(ev: CalendarEvent): string {
  return instanceOf(ev) ?? seriesIdIn(ev.id) ?? ev.id
}

/** An event and, for a series, its instances that are rows, the series first. */
export function familyOf(
  st: GwsState,
  cal: CalendarEntry,
  ev: CalendarEvent,
): Map<string, CalendarEvent> {
  const base = baseOf(ev)
  const rows = [...eventsOf(st, cal.id).values()].filter((one) => baseOf(one) === base)
  const [first, rest] = [rows.filter(({ id }) => id === base), rows.filter(({ id }) => id !== base)]
  return new Map([...first, ...rest].map((one) => [one.id, one]))
}

/**
 * The id an event of one calendar has on another: the same, or that of the row with its iCalUID.
 * Undefined where another event there has its own: live, that calendar gets no copy.
 *
 * @param whose whose event it is: another's may have its id and iCalUID.
 */
export function idOn(
  st: GwsState,
  from: CalendarEntry,
  to: CalendarEntry,
  ev: CalendarEvent,
  whose = whoseIs(from, ev),
): string | undefined {
  const [base, id] = [baseOf(ev), slotIdOf(ev, from.timeZone) ?? ev.id]
  const bucket = eventsOf(st, to.id)
  const is = (one?: CalendarEvent): boolean => one !== undefined && whoseIs(to, one) === whose
  if (is(bucket.get(ev.id))) return ev.id
  const uid = uidOf(ev)
  // One taken off before the event moved has their copy still, made when it was.
  const wasTheirs = (one: CalendarEvent): boolean =>
    one.status === 'cancelled' &&
    one.created === ev.created &&
    uidOf(one) === uid &&
    isCopy(to, one)
  // A loaded instance need not say which one it is. Where others share its iCalUID, its time does.
  if (instanceOf(ev) !== undefined && seriesIdIn(id) === undefined) {
    const named = (cal: CalendarEntry): CalendarEvent[] =>
      [...eventsOf(st, cal.id).values()].filter(
        (one) => uidOf(one) === uid && instanceOf(one) !== undefined,
      )
    const theirs = named(to).filter(is)
    const alone = theirs.length === 1 && named(from).length === 1
    const start = eventStartMs(ev, from.timeZone)
    const held = theirs.find((one) => alone || eventStartMs(one, to.timeZone) === start)
    if (held !== undefined) return held.id
    const there = bucket.get(ev.id)
    return there === undefined || wasTheirs(there) ? ev.id : undefined
  }
  if (is(bucket.get(base))) return id
  const rows = [...bucket.values()].filter((one) => uidOf(one) === uid)
  const held = rows.find(is) ?? rows.find(wasTheirs)
  if (held !== undefined) return baseOf(held) + id.slice(base.length)
  return familyOf(st, to, ev).size === 0 ? id : undefined
}

// The part of an event's details that a change to it carries to the copies.
function carried(ev: CalendarEvent): JsonObj {
  const { extendedProperties, ...rest } = ev.details
  const { shared } = asObj(extendedProperties)
  const kept = Object.entries(rest).filter(([name]) => !THEIR_OWN.includes(name))
  return { ...Object.fromEntries(kept), ...(shared === undefined ? {} : { shared }) }
}

// Details with `shared` as what it is short for.
function detailed(
  { shared, extendedProperties: ___, ...rest }: JsonObj,
  held?: JsonValue,
): JsonObj {
  const { shared: _, ...own } = asObj(held)
  const all = { ...own, ...(shared === undefined ? {} : { shared }) }
  return Object.keys(all).length === 0 ? rest : { ...rest, extendedProperties: all }
}

// An event whose times say their zone, which on another calendar would not be that calendar's.
function zoned(ev: CalendarEvent, { timeZone }: CalendarEntry): CalendarEvent {
  const said = (time: EventTime): EventTime =>
    time.dateTime === undefined ? time : { ...time, timeZone: time.timeZone ?? timeZone }
  return { ...ev, start: said(ev.start), end: said(ev.end) }
}

// A guest's copy of an event, new. Under an id of its own it still says which event it is.
function copyOf(from: CalendarEntry, ev: CalendarEvent, id: string, st: GwsState): CalendarEvent {
  const { self: _, ...organizer } = organizerOf(from, ev)
  const { self: __, ...creator } = creatorOf(from, ev, holderOf(st, from))
  return {
    ...zoned(ev, from),
    id,
    details: {
      ...(id === ev.id ? {} : { iCalUID: uidOf(ev) }),
      ...detailed(carried(ev)),
      creator,
      organizer,
      ...(instanceOf(ev) === undefined ? {} : { recurringEventId: seriesIdIn(id) ?? baseOf(ev) }),
    },
  }
}

// A guest's copy after a write to the event: it takes what the write changed and keeps the rest.
function followedBy(
  held: CalendarEvent,
  from: CalendarEntry,
  to: CalendarEntry,
  was: CalendarEvent,
  is: CalendarEvent,
): CalendarEvent {
  const [before, after] = [zoned(was, from), zoned(is, from)]
  const { start, end } = after
  // One they moved takes both ends of a new time, or it might end before it starts.
  const when = (ev: CalendarEvent): JsonValue[] => [
    eventStartMs(ev, 'UTC'),
    eventEndMs(ev, 'UTC'),
    ev.start.date === undefined,
    ev.start.timeZone ?? null,
  ]
  const moved = !isDeepStrictEqual(when(before), when(after))
  const next = {
    ...withChanges(held, before, after, ['attendees', ...TEXTS]),
    ...(moved ? { start, end } : {}),
  }
  // A copy its guest deleted stays so until they are asked again or answer (live).
  const [said, says] = [was, is].map((ev) => guestNamed(ev, to.id))
  const back =
    said?.responseStatus === 'declined' && says !== undefined && says.responseStatus !== 'declined'
  if (back || (was.status !== is.status && held.status === was.status)) next.status = is.status
  const [had, has] = [carried(was), carried(is)]
  const names = [...new Set([...Object.keys(had), ...Object.keys(has)])]
  const details = withChanges({ ...held.details, ...carried(held) }, had, has, names)
  next.details = detailed(details, held.details.extendedProperties)
  return isDeepStrictEqual(next, held) ? held : { ...next, updated: is.updated }
}

// The copy of a guest taken off the list, with only the texts they had changed on it.
function takenOff(copy: CalendarEvent, ev: CalendarEvent): CalendarEvent {
  const next = { ...copy, status: 'cancelled' }
  for (const name of TEXTS) if (copy[name] === ev[name]) Reflect.deleteProperty(next, name)
  if (ev.details.guestsCanSeeOtherGuests === false) next.attendees = []
  return next
}

// The copy of a guest asked again: the event as it is now, with what is their own (live).
function askedAgain(copy: CalendarEvent, fresh: CalendarEvent): CalendarEvent {
  const { extendedProperties, ...rest } = copy.details
  // Live, the organizer's free or busy reaches a copy, and theirs outlives being taken off.
  const kept = [...THEIR_OWN, 'transparency']
  const own = Object.entries(rest).filter(([name]) => kept.includes(name))
  const { transparency: _, ...given } = carried(fresh)
  const details: Record<string, JsonValue> = { ...given, ...Object.fromEntries(own) }
  // Its own series, which in a loaded world has an id of its own.
  const { recurringEventId } = rest
  if (recurringEventId !== undefined) details.recurringEventId = recurringEventId
  const next = { ...fresh, details: detailed(details, extendedProperties), created: copy.created }
  // Live, an event that is on another calendar since brings its own texts.
  const [had, has] = [copy, fresh].map((ev) => asObj(ev.details.organizer).email)
  if (had === has) for (const name of TEXTS) if (copy[name] !== undefined) next[name] = copy[name]
  return next
}

// What a row was before a write: for one that had none, the instance its series gave.
function wasOf(
  before: Map<string, CalendarEvent>,
  is: CalendarEvent,
  timeZone: string,
): CalendarEvent | undefined {
  const series = before.get(instanceOf(is) ?? '')
  const given = series !== undefined && isSeries(series)
  return before.get(is.id) ?? (given ? instanceNamed(series, is.id, timeZone) : undefined)
}

// Brings one guest's calendar in line with a write to one row of an event.
function share(
  st: GwsState,
  from: CalendarEntry,
  to: CalendarEntry,
  was: CalendarEvent | undefined,
  is: CalendarEvent,
  whose: string,
): void {
  const has = guestNamed(is, to.id) !== undefined
  const id = idOn(st, from, to, was ?? is, whose)
  if (id === undefined) return
  const held = eventNamed(st, to, id)
  if (was !== undefined && guestNamed(was, to.id) !== undefined) {
    if (held === undefined) return
    const next = followedBy(held, from, to, was, is)
    if (!has) keep(st, to, held, takenOff(next, is))
    else if (next !== held) keep(st, to, held, next)
    if (held.status !== 'cancelled' || next.status === 'cancelled' || !isSeries(is)) return
    // Live, a series its guest had deleted is back with the days that had changed.
    for (const day of familyOf(st, from, is).values()) {
      const slot = slotIdOf(day, from.timeZone) ?? day.id
      const given = day === is ? undefined : instanceNamed(is, slot, from.timeZone)
      if (given !== undefined) share(st, from, to, given, day, whose)
    }
  } else if (has) {
    const fresh = { attendees: [], ...copyOf(from, is, held?.id ?? id, st) }
    const row = eventsOf(st, to.id).get(held?.id ?? id)
    keep(st, to, held, row === undefined ? fresh : askedAgain(row, fresh))
  }
}

/**
 * Runs `write` on an event of `cal`, then brings the copy each guest here has in line.
 *
 * @param from the calendar the event was on, where the write moves it.
 */
export function sharing(
  st: GwsState,
  cal: CalendarEntry,
  ev: CalendarEvent,
  write: () => void,
  from = cal,
): void {
  const before = familyOf(st, from, ev)
  const whose = whoseIs(from, ev)
  write()
  // An instance its series lost is in the family no more.
  const bucket = eventsOf(st, cal.id)
  const rows = [...before.keys()].flatMap((id) => bucket.get(id) ?? [])
  const after = new Map([...rows.map((one) => [one.id, one] as const), ...familyOf(st, cal, ev)])
  for (const [id, is] of after) {
    if (before.get(id) === is || isCopy(cal, is)) continue
    const was = wasOf(before, is, cal.timeZone)
    const guests = [...asObjArr(was?.attendees), ...asObjArr(is.attendees)]
    const theirs = guests.map(({ email }) => calendarRow(st, asStr(email) ?? ''))
    for (const to of new Set(theirs)) {
      // A move writes both the new organizer's row and the old one's.
      if (to !== undefined && to.id !== cal.id && to.id !== from.id) {
        share(st, cal, to, was, is, whose)
      }
    }
  }
}

/** Whether an event is somebody else's that this calendar's person is a guest of. */
export function isInvited(cal: CalendarEntry, ev: CalendarEvent): boolean {
  return isCopy(cal, ev) && guestNamed(ev, cal.id) !== undefined
}

/** The guests of an event after one of them answered: only their entry, and only its answer. */
export function answeredBy(cal: CalendarEntry, ev: CalendarEvent, sent?: JsonObj): JsonObj[] {
  const own = guestNamed(ev, cal.id)
  const said = Object.entries(sent ?? {}).filter(([name]) => ANSWER.includes(name))
  return asObjArr(ev.attendees).map((guest) =>
    guest === own ? { ...guest, ...Object.fromEntries(said) } : guest,
  )
}

/** Tells the organizer's calendar, if it is here, what a guest answered on their copy. */
export function tellOrganizer(st: GwsState, cal: CalendarEntry, copy: CalendarEvent): void {
  const from = calendarRow(st, asStr(organizerOf(cal, copy).email) ?? '')
  if (from === undefined) return
  const id = idOn(st, cal, from, copy)
  const ev = id === undefined ? undefined : eventNamed(st, from, id)
  const own = guestNamed(copy, cal.id)
  if (ev === undefined || own === undefined) return
  const attendees = answeredBy(cal, ev, own)
  if (isDeepStrictEqual(attendees, ev.attendees)) return
  sharing(st, from, ev, () => {
    keep(st, from, ev, { ...ev, attendees, updated: copy.updated })
  })
}
