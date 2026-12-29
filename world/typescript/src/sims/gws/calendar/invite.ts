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

import { ARRIVED, dateHeader, mailboxOf } from '../gmail/deliver.ts'
import { addMessage } from '../gmail/message.ts'
import { addressKey } from '../store/mailbox.ts'
import { nameOf } from '../store/state.ts'
import type { GwsState } from '../store/state.ts'
import type { CalendarEntry, CalendarEvent, EventTime } from '../store/types.ts'
import { asObj, asObjArr, asStr } from '../wire/json.ts'
import { calendarRow, holderOf, isPersonal, same } from './access.ts'
import { sequenceOf } from './event.ts'
import { guestNamed, isInvited } from './guests.ts'
import { isSeries } from './recurrence.ts'
import { flagIn } from './request.ts'
import { organizerOf, seenBy, uidOf } from './resource.ts'
import { eventEndMs, eventStartMs, renderIn, slotMs } from './zone.ts'

const DAY_MS = 86_400_000
// An answer's subject, and what its mail says of it.
const ANSWERS: Record<string, [string, string]> = {
  accepted: ['Accepted', 'has accepted this invitation'],
  declined: ['Declined', 'has declined this invitation'],
  tentative: ['Tentatively Accepted', 'has replied "Maybe" to this invitation'],
}

function dayIn(at: number, timeZone: string): string {
  const day = { timeZone, weekday: 'short', month: 'short', day: 'numeric' } as const
  return new Date(at).toLocaleDateString('en-US', day).replace(',', '')
}

function clockIn(at: number, timeZone: string): string {
  const clock = { timeZone, hour: 'numeric', minute: '2-digit' } as const
  return new Date(at)
    .toLocaleTimeString('en-US', clock)
    .replace(':00', '')
    .replace(/\s/, '')
    .toLowerCase()
}

/** When an event is, as Calendar's mail says it to a reader in `zone`. */
function whenOf({ start, end }: CalendarEvent, zone: string): string {
  const allDay = start.date !== undefined
  const tz = allDay ? 'UTC' : zone
  const from = slotMs(start, tz) ?? 0
  // A whole day may be sent as one that ends where it starts.
  const to = Math.max(from, (slotMs(end, tz) ?? from) - (allDay ? DAY_MS : 0))
  const year = new Date(to).toLocaleDateString('en-US', { timeZone: tz, year: 'numeric' })
  const [first, last] = [dayIn(from, tz), dayIn(to, tz)]
  if (allDay) return first === last ? `${first}, ${year}` : `${first} - ${last}, ${year}`
  const named = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' })
  const name = named.formatToParts(from).find(({ type }) => type === 'timeZoneName')?.value ?? tz
  const [opens, closes] = [clockIn(from, tz), clockIn(to, tz)]
  return first === last
    ? `${first}, ${year} ${opens} - ${closes} (${name})`
    : `${first} ${opens} - ${last}, ${year} ${closes} (${name})`
}

// A time of an event, in UTC but for a `zone` it repeats in.
function icsTime(slot: EventTime, name: string, zone = 'UTC'): string {
  if (slot.date !== undefined) return `${name};VALUE=DATE:${slot.date.replaceAll('-', '')}`
  const at = renderIn(slotMs(slot, zone) ?? 0, zone)
    .slice(0, 19)
    .replace(/[-:]/g, '')
  return zone === 'UTC' ? `${name}:${at}Z` : `${name};TZID=${zone}:${at}`
}

function icsText(text: string): string {
  return text.replace(/[\\;,]/g, '\\$&').replace(/\r\n?|\n/g, '\\n')
}

// A name as a parameter, which has no way to write a quote.
function icsName(name: string): string {
  return /^[\w .-]+$/.test(name) ? name : `"${name.replace(/["\r\n]/g, "'")}"`
}

// The invitation as other calendar programs read one.
function icsOf(
  ev: CalendarEvent,
  method: string,
  organizer: [string, string],
  calendarTz: string,
): string {
  const zone = isSeries(ev) ? (ev.start.timeZone ?? calendarTz) : 'UTC'
  const originalStart = ev.details.originalStartTime
  const guests = asObjArr(ev.attendees).map((guest) => {
    const answer = asStr(guest.responseStatus) ?? 'needsAction'
    const state = answer === 'needsAction' ? 'NEEDS-ACTION' : answer.toUpperCase()
    return `ATTENDEE;PARTSTAT=${state}:mailto:${asStr(guest.email) ?? ''}`
  })
  const text = { DESCRIPTION: ev.description, LOCATION: ev.location, SUMMARY: ev.summary }
  return [
    'BEGIN:VCALENDAR',
    'PRODID:-//Google Inc//Google Calendar 70.9054//EN',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    icsTime(ev.start, 'DTSTART', zone),
    icsTime(ev.end, 'DTEND', zone),
    icsTime({ dateTime: ev.updated }, 'DTSTAMP'),
    ...(isSeries(ev) ? (ev.details.recurrence as string[]) : []),
    ...(originalStart === undefined ? [] : [icsTime(asObj(originalStart), 'RECURRENCE-ID')]),
    `ORGANIZER;CN=${icsName(organizer[0])}:mailto:${organizer[1]}`,
    `UID:${icsText(uidOf(ev))}`,
    ...guests,
    ...Object.entries(text).map(([name, value]) => `${name}:${icsText(value ?? '')}`),
    `SEQUENCE:${String(sequenceOf(ev))}`,
    `STATUS:${ev.status.toUpperCase()}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')
}

// What a mail about a change names, as Calendar calls it and in its order.
function changesIn(was: CalendarEvent, is: CalendarEvent): string[] {
  // Live, the same time said in another zone is no change; of a series it moves later days.
  const time = (ev: CalendarEvent): unknown[] => [
    eventStartMs(ev, 'UTC'),
    eventEndMs(ev, 'UTC'),
    ev.start.date === undefined,
    ev.details.recurrence,
    isSeries(ev) ? ev.start.timeZone : undefined,
  ]
  return [
    ...(was.summary === is.summary ? [] : ['title']),
    ...(isDeepStrictEqual(time(was), time(is)) ? [] : ['time']),
    ...(was.location === is.location ? [] : ['location']),
    ...(was.description === is.description ? [] : ['description']),
  ]
}

// One mail of Calendar's about an event, from the asker, to an address if its mailbox is here.
function mailTo(
  st: GwsState,
  cal: CalendarEntry,
  about: CalendarEvent,
  address: string,
  kind: string,
  method: string,
  said = '',
): void {
  const box = st.mailboxOf(address)
  if (box === undefined || box === st.mailboxOf(st.account().emailAddress)) return
  const { emailAddress, displayName } = st.account()
  // A guest reads who else is asked where their own calendar would show it.
  const ev = method === 'REPLY' ? about : seenBy(address, cal, about)
  const from = mailboxOf(st.account())
  // The reader's zone; live, one whose calendar is in UTC reads that of who writes.
  const [reads, writes] = [address, emailAddress].map((one) => calendarRow(st, one)?.timeZone)
  const when = whenOf(ev, reads !== undefined && reads !== 'UTC' ? reads : (writes ?? cal.timeZone))
  const title = (ev.summary ?? '(No title)').replace(/\s+/g, ' ')
  const at = st.nowMs()
  const headers = Object.entries({
    'Delivered-To': address.toLowerCase(),
    'Reply-To': from,
    Sender: 'Google Calendar <calendar-notification@google.com>',
    'Message-ID': `<calendar-${String(st.next('invitation'))}@google.com>`,
    Date: dateHeader(at),
    Subject: `${kind}: ${title} @ ${when} (${address})`,
    From: from,
    [guestNamed(ev, address)?.optional === true ? 'Cc' : 'To']: address,
  }).map(([name, value]) => ({ name, value }))
  const organizer = organizerOf(cal, ev)
  const email = asStr(organizer.email) ?? cal.id
  const name = asStr(organizer.displayName) ?? (email === emailAddress ? displayName : email)
  const guests = asObjArr(ev.attendees).map(
    (guest) => `${asStr(guest.email) ?? ''}${guest.optional === true ? ' - optional' : ''}`,
  )
  const bodyText = [
    said,
    `${title}\n${when}`,
    ev.location === undefined ? '' : `Location\n${ev.location}`,
    ev.description ?? '',
    // Live, an event on a calendar somebody made names none.
    isPersonal({ id: email }) ? `Organizer\n${name}\n${email}` : '',
    guests.length === 0 ? '' : `Guests\n${guests.join('\n')}`,
  ]
    .filter((part) => part !== '')
    .join('\n\n')
  const data = Buffer.from(icsOf(ev, method, [name, email], cal.timeZone))
  const attachments = [{ filename: 'invite.ics', mimeType: 'application/ics', data }]
  const labels = [...ARRIVED, 'CATEGORY_PERSONAL']
  addMessage(st, { headers, bodyText, attachments }, labels, undefined, at, box)
}

/** Mails the people an event's write is about, where the write asks for it. */
export function notify(
  st: GwsState,
  cal: CalendarEntry,
  was: CalendarEvent | undefined,
  is: CalendarEvent,
  query: URLSearchParams,
): void {
  const flag = flagIn(query, 'sendNotifications') ? 'all' : 'none'
  if ((query.get('sendUpdates') ?? flag) !== 'all') return
  if (isInvited(cal, is)) {
    const { responseStatus, comment } = guestNamed(is, cal.id) ?? {}
    const answer = ANSWERS[asStr(responseStatus) ?? '']
    if (answer === undefined || responseStatus === guestNamed(was, cal.id)?.responseStatus) return
    const organizer = asStr(organizerOf(cal, is).email) ?? ''
    const row = calendarRow(st, organizer)
    const [kind, said] = answer
    const note = comment ? ` with a note: "${asStr(comment) ?? ''}"` : '.'
    const to = row === undefined ? organizer : holderOf(st, row)
    // Another may answer on their calendar for them.
    const asker = st.account()
    const who = same(asker.emailAddress, cal.id) ? asker.displayName : nameOf(cal.id)
    mailTo(st, cal, is, to, kind, 'REPLY', `${who} ${said}${note}`)
    return
  }
  const guests = [...asObjArr(was?.attendees), ...asObjArr(is.attendees)]
  const asked = new Map(guests.map(({ email }) => [addressKey(asStr(email) ?? ''), email]))
  for (const email of asked.values()) {
    const address = asStr(email) ?? ''
    if (is.status !== 'cancelled' && guestNamed(is, address) !== undefined) {
      if (was === undefined || guestNamed(was, address) === undefined) {
        mailTo(st, cal, is, address, 'Invitation', 'REQUEST')
      } else {
        // Live, no other change is worth a mail, a longer guest list among them.
        const changes = changesIn(was, is)
        if (changes.length === 0) continue
        const said = `This event has been updated\nChanged: ${changes.join(', ')}`
        mailTo(st, cal, is, address, 'Updated invitation', 'REQUEST', said)
      }
    } else if (was?.status !== 'cancelled') {
      const said = 'This event has been canceled and removed from your calendar.'
      mailTo(st, cal, { ...is, status: 'cancelled' }, address, 'Canceled event', 'CANCEL', said)
    }
  }
}
