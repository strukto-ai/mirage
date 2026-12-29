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

import type { JsonValue, Reply } from '../../../engine/index.ts'
import type { GwsState } from '../store/state.ts'
import { addressKey } from '../store/mailbox.ts'
import type { CalendarEntry, CalendarEvent, EventTime } from '../store/types.ts'
import { asObj, asObjArr, asStr } from '../wire/json.ts'
import { holdsPhrase, termsOf } from '../wire/words.ts'
import type { JsonObj } from '../wire/json.ts'
import { ok } from '../wire/reply.ts'
import type { SeenCalendar } from './access.ts'
import { EVENT_TYPES, seededDetails } from './details.ts'
import {
  instanceNamed,
  instanceOf,
  instancesOf,
  isRecurrence,
  isSeries,
  lostInstance,
  seriesIdIn,
  slotIdOf,
} from './recurrence.ts'
import {
  Refused,
  badPage,
  badRequest,
  choicesIn,
  emptyRange,
  flagIn,
  instantIn,
  invalid,
  invalidParameter,
  required,
  staleToken,
  syncAlone,
  tagged,
  wholeIn,
  zoneIn,
} from './request.ts'
import {
  asRead,
  cancelledStub,
  fmtEvent,
  isVisible,
  organizerOf,
  seenBy,
  strictness,
  uidOf,
  withVisibility,
} from './resource.ts'
import type { View } from './resource.ts'
import {
  eventEndMs,
  eventStartMs,
  isDated,
  isIanaZone,
  parseDate,
  parseDateTime,
  slotMs,
} from './zone.ts'

const DEFAULT_MAX_RESULTS = 250
const MOST_RESULTS = 2500
// Live, an `updatedMin` 29 days old was read and one 30 days old was not.
const MOST_DAYS_BACK = 29
const ENDS_DIFFER = 'Start and end times must either both be date or both be dateTime.'
const NOT_WITH_SYNC = [
  'iCalUID',
  'orderBy',
  'privateExtendedProperty',
  'q',
  'sharedExtendedProperty',
  'timeMin',
  'timeMax',
  'updatedMin',
]

export function eventsOf(st: GwsState, calendarId: string): Map<string, CalendarEvent> {
  let bucket = st.events.get(calendarId)
  if (bucket === undefined) {
    bucket = new Map()
    st.events.set(calendarId, bucket)
  }
  return bucket
}

function isPartOf(ev: CalendarEvent, series: string): boolean {
  return [ev.id, instanceOf(ev), seriesIdIn(ev.id)].includes(series)
}

// The ids of the instances that are rows of their own, as one somebody changed
// or cancelled is.
function slotsHeld(events: Iterable<CalendarEvent>, cal: CalendarEntry): Set<string> {
  return new Set([...events].map((ev) => slotIdOf(ev, cal.timeZone) ?? ev.id))
}

/**
 * A calendar's events with each series as its instances, up to `before` when it is not null, or
 * those of the one `series` names, or an instance of it does.
 */
export function singleEventsOf(
  st: GwsState,
  cal: CalendarEntry,
  before: number | null,
  series?: string,
): CalendarEvent[] {
  const all = [...eventsOf(st, cal.id).values()]
  const base = seriesIdIn(series ?? '') ?? series
  const events = base === undefined ? all : all.filter((ev) => isPartOf(ev, base))
  const held = slotsHeld(events, cal)
  return events.flatMap((ev) =>
    isSeries(ev) ? instancesOf(ev, cal.timeZone, before).filter(({ id }) => !held.has(id)) : [ev],
  )
}

/**
 * The instances a calendar's series once had and have no more, which nobody had
 * changed. Calendar keeps them, cancelled (live); here the change log names them.
 */
function lostInstancesOf(st: GwsState, cal: CalendarEntry): CalendarEvent[] {
  const bucket = eventsOf(st, cal.id)
  const named = new Set<string>()
  for (const [, calendarId, id] of st.calendarChanges) if (calendarId === cal.id) named.add(id)
  const lost = [...named].filter((id) => !bucket.has(id) && bucket.has(seriesIdIn(id) ?? ''))
  if (lost.length === 0) return []
  const has = slotsHeld(bucket.values(), cal)
  for (const series of new Set(lost.map((id) => seriesIdIn(id)))) {
    for (const { id } of singleEventsOf(st, cal, null, series)) has.add(id)
  }
  return lost.flatMap((id) => {
    const series = bucket.get(seriesIdIn(id) ?? '')
    return series === undefined || has.has(id) ? [] : [lostInstance(series, id)]
  })
}

/** The event an id names: a row, or an instance a series has or once had. */
export function eventNamed(
  st: GwsState,
  cal: CalendarEntry,
  id: string,
): CalendarEvent | undefined {
  const bucket = eventsOf(st, cal.id)
  const series = bucket.get(seriesIdIn(id) ?? '')
  return (
    bucket.get(id) ??
    [...bucket.values()].find((ev) => slotIdOf(ev, cal.timeZone) === id) ??
    (series !== undefined && isSeries(series)
      ? instanceNamed(series, id, cal.timeZone)
      : undefined) ??
    (series === undefined ? undefined : lostInstancesOf(st, cal).find((ev) => ev.id === id))
  )
}

/**
 * Records a write for the next sync: the event, and each instance its series
 * had before it or has now. A row that becomes a series is logged before its
 * instances, any other after them: `syncedEvents` reads that order.
 */
export function noteEventChange(
  st: GwsState,
  cal: CalendarEntry,
  was: CalendarEvent | undefined,
  is: CalendarEvent,
): void {
  const held = slotsHeld(eventsOf(st, cal.id).values(), cal)
  const ids = new Set(was !== undefined && !isSeries(was) ? [was.id] : [])
  for (const ev of [was, is]) {
    if (ev === undefined || !isSeries(ev)) continue
    for (const { id } of instancesOf(ev, cal.timeZone, null)) if (!held.has(id)) ids.add(id)
  }
  ids.add(is.id)
  for (const id of ids) st.noteCalendarChange(cal.id, id)
}

// `one` with each of these fields that differs between `was` and `is`.
export function withChanges<T extends object>(one: T, was: T, is: T, names: (keyof T)[]): T {
  const out = { ...one }
  for (const name of names) if (!isDeepStrictEqual(was[name], is[name])) out[name] = is[name]
  return out
}

const lengthOf = (ev: CalendarEvent): number => eventEndMs(ev, 'UTC') - eventStartMs(ev, 'UTC')

// `end` moved to `length` after `start`, counted in days for a whole day.
function endAfter(start: EventTime, length: number, end: EventTime): EventTime {
  const dateTime = new Date((slotMs(start, 'UTC') ?? 0) + length).toISOString()
  return start.date === undefined ? { ...end, dateTime } : { date: dateTime.slice(0, 10) }
}

const guestsByKey = (ev: CalendarEvent): Map<string, JsonObj> =>
  new Map(asObjArr(ev.attendees).map((guest) => [addressKey(asStr(guest.email) ?? ''), guest]))

// The guests of a changed instance after a write to its series: those the write added, took
// off or changed, and the rest as the instance has them.
function guestsAfter(one: CalendarEvent, was: CalendarEvent, is: CalendarEvent): JsonObj[] {
  const [own, had, has] = [guestsByKey(one), guestsByKey(was), guestsByKey(is)]
  for (const key of had.keys()) if (!has.has(key)) own.delete(key)
  for (const [key, guest] of has) {
    // One taken off this instance alone stays off.
    if (isDeepStrictEqual(had.get(key), guest) || (had.has(key) && !own.has(key))) continue
    const { organizer: _, self: __, ...stored } = guest
    own.set(key, stored)
  }
  return [...own.values()]
}

// A changed instance after a write to its series: it takes what the write
// really changed, a new length too, and keeps its own start and the rest. One
// somebody deleted stays so.
function followed(one: CalendarEvent, was: CalendarEvent, is: CalendarEvent): CalendarEvent {
  const next = withChanges(one, was, is, ['summary', 'description', 'location'])
  if (!isDeepStrictEqual(was.attendees, is.attendees)) next.attendees = guestsAfter(one, was, is)
  if (one.status !== 'cancelled' && was.status !== is.status) next.status = is.status
  const names = new Set([...Object.keys(was.details), ...Object.keys(is.details)])
  names.delete('recurrence')
  next.details = withChanges(one.details, was.details, is.details, [...names])
  // One loaded as stricter than its series is not opened by it.
  if (strictness(one) > Math.max(strictness(was), strictness(is))) {
    next.details = withVisibility(next, one)
  }
  if (sequenceOf(next) < sequenceOf(one)) next.details.sequence = sequenceOf(one)
  if (lengthOf(was) !== lengthOf(is)) next.end = endAfter(one.start, lengthOf(is), one.end)
  if (isDeepStrictEqual(next, one)) return one
  return { ...next, updated: was.updated === is.updated ? one.updated : is.updated }
}

/** How often an event changed in a way its guests answer again. */
export function sequenceOf(ev: CalendarEvent): number {
  return Number(ev.details.sequence ?? 0)
}

// Live Calendar keeps a changed instance its series lost as a cancelled event of
// its own.
function lostFrom(one: CalendarEvent, is: CalendarEvent): CalendarEvent {
  const { originalStartTime: _, recurringEventId: __, ...details } = one.details
  if (one.status !== 'cancelled') details.sequence = sequenceOf(one) + 1
  return { ...one, status: 'cancelled', details, updated: is.updated }
}

/**
 * Brings a series' changed instances in line with a write to it. One it no
 * longer has stays as a cancelled event of its own (live), until the series has
 * one there again.
 */
function followSeries(
  st: GwsState,
  cal: CalendarEntry,
  was: CalendarEvent,
  is: CalendarEvent,
): void {
  const bucket = eventsOf(st, cal.id)
  const changed = [...bucket.values()].filter((one) => one.id !== is.id && isPartOf(one, is.id))
  if (changed.length === 0) return
  const runs = isSeries(is) && is.status !== 'cancelled'
  const [before, after] = [asRead(cal, was), asRead(cal, is)]
  const slots = new Set(runs ? instancesOf(is, cal.timeZone, null).map(({ id }) => id) : [])
  for (const one of changed) {
    if (instanceOf(one) === is.id) {
      // A loaded row need not say which instance it is.
      const slot = slotIdOf(one, cal.timeZone)
      const next =
        runs && (slot === undefined || slots.has(slot))
          ? followed(one, before, after)
          : lostFrom(one, is)
      if (next === one) continue
      bucket.set(one.id, next)
    } else if (
      runs &&
      one.status === 'cancelled' &&
      seriesIdIn(one.id) === is.id &&
      slots.has(one.id)
    ) {
      bucket.delete(one.id)
    } else {
      continue
    }
    st.noteCalendarChange(cal.id, one.id)
  }
}

/** Puts an event as a write left it on its calendar, its series' instances in line. */
export function keep(
  st: GwsState,
  cal: CalendarEntry,
  was: CalendarEvent | undefined,
  is: CalendarEvent,
): void {
  eventsOf(st, cal.id).set(is.id, is)
  if (was !== undefined) followSeries(st, cal, was, is)
  noteEventChange(st, cal, was, is)
}

// Where a working location event says it is.
function placesIn(ev: CalendarEvent): JsonValue[] {
  const { customLocation, officeLocation } = asObj(ev.details.workingLocationProperties)
  const { buildingId = '', deskId = '', label = '' } = asObj(officeLocation)
  return [buildingId, deskId, label, asObj(customLocation).label ?? '']
}

// Each word is looked for on its own and whole, among the event's text and the
// people on it.
export function matchesQ(cal: SeenCalendar, ev: CalendarEvent, q: string): boolean {
  const people = [organizerOf(cal, ev), ...asObjArr(seenBy(cal.id, cal, ev).attendees)]
  const names = people.flatMap(({ displayName, email }) => [displayName, email])
  const text = [ev.summary, ev.description, ev.location, ...names, ...placesIn(ev)].join(' ')
  return termsOf(q).every((term) => holdsPhrase(text, term))
}

const STATUSES = ['confirmed', 'tentative', 'cancelled']

/** The status a body sets, `fallback` when it sets none, or the 400 for a bad one. */
export function statusOf(body: JsonObj, fallback: string): string {
  if (body.status === undefined) return fallback
  const status = asStr(body.status) ?? ''
  if (!STATUSES.includes(status)) throw badRequest()
  return status
}

// Each `name=value` a query asks of one kind of extended property, all of which
// an event must have.
function propertiesAsked(query: URLSearchParams, scope: string): [string, string][] {
  return query.getAll(`${scope}ExtendedProperty`).map((asked) => {
    const [, name, value] = /^([^=]+)=(.*)$/s.exec(asked) ?? []
    if (name === undefined || value === undefined) {
      throw new Refused(
        400,
        'incompleteExtendedPropertyMatch',
        'A key or value missing in the extended_properties_match.',
        { domain: 'calendar' },
      )
    }
    return [name, value]
  })
}

// Whether an event is one the filters of a listing ask for.
function filterOf(cal: SeenCalendar, query: URLSearchParams): (ev: CalendarEvent) => boolean {
  const q = query.get('q')
  const uid = query.get('iCalUID')
  const types = choicesIn(query, 'eventTypes', EVENT_TYPES, true)
  const asked = ['private', 'shared'].map(
    (scope) => [scope, propertiesAsked(query, scope)] as const,
  )
  return (ev) => {
    // What the reader is not shown finds nothing.
    const visible = isVisible(cal, ev)
    const { eventType, extendedProperties } = visible ? ev.details : {}
    const properties = asObj(extendedProperties)
    return (
      (uid === null || uidOf(ev) === uid) &&
      (types.length === 0 || types.includes(asStr(eventType) ?? 'default')) &&
      (q === null || (visible && matchesQ(cal, ev, q))) &&
      asked.every(([scope, pairs]) =>
        pairs.every(([name, value]) => asObj(properties[scope])[name] === value),
      )
    )
  }
}

export function viewOf(query: URLSearchParams, tz: string): View {
  return { tz, maxAttendees: wholeIn(query, 'maxAttendees') }
}

function pageOfEvents(st: GwsState, cal: SeenCalendar, items: JsonValue[], next: JsonObj): Reply {
  const updated = [...eventsOf(st, cal.id).values()].map((ev) => Date.parse(ev.updated))
  return ok(
    tagged({
      kind: 'calendar#events',
      summary: cal.summary,
      description: cal.description ?? '',
      updated: new Date(updated.reduce((a, b) => Math.max(a, b), st.epochMs)).toISOString(),
      timeZone: cal.timeZone,
      accessRole: cal.accessRole,
      defaultReminders: cal.settings.defaultReminders ?? [],
      items,
      ...next,
    }),
  )
}

function eventPage(
  rows: CalendarEvent[],
  cursor: string | undefined,
  max: number,
  timeOf?: (ev: CalendarEvent) => number,
): [CalendarEvent[], string | undefined] {
  if (timeOf === undefined) {
    if (cursor !== undefined && !/^\d+$/.test(cursor)) throw badPage()
    const start = Number(cursor ?? 0)
    const end = start + max
    return [rows.slice(start, end), end < rows.length ? String(end) : undefined]
  }
  // An edit can move the last event to the end of an ordered listing, and
  // a deletion can remove it. Resume past its old time, breaking ties by id.
  let after = -Infinity
  let id = ''
  if (cursor !== undefined) {
    const [, time, encoded] = /^(-?\d+)\.([\w-]+)$/.exec(cursor) ?? []
    after = Number(time)
    if (!Number.isSafeInteger(after) || encoded === undefined) throw badPage()
    id = Buffer.from(encoded, 'base64url').toString()
    if (Buffer.from(id).toString('base64url') !== encoded) throw badPage()
  }
  const ordered = rows
    .map((ev) => ({ ev, time: timeOf(ev) }))
    .filter(({ time, ev }) => time > after || (time === after && ev.id > id))
    .sort((a, b) => a.time - b.time || (a.ev.id < b.ev.id ? -1 : Number(a.ev.id > b.ev.id)))
  const page = ordered.slice(0, max)
  const last = page.at(-1)
  const next =
    ordered.length > max && last !== undefined
      ? `${String(last.time)}.${Buffer.from(last.ev.id).toString('base64url')}`
      : undefined
  return [page.map(({ ev }) => ev), next]
}

/** A calendar's events a query asks for, or the instances of the one `series` names. */
export function listCalendarEvents(
  st: GwsState,
  cal: SeenCalendar,
  query: URLSearchParams,
  series?: string,
): Reply {
  const view = viewOf(query, zoneIn(query.get('timeZone'), cal.timeZone))
  const max = Math.min(wholeIn(query, 'maxResults') ?? DEFAULT_MAX_RESULTS, MOST_RESULTS)
  // Who may read only when a calendar is busy gets each instance on its own.
  const single =
    flagIn(query, 'singleEvents') || series !== undefined || cal.accessRole === 'freeBusyReader'
  const showDeleted = flagIn(query, 'showDeleted')
  for (const name of ['alwaysIncludeEmail', 'showHiddenInvitations']) flagIn(query, name)
  const [orderBy] = choicesIn(query, 'orderBy', ['startTime', 'updated'])
  if (orderBy === 'startTime' && !single) {
    throw invalidParameter(
      'orderBy',
      'The requested ordering is not available for the particular query.',
      'invalid',
    )
  }
  // The instances of one series take no token.
  const syncToken = series === undefined ? query.get('syncToken') : null
  if (syncToken !== null && syncToken !== '')
    return syncedEvents(st, cal, query, syncToken, view, max, single)
  // The bounds are read to the second, whatever part of one they name.
  const [from, to] = ['timeMin', 'timeMax'].map((name) => {
    const at = instantIn(query.get(name))
    return at === null ? null : Math.floor(at / 1000) * 1000
  }) as [number | null, number | null]
  const updatedMin = instantIn(query.get('updatedMin'))
  if (updatedMin !== null && updatedMin < Date.parse(st.current()) - MOST_DAYS_BACK * 86_400_000) {
    throw new Refused(
      410,
      'updatedMinTooLongAgo',
      'The requested minimum modification time lies too far in the past.',
      { domain: 'calendar', locationType: 'parameter', location: 'updatedMin' },
    )
  }
  // Live Calendar closes single events' window that has a start and no end 30
  // years from now.
  const horizon = new Date(st.current())
  horizon.setUTCFullYear(horizon.getUTCFullYear() + 30)
  const before = to ?? (single && from !== null ? horizon.getTime() : null)
  let rows = single ? singleEventsOf(st, cal, before, series) : [...eventsOf(st, cal.id).values()]
  if (updatedMin !== null || showDeleted) {
    if (single) rows.push(...lostInstancesOf(st, cal))
    rows = rows.filter((ev) => Date.parse(ev.updated) >= (updatedMin ?? -Infinity))
  } else {
    // A listing of whole series says which of their instances are cancelled.
    rows = rows.filter(
      (ev) => ev.status !== 'cancelled' || (!single && instanceOf(ev) !== undefined),
    )
  }
  // timeMin is a lower bound on the event's END and timeMax an upper bound on
  // its START, both exclusive: the pair is an OVERLAP query, not containment,
  // so a multi-day or midnight-crossing event is returned by every day window
  // it touches.
  const isIn = (ev: CalendarEvent): boolean =>
    eventEndMs(ev, cal.timeZone) > (from ?? -Infinity) &&
    eventStartMs(ev, cal.timeZone) < (before ?? Infinity)
  // A listing of whole series has one that was due in the window, and a changed
  // instance that was due in it or is in it now.
  const wasDue = (ev: CalendarEvent): boolean => {
    if (isSeries(ev)) return instancesOf(ev, cal.timeZone, before).some(isIn)
    const start = asObj(ev.details.originalStartTime)
    if (slotMs(start, cal.timeZone) === null) return false
    const series = eventsOf(st, cal.id).get(instanceOf(ev) ?? '') ?? ev
    return isIn({ ...ev, start, end: endAfter(start, lengthOf(series), {}) })
  }
  if (from !== null || to !== null) {
    rows = rows.filter((ev) => (!isSeries(ev) && isIn(ev)) || (!single && wasDue(ev)))
  }
  if (from !== null && to !== null && to <= from) rows = []
  rows = rows.filter(filterOf(cal, query))
  if (series !== undefined) {
    // Live, one day of a series gives them all.
    const base = seriesIdIn(series) ?? series
    rows = rows.filter((ev) => isPartOf(ev, base))
  }
  const token = query.get('pageToken')
  const paging = token === null ? undefined : /^(\d+)\.(.+)$/.exec(token)
  if (paging === null) throw badPage()
  const timeOf = (ev: CalendarEvent): number =>
    orderBy === 'startTime' ? eventStartMs(ev, cal.timeZone) : Date.parse(ev.updated)
  const [page, next] = eventPage(rows, paging?.[2], max, orderBy === undefined ? undefined : timeOf)
  // An update-ordered listing can show a new edit again at the end. Advance
  // the sync bound past changes already shown, never past an unseen deletion.
  let bound = paging?.[1] ?? syncTokenOf(st)
  if (orderBy === 'updated' && bound !== syncTokenOf(st)) {
    const shown = new Set(page.map((ev) => ev.id))
    for (const [seq, calendarId, id] of st.calendarChanges) {
      if (seq <= Number(bound) || calendarId !== cal.id) continue
      if (!shown.has(id)) break
      bound = String(seq)
    }
  }
  const items = page.map((ev) => shownIn(cal, ev, view, showDeleted))
  return pageOfEvents(
    st,
    cal,
    items,
    next === undefined ? { nextSyncToken: bound } : { nextPageToken: `${bound}.${next}` },
  )
}

// An event in a listing: a cancelled one is whole only for a reader who asks
// for deleted ones.
function shownIn(cal: SeenCalendar, ev: CalendarEvent, view: View, showDeleted: boolean): JsonObj {
  return ev.status === 'cancelled' && !showDeleted
    ? cancelledStub(ev, view.tz)
    : fmtEvent(cal, ev, view)
}

export interface EventTimes {
  start: EventTime
  end: EventTime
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

// Refuses a slot that is no well-formed event time.
// The Event resource takes `date` as yyyy-mm-dd, `dateTime` as RFC3339 with
// an offset unless the slot names its own `timeZone`, and never both in
// one slot. Checked here, before anything is stored, because a value that
// gets through is one the read side turns into NaN: a bounded list drops
// the event, orderBy=startTime sorts on garbage, and free/busy skips it.
function checkSlot(slot: EventTime, which: 'start' | 'end'): void {
  if (slot.date !== undefined && slot.dateTime !== undefined) {
    throw invalid(`Invalid ${which} time.`)
  }
  if (slot.timeZone !== undefined && !isIanaZone(slot.timeZone)) {
    throw invalid(`Invalid time zone definition for ${which} time.`)
  }
  if (slot.dateTime !== undefined) {
    const parsed = parseDateTime(slot.dateTime)
    if (parsed === null) throw badRequest()
    // A readable wall clock with nothing to resolve it by is a different
    // refusal from an unreadable value, and the live API says so.
    if (parsed.offset === null && slot.timeZone === undefined) {
      throw required(`Missing time zone definition for ${which} time.`)
    }
    if (!isDated(slotMs(slot, 'UTC') ?? 0)) throw badRequest()
  }
  if (slot.date !== undefined && parseDate(slot.date) === null) throw badRequest()
}

// The start and end an insert or patch body asks for, or the 400 that
// refuses it. A patch falls back to the stored slot it does not mention,
// and is refused before anything replaces the stored event.
export function readEventTimes(
  body: JsonObj,
  calendarTz: string,
  fallback?: CalendarEvent,
): EventTimes {
  const start = readSlot(body.start, fallback?.start)
  const end = readSlot(body.end, fallback?.end)
  if (end === undefined || (end.date ?? end.dateTime) === undefined)
    throw required('Missing end time.')
  if (start === undefined || (start.date ?? start.dateTime) === undefined)
    throw invalid(ENDS_DIFFER)
  checkSlot(start, 'start')
  checkSlot(end, 'end')
  if ((start.date === undefined) !== (end.date === undefined)) throw invalid(ENDS_DIFFER)
  // Ordering is checked only once both slots are known readable, so a
  // malformed value earns its own refusal rather than an empty-range one.
  // The zone is the calendar's, which is what an all-day slot resolves by
  // and what makes a cross-zone pair compare as instants rather than as
  // wall clocks.
  const from = slotMs(start, calendarTz)
  const to = slotMs(end, calendarTz)
  // Equal ends are accepted, timed or all-day (probed live 2026-09-15).
  if (from !== null && to !== null && to < from) throw emptyRange()
  // A write that moves neither the times nor the recurrence leaves a loaded
  // series as it came.
  const { recurrence = fallback?.details.recurrence ?? null } = body
  const moves = [body.start, body.end, body.recurrence].some((sent) => sent !== undefined)
  if (moves && recurrence !== null && !(Array.isArray(recurrence) && recurrence.length === 0)) {
    if (!isRecurrence(start, recurrence, calendarTz)) {
      throw invalid('Invalid recurrence rule.')
    }
  }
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
    status: statusOf(body, 'confirmed'),
    start: times.start,
    end: times.end,
    details: seededDetails(body),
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

// Whether any calendar of the world holds an event of this id.
export function eventIdTaken(st: GwsState, id: string): boolean {
  return [...st.events.values()].some((bucket) => bucket.has(id))
}

// The next minted id no event holds: a caller may pin an id of the minted
// shape, and a minted one must not replace it.
export function freeEventId(st: GwsState): string {
  let id = st.nextEventId()
  while (eventIdTaken(st, id)) id = st.nextEventId()
  return id
}

// The sync token an events listing hands out: the last event change recorded.
function syncTokenOf(st: GwsState): string {
  return String(st.counters.get('calendarChange') ?? 0)
}

// An events listing asked with a sync token: each event of the calendar made,
// changed or deleted since, at its newest state. Every change is kept, so no token
// is too old; a test that wants Calendar's 410 for one arms it.
// The first page fixes the last change the pull covers, and each page token
// carries that bound and the change its page ended at. An event changed
// between pages leaves this pull, so the pages after it stay where they
// were, and its change reaches the next pull. A page token that is not one
// is refused as one of a plain listing is.
function syncedEvents(
  st: GwsState,
  cal: SeenCalendar,
  query: URLSearchParams,
  token: string,
  view: View,
  max: number,
  single: boolean,
): Reply {
  const other = NOT_WITH_SYNC.find((name) => query.has(name))
  if (other !== undefined || query.get('showDeleted')?.toLowerCase() === 'false') {
    throw syncAlone(other ?? 'showDeleted')
  }
  if (!/^\d+$/.test(token) || Number(token) > Number(syncTokenOf(st))) throw staleToken()
  const after = Number(token)
  const page = /^(\d+)\.(\d+)$/.exec(query.get('pageToken') ?? `${syncTokenOf(st)}.${after}`)
  if (page === null) throw badPage()
  const bound = Number(page[1])
  const from = Number(page[2])
  // A pull of single events names a series by its instances, any other by itself.
  const bucket = eventsOf(st, cal.id)
  const held = single
    ? new Map(
        [...singleEventsOf(st, cal, null), ...lostInstancesOf(st, cal)].map((ev) => [ev.id, ev]),
      )
    : new Map(bucket)
  const changes = st.calendarChanges.filter(
    ([seq, calendarId]) => seq > after && calendarId === cal.id,
  )
  const written = new Set(changes.map(([, , id]) => id))
  const wasSeries = new Set<string>()
  const latest = new Map<string, number>()
  for (const [seq, , eventId] of changes) {
    const series = seriesIdIn(eventId) ?? ''
    const instance = bucket.has(series) || written.has(series)
    // A series whose instances come first in the log was one already, so a
    // reader of single events never had it.
    if (instance && !latest.has(series)) wasSeries.add(series)
    if (!held.has(eventId) && (single ? wasSeries.has(eventId) : instance)) continue
    latest.delete(eventId)
    latest.set(eventId, seq)
  }
  // Every other filter is refused above; a deleted event is named whatever its type.
  const isAsked = filterOf(cal, query)
  const due = [...latest].filter(([id, seq]) => {
    const ev = held.get(id)
    const named = ev === undefined || ev.status === 'cancelled' || isAsked(ev)
    return named && seq > from && seq <= bound
  })
  const shown = due.slice(0, max)
  const items = shown.map(([id]): JsonValue => {
    const ev = held.get(id)
    if (ev === undefined) return { kind: 'calendar#event', id, status: 'cancelled' }
    return shownIn(cal, ev, view, flagIn(query, 'showDeleted'))
  })
  const last = shown.at(-1)
  return pageOfEvents(
    st,
    cal,
    items,
    due.length > max && last !== undefined
      ? { nextPageToken: `${bound}.${last[1]}` }
      : { nextSyncToken: String(bound) },
  )
}
