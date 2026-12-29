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

import type { JsonValue, Reply } from '../../../engine/index.ts'
import { addressKey } from '../store/mailbox.ts'
import type { GwsState } from '../store/state.ts'
import type { CalendarEntry } from '../store/types.ts'
import { asObj, asStr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { noContent, ok } from '../wire/reply.ts'
import type { GwsCtx } from '../wire/route.ts'
import {
  ROLES,
  calendarIn,
  calendarOr404,
  calendarRow,
  isPersonal,
  newCalendar,
  ownRow,
} from './access.ts'
import type { SeenCalendar } from './access.ts'
import { asSent, readBells } from './details.ts'
import type { Kind } from './details.ts'
import { eventsOf, keep, sequenceOf } from './event.ts'
import { sharing } from './guests.ts'
import {
  choicesIn,
  flagIn,
  invalid,
  notFound,
  pageOf,
  required,
  syncAlone,
  tagged,
} from './request.ts'
import { isIanaZone } from './zone.ts'

const MEET = { allowedConferenceSolutionTypes: ['hangoutsMeet'] }
// Live Calendar's colors, by their ids from 1 (2026-12-28).
const CALENDAR_COLORS =
  '#ac725e #d06b64 #f83a22 #fa573c #ff7537 #ffad46 #42d692 #16a765 #7bd148 #b3dc6c #fbe983 #fad165 #92e1c0 #9fe1e7 #9fc6e7 #4986e7 #9a9cff #b99aff #c2c2c2 #cabdbf #cca6ac #f691b2 #cd74e6 #a47ae2'.split(
    ' ',
  )
const EVENT_COLORS =
  '#a4bdfc #7ae7bf #dbadff #ff887c #fbd75b #ffb878 #46d6db #e1e1e1 #5484ed #51b749 #dc2127'.split(
    ' ',
  )
const FIELDS: Record<string, Kind> = {
  description: 'text',
  location: 'text',
  summary: 'text',
  timeZone: 'text',
}
// What a list may set on a calendar.
const SETTINGS: Record<string, Kind> = {
  colorId: 'text',
  defaultReminders: 'list',
  hidden: 'flag',
  notificationSettings: 'object',
  selected: 'flag',
  summaryOverride: 'text',
}

export function listColors(): Reply {
  const byId = (colors: string[]): JsonObj =>
    Object.fromEntries(
      colors.map((background, i) => [String(i + 1), { background, foreground: '#1d1d1d' }]),
    )
  return ok({
    kind: 'calendar#colors',
    updated: '2012-02-14T00:00:00.000Z',
    calendar: byId(CALENDAR_COLORS),
    event: byId(EVENT_COLORS),
  })
}

// What a calendar says of itself, wherever it is shown.
function sharedFields(cal: SeenCalendar): JsonObj {
  const { summary, description, location, timeZone, holder } = cal
  return {
    summary,
    ...(description === undefined ? {} : { description }),
    ...(location === undefined ? {} : { location }),
    timeZone,
    ...(cal.accessRole === 'owner' && !isPersonal(cal) ? { dataOwner: holder } : {}),
  }
}

function resourceOf(cal: SeenCalendar): JsonObj {
  return tagged({
    kind: 'calendar#calendar',
    id: cal.id,
    ...sharedFields(cal),
    conferenceProperties: MEET,
  })
}

export function getCalendar(ctx: GwsCtx): Reply {
  return ok(resourceOf(calendarIn(ctx)))
}

// The text a write leaves of a field: undefined for none.
function textOf(body: JsonObj, name: string, held: string | undefined): string | undefined {
  return body[name] === undefined ? held : asStr(body[name]) || undefined
}

// Sets what a body says of a calendar; a replacement drops what it leaves out, the zone apart.
function change(cal: CalendarEntry, sent: JsonObj, replace: boolean): void {
  const body = asSent(sent, FIELDS)
  const was: Partial<CalendarEntry> = replace ? {} : cal
  const summary = textOf(body, 'summary', was.summary)
  if (summary === undefined && (replace || body.summary !== undefined))
    throw required('Missing summary.')
  const timeZone = asStr(body.timeZone) ?? cal.timeZone
  if (!isIanaZone(timeZone)) throw invalid('Invalid Value')
  cal.summary = summary ?? cal.summary
  cal.timeZone = timeZone
  for (const name of ['description', 'location'] as const) {
    const text = textOf(body, name, was[name])
    if (text === undefined) Reflect.deleteProperty(cal, name)
    else cal[name] = text
  }
}

export function insertCalendar(ctx: GwsCtx): Reply {
  const st = ctx.db
  const cal = newCalendar({ id: '', summary: '', timeZone: 'UTC' })
  change(cal, asObj(ctx.json()), true)
  if (st.viewer !== undefined) cal.owner = st.viewer
  // A fixture can contain calendars without the counter that minted their ids.
  do {
    let n = st.next('calendar')
    // Beyond the safe integer range, adding one can keep returning the same id.
    if (!Number.isSafeInteger(n)) {
      st.counters.delete('calendar')
      n = st.next('calendar')
    }
    const digest = createHash('sha256').update(`calendar ${String(n)}`)
    cal.id = `${digest.digest('hex')}@group.calendar.google.com`
  } while (calendarRow(st, cal.id) !== undefined)
  st.calendars.set(cal.id, cal)
  st.events.set(cal.id, new Map())
  return getCalendar({ ...ctx, params: { calendarId: cal.id } })
}

export function writeCalendar(ctx: GwsCtx, replace: boolean): Reply {
  change(ownRow(ctx), asObj(ctx.json()), replace)
  return getCalendar(ctx)
}

// Live, a deleted calendar's events are cancelled for their guests, and nobody is mailed.
function emptied(st: GwsState, cal: CalendarEntry): void {
  const events = eventsOf(st, cal.id)
  for (const id of [...events.keys()]) {
    const ev = events.get(id)
    if (ev === undefined || ev.status === 'cancelled') continue
    const details = { ...ev.details, sequence: sequenceOf(ev) + 1 }
    sharing(st, cal, ev, () => {
      keep(st, cal, ev, { ...ev, status: 'cancelled', details, updated: st.now() })
    })
  }
  for (const id of events.keys()) st.noteCalendarChange(cal.id, id)
  events.clear()
}

// A person's own calendar is cleared and any other deleted, never the other way. How live
// Calendar refuses to delete a person's own was not tried: it might not refuse.
export function clearCalendar(ctx: GwsCtx): Reply {
  const cal = ownRow(ctx)
  if (!isPersonal(cal)) throw invalid('Invalid Value')
  emptied(ctx.db, cal)
  return noContent()
}

export function deleteCalendar(ctx: GwsCtx): Reply {
  const cal = ownRow(ctx)
  if (isPersonal(cal)) throw invalid('Invalid Value')
  emptied(ctx.db, cal)
  ctx.db.calendars.delete(cal.id)
  return noContent()
}

// A calendar in the asker's list, its row, and what it shows of one the list lost.
function entryOf(cal: SeenCalendar): JsonObj {
  const { settings, primary } = cal
  const colorId = asStr(settings.colorId) ?? (isPersonal(cal) ? '14' : '3')
  return tagged({
    kind: 'calendar#calendarListEntry',
    id: cal.id,
    ...sharedFields(cal),
    ...(asStr(settings.summaryOverride) ? { summaryOverride: settings.summaryOverride! } : {}),
    colorId,
    backgroundColor: CALENDAR_COLORS[Number(colorId) - 1] ?? null,
    foregroundColor: '#000000',
    ...(settings.hidden === true ? { hidden: true } : {}),
    ...(settings.selected === false ? {} : { selected: true }),
    accessRole: cal.accessRole,
    defaultReminders: settings.defaultReminders ?? [],
    ...(settings.notificationSettings === undefined
      ? {}
      : { notificationSettings: settings.notificationSettings }),
    ...(primary === true ? { primary } : {}),
    conferenceProperties: MEET,
  })
}

export function listCalendars(ctx: GwsCtx): Reply {
  const { query, db: st } = ctx
  const [least = 'freeBusyReader'] = choicesIn(query, 'minAccessRole', ROLES)
  const hidden = flagIn(query, 'showHidden')
  const deleted = flagIn(query, 'showDeleted')
  if (query.get('syncToken')) {
    const other = ['minAccessRole', 'showDeleted', 'showHidden'].find((name) =>
      name === 'minAccessRole' ? query.has(name) : query.get(name)?.toLowerCase() === 'false',
    )
    if (other !== undefined) throw syncAlone(other)
  }
  const own = addressKey(st.account().emailAddress)
  const held: JsonObj[] = []
  const asked: JsonObj[] = []
  for (const row of st.calendars.values()) {
    const cal = calendarOr404(st, row.id)
    if (cal?.listed !== true) {
      const gone = tagged({ kind: 'calendar#calendarListEntry', id: row.id, deleted: true })
      if (deleted && row.listings.has(own)) asked.push(gone)
      continue
    }
    const entry = entryOf(cal)
    held.push(entry)
    const shown = hidden || cal.settings.hidden !== true
    if (shown && ROLES.indexOf(cal.accessRole) >= ROLES.indexOf(least)) asked.push(entry)
  }
  return ok(pageOf('calendar#calendarList', query, held, asked))
}

// The calendar of the asker's list a path names.
function listedIn(ctx: GwsCtx): SeenCalendar {
  const cal = calendarIn(ctx)
  if (!cal.listed) throw notFound()
  return cal
}

export function getEntry(ctx: GwsCtx): Reply {
  return ok(entryOf(listedIn(ctx)))
}

function setEntry(ctx: GwsCtx, id: string, listed: boolean, settings: JsonObj): void {
  const key = addressKey(ctx.db.account().emailAddress)
  ctx.db.calendars.get(id)?.listings.set(key, { listed, settings })
}

// What a write leaves of a calendar's settings in a list.
function settingsLeft(body: JsonObj, held: JsonObj): JsonObj {
  const sent = Object.entries(asSent(body, SETTINGS)).filter(([name]) => name in SETTINGS)
  const next: Record<string, JsonValue> = { ...held }
  for (const [name, value] of sent) {
    if (value === null) Reflect.deleteProperty(next, name)
    else next[name] = name === 'defaultReminders' ? readBells(value) : value
  }
  const color = asStr(next.colorId)
  if (color !== undefined && CALENDAR_COLORS[Number(color) - 1] === undefined) {
    throw invalid('Invalid color.')
  }
  return next
}

export function writeEntry(ctx: GwsCtx, replace: boolean): Reply {
  const cal = listedIn(ctx)
  // A list that says nothing of it takes `hidden` from the calendar's row.
  const settings = settingsLeft(asObj(ctx.json()), replace ? { hidden: false } : cal.settings)
  setEntry(ctx, cal.id, true, settings)
  return getEntry(ctx)
}

export function insertEntry(ctx: GwsCtx): Reply {
  const body = asObj(ctx.json())
  const id = asStr(body.id)
  if (id === undefined) {
    throw required(Object.keys(body).length === 0 ? 'Missing resource.' : 'Missing calendar id.')
  }
  const named = { ...ctx, params: { calendarId: id } }
  const cal = calendarIn(named)
  setEntry(ctx, cal.id, true, settingsLeft(body, cal.settings))
  return getEntry(named)
}

export function deleteEntry(ctx: GwsCtx): Reply {
  const cal = listedIn(ctx)
  if (cal.primary === true) throw invalid('Invalid Value')
  setEntry(ctx, cal.id, false, cal.settings)
  return noContent()
}
