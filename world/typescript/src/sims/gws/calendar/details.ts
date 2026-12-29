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
import { isDeepStrictEqual } from 'node:util'

import type { JsonValue } from '../../../engine/index.ts'
import type { CalendarEvent } from '../store/types.ts'
import { asObj, asObjArr, asStr, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { instanceOf } from './recurrence.ts'
import { Refused, badRequest, flagIn, invalid, required, wholeIn } from './request.ts'

export const EVENT_TYPES = [
  'birthday',
  'default',
  'focusTime',
  'fromGmail',
  'outOfOffice',
  'workingLocation',
]
export type Kind = 'flag' | 'list' | 'object' | 'text' | 'whole'
// The fields kept in an event's details, by the kind of value each takes.
const DETAILS: Record<string, Kind> = {
  anyoneCanAddSelf: 'flag',
  attachments: 'list',
  birthdayProperties: 'object',
  colorId: 'text',
  conferenceData: 'object',
  eventType: 'text',
  extendedProperties: 'object',
  focusTimeProperties: 'object',
  guestsCanInviteOthers: 'flag',
  guestsCanModify: 'flag',
  guestsCanSeeOtherGuests: 'flag',
  iCalUID: 'text',
  outOfOfficeProperties: 'object',
  recurrence: 'list',
  reminders: 'object',
  sequence: 'whole',
  source: 'object',
  transparency: 'text',
  visibility: 'text',
  workingLocationProperties: 'object',
}
// Calendar alone makes an event from an email.
const WRITTEN_TYPES = EVENT_TYPES.filter((type) => type !== 'fromGmail')
const CHOICES = {
  transparency: ['opaque', 'transparent'],
  visibility: ['default', 'public', 'private', 'confidential'],
}
const ANSWERS = ['needsAction', 'declined', 'tentative', 'accepted']
const MOST_COLORS = 11
const MOST_ATTACHMENTS = 25
const MOST_REMINDERS = 5
const MOST_MINUTES = 40_320
// What an event has without saying so, which Calendar does not say either.
const UNSAID: JsonObj = {
  anyoneCanAddSelf: false,
  colorId: '0',
  guestsCanInviteOthers: true,
  guestsCanModify: false,
  guestsCanSeeOtherGuests: true,
  recurrence: [],
  transparency: 'opaque',
  visibility: 'default',
}
// The events only a primary calendar takes, and how another refuses them.
const PRIMARY_TYPES: Record<string, [string, string]> = {
  birthday: [
    'eventTypeRestriction',
    "'birthday' event type can only be created on a primary calendar.",
  ],
  focusTime: [
    'malformedFocusTimeEvent',
    'A focus time event can only be created on a primary calendar.',
  ],
  outOfOffice: [
    'malformedOutOfOfficeEvent',
    'An out of office event can only be created on a primary calendar.',
  ],
}

/**
 * What a patch leaves of a field: an object keeps the keys the patch does not
 * name and loses the ones it sets to null; a list or a value is replaced.
 */
export function patched(held: JsonValue | undefined, sent: JsonValue): JsonValue {
  if (!isObj(sent)) return sent
  const kept = new Map(Object.entries(asObj(held)))
  for (const [key, value] of Object.entries(sent)) {
    if (value === null) kept.delete(key)
    else kept.set(key, patched(kept.get(key), value))
  }
  return Object.fromEntries(kept)
}

function isOf(kind: Kind, value: JsonValue): boolean {
  if (kind === 'list') return Array.isArray(value)
  return kind !== 'object' || isObj(value)
}

/** A whole number a body sends, which may be text. */
function wholeOf(value: JsonValue, location: string): number {
  const one = typeof value === 'object' ? textOf(value) : value
  const whole = Number(one)
  if (one !== '' && Number.isInteger(whole)) return whole
  const said = String(one ?? JSON.stringify(value))
  throw new Refused(400, 'invalid', `Invalid value for Integer: ${said}`, {
    locationType: 'other',
    location,
  })
}

// Text as Calendar makes it of another value; an object makes none.
function textOf(value: JsonValue): JsonValue | undefined {
  const one = Array.isArray(value) ? value.at(-1) : value
  return one === undefined || isObj(one) || Array.isArray(one) ? undefined : String(one)
}

const EVENT_KINDS: Record<string, Kind> = {
  ...DETAILS,
  description: 'text',
  id: 'text',
  location: 'text',
  summary: 'text',
}

/** A body as Calendar reads it: a value of the wrong kind is made to fit, or left out. */
export function asSent(body: JsonObj, kinds = EVENT_KINDS): JsonObj {
  const out: JsonObj = {}
  for (const [name, value] of Object.entries(body)) {
    const kind = Object.hasOwn(kinds, name) ? kinds[name] : undefined
    let read: JsonValue | undefined = value
    if (value !== null && kind !== undefined) {
      if (kind === 'text' || kind === 'flag') read = textOf(value)
      else if (kind === 'whole') read = wholeOf(value, name)
      else if (!isOf(kind, value)) read = undefined
      if (kind === 'flag' && read !== undefined) read = String(read).toLowerCase() === 'true'
    }
    if (read !== undefined) out[name] = read
  }
  if (isObj(out.extendedProperties)) {
    out.extendedProperties = Object.fromEntries(
      Object.entries(out.extendedProperties).map(([scope, held]) => [scope, textsIn(held)]),
    )
  }
  return out
}

function textsIn(held: JsonValue): JsonValue {
  if (!isObj(held)) return held
  const texts = Object.entries(held).map(([name, value]): [string, JsonValue] => [
    name,
    value === null ? null : (textOf(value) ?? null),
  ])
  return Object.fromEntries(texts)
}

function checkKinds(sent: JsonObj): void {
  for (const [name, value] of Object.entries(sent)) {
    if (value !== null && !isOf(DETAILS[name] ?? 'text', value)) throw badRequest()
  }
}

function checkChoices(body: JsonObj, choices: Record<string, string[]>): void {
  for (const [name, allowed] of Object.entries(choices)) {
    const value = body[name] ?? null
    if (value !== null && !allowed.includes(asStr(value) ?? '')) throw badRequest()
  }
}

/** Reminders one by one as Calendar keeps them, each once. */
export function readBells(sent: JsonValue | undefined): JsonObj[] {
  const bells = new Map<string, JsonObj>()
  for (const { method = null, minutes = null } of asObjArr(sent)) {
    if (method === null) throw required('Missing override reminder method.')
    if (minutes === null) throw required('Missing override reminder minutes.')
    const whole = wholeOf(minutes, 'reminders.overrides.minutes')
    if (!['email', 'popup', 'sms'].includes(asStr(method) ?? '')) throw badRequest()
    // Calendar stopped sending text messages and drops what asks for one.
    if (method === 'sms') continue
    const kept = Math.min(Math.max(whole, 0), MOST_MINUTES)
    bells.set(`${String(method)} ${String(kept)}`, { method, minutes: kept })
  }
  return [...bells.values()]
}

/** Reminders of an event. One that says nothing of the defaults uses them. */
function readReminders({ useDefault, overrides }: JsonObj): JsonObj {
  if ((overrides ?? null) !== null && !Array.isArray(overrides)) throw badRequest()
  const bells = readBells(overrides)
  const defaults = useDefault !== false
  if (defaults && bells.length > 0) {
    throw new Refused(
      400,
      'cannotUseDefaultRemindersAndSpecifyOverride',
      'Cannot specify both default reminders and overrides at the same time.',
      { domain: 'calendar' },
    )
  }
  if (bells.length > MOST_REMINDERS) {
    throw new Refused(
      400,
      'eventRemindersCountExceedsLimit',
      'The event exceeds the allowed maximum number of reminders.',
      { domain: 'calendar' },
    )
  }
  return { useDefault: defaults, ...(bells.length > 0 ? { overrides: bells } : {}) }
}

function checkGuests(attendees: JsonValue): void {
  if (!Array.isArray(attendees)) throw badRequest()
  for (const guest of attendees) {
    if (!/^[^\s@]+@[^\s@]+$/.test(asStr(asObj(guest).email) ?? '')) {
      throw invalid('Invalid attendee email.')
    }
    checkChoices(asObj(guest), { responseStatus: ANSWERS })
  }
}

// The meeting a createRequest makes, at once. Asking again with the same
// request id makes no other.
function meetFrom(requestId: string, request: JsonObj, held: JsonObj, salt: string): JsonObj {
  if (asObj(held.createRequest).requestId === requestId) return held
  const { type = 'hangoutsMeet' } = asObj(request.conferenceSolutionKey)
  if (type !== 'hangoutsMeet') throw badRequest()
  const digest = createHash('sha256').update(`${requestId} ${salt}`).digest()
  const letters = [...digest].map((byte) => String.fromCharCode(97 + (byte % 26))).join('')
  const code = [letters.slice(0, 3), letters.slice(3, 7), letters.slice(7, 10)].join('-')
  const label = `meet.google.com/${code}`
  return {
    createRequest: {
      requestId,
      conferenceSolutionKey: { type },
      status: { statusCode: 'success' },
    },
    entryPoints: [{ entryPointType: 'video', uri: `https://${label}`, label }],
    conferenceSolution: { key: { type }, name: 'Google Meet' },
    conferenceId: code,
  }
}

// The fields a body sets beside an event's text and times.
function sentDetails(body: JsonObj, eventType: string[]): JsonObj {
  const sent = Object.fromEntries(
    Object.entries(body).filter(([name]) => Object.hasOwn(DETAILS, name)),
  )
  checkKinds(sent)
  checkChoices(sent, { ...CHOICES, eventType })
  if ((body.attendees ?? null) !== null) checkGuests(body.attendees ?? null)
  const color = asStr(sent.colorId) ?? '0'
  if (!/^\d+$/.test(color) || Number(color) > MOST_COLORS) throw invalid('Invalid color id value.')
  const url = asStr(asObj(sent.source).url)
  if (url !== undefined && !/^https?:\/\//.test(url)) throw invalid(`Invalid source url: ${url}.`)
  return sent
}

/** The details of a seeded event, which may come from an email. */
export function seededDetails(body: JsonObj): JsonObj {
  const sent = sentDetails(body, EVENT_TYPES)
  if (isObj(sent.reminders)) sent.reminders = readReminders(sent.reminders)
  return sent
}

/**
 * The details a write leaves an event with.
 *
 * @param body the event as sent.
 * @param query what the caller says it supports.
 * @param held the event as it is, undefined for a new one.
 * @param replace whether what the body does not name goes.
 * @param where the calendar it is on and whether it leaves an all-day event.
 * @param salt what sets this write apart, for the meeting it may make.
 */
export function writtenDetails(
  body: JsonObj,
  query: URLSearchParams,
  held: CalendarEvent | undefined,
  replace: boolean,
  where: { primary: boolean; allDay: boolean },
  salt: string,
): JsonObj {
  const was = held?.details ?? {}
  const sent = sentDetails(body, WRITTEN_TYPES)
  if (held !== undefined && (sent.eventType ?? null) !== null) {
    if (sent.eventType !== (was.eventType ?? 'default')) {
      throw new Refused(400, 'eventTypeRestriction', 'Event type cannot be changed.', {
        domain: 'calendar',
      })
    }
  }
  const refused = PRIMARY_TYPES[asStr(sent.eventType) ?? '']
  if (held === undefined && refused !== undefined && !where.primary) {
    throw new Refused(400, ...refused, { domain: 'calendar' })
  }
  const fixed =
    held === undefined
      ? []
      : ['creator', 'eventType', 'iCalUID', 'organizer', 'originalStartTime', 'recurringEventId']
  // A caller that does not say it knows of these neither sets nor clears them.
  if (wholeIn(query, 'conferenceDataVersion', 0, 1) !== 1) fixed.push('conferenceData')
  if (!flagIn(query, 'supportsAttachments')) fixed.push('attachments')
  const next = asObj(patched(replace ? {} : was, sent))
  for (const name of fixed) {
    delete next[name]
    if (was[name] !== undefined) next[name] = was[name]
  }
  // An instance repeats nothing itself.
  if (held !== undefined && instanceOf(held) !== undefined) delete next.recurrence
  if (sent.reminders !== undefined) next.reminders = readReminders(asObj(next.reminders))
  // The default reminders are for events with a time, so an all-day one has none.
  if (where.allDay && asObj(next.reminders).useDefault !== false) {
    next.reminders = { useDefault: false }
  }
  if (!fixed.includes('attachments') && Array.isArray(sent.attachments)) {
    const files = asObjArr(sent.attachments).map((file) => {
      if (asStr(file.fileUrl) === undefined) throw required('Missing attachment URL.')
      return { iconLink: '', ...file }
    })
    // Live, the files past these are dropped without a word.
    next.attachments = files.slice(0, MOST_ATTACHMENTS)
  }
  const { createRequest } = asObj(sent.conferenceData)
  if (createRequest !== undefined && !fixed.includes('conferenceData')) {
    const meeting = asObj(was.conferenceData)
    const requestId = asStr(asObj(createRequest).requestId)
    if (requestId !== undefined) {
      next.conferenceData = meetFrom(requestId, asObj(createRequest), meeting, salt)
    } else if (was.conferenceData === undefined) delete next.conferenceData
    else next.conferenceData = meeting
  }
  for (const [name, value] of Object.entries(UNSAID)) {
    if (isDeepStrictEqual(next[name], value)) delete next[name]
  }
  return next
}
