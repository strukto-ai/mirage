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

import type { GwsState } from '../store/state.ts'
import { addressKey, domainOf, mailboxKey } from '../store/mailbox.ts'
import type { CalendarEntry, CalendarRule } from '../store/types.ts'
import type { JsonObj } from '../wire/json.ts'
import type { GwsCtx } from '../wire/route.ts'
import { Refused, notFound } from './request.ts'

/** Calendar's access roles, the least first. */
export const ROLES = ['freeBusyReader', 'reader', 'writerWithoutPrivateAccess', 'writer', 'owner']

/** What a sharing rule is for. */
export const SCOPES = ['default', 'domain', 'group', 'user']

// How the id of a calendar that is nobody's own ends.
const GOOGLES = '.calendar.google.com'

/** A calendar as one person sees it. */
export interface SeenCalendar extends CalendarEntry {
  /** The person's role on it. */
  accessRole: string
  /** The address of whose it is, its own where nobody here has it. */
  holder: string
  /** Whether the person's list has it. */
  listed: boolean
  /** What the person set on it in their list. */
  settings: JsonObj
}

/** Whether two addresses are one person's. */
export function same(a: string, b: string): boolean {
  return addressKey(a) === addressKey(b)
}

/** A calendar as somebody just made it: theirs, shared with nobody and in no list. */
export function newCalendar(
  one: Pick<CalendarEntry, 'id' | 'summary' | 'timeZone'> & Partial<CalendarEntry>,
): CalendarEntry {
  return { accessRole: 'owner', rules: new Map(), listings: new Map(), ...one }
}

/** Whether a calendar is somebody's own, and none they made. */
export function isPersonal({ id }: Pick<CalendarEntry, 'id'>): boolean {
  return id.includes('@') && !id.endsWith(GOOGLES)
}

// Whether a calendar is the world's own account's, in the role its row gives.
function isOwnAccounts(st: GwsState, cal: CalendarEntry): boolean {
  return cal.owner === undefined && !st.mailboxes.has(mailboxKey(cal.id))
}

/** Whose a calendar is, itself where nobody here has it. */
export function holderOf(st: GwsState, cal: CalendarEntry): string {
  if (isOwnAccounts(st, cal) && !['freeBusyReader', 'reader'].includes(cal.accessRole)) {
    return st.defaultAccount().emailAddress
  }
  return cal.owner ?? cal.id
}

export function ruleId({ scope, value }: Pick<CalendarRule, 'scope' | 'value'>): string {
  return scope === 'default' ? scope : `${scope}:${value.toLowerCase()}`
}

/** A calendar's sharing rules by id: its own address and whose it is, then the ones made. */
export function rulesOf(st: GwsState, cal: CalendarEntry): Map<string, CalendarRule> {
  const rules = [{ scope: 'user', value: cal.id, role: 'owner' }]
  if (cal.owner !== undefined) rules.push({ scope: 'user', value: cal.owner, role: 'owner' })
  else if (isOwnAccounts(st, cal) && !same(cal.id, st.defaultAccount().emailAddress)) {
    rules.push({ scope: 'user', value: st.defaultAccount().emailAddress, role: cal.accessRole })
  }
  return new Map([...rules, ...cal.rules.values()].map((rule) => [ruleId(rule), rule]))
}

// The row an id names, an address however it is capitalized.
export function calendarRow(st: GwsState, id: string): CalendarEntry | undefined {
  return st.calendars.get(id) ?? [...st.calendars.values()].find((cal) => same(cal.id, id))
}

/** A calendar as the asker sees it, null where they may not. */
export function calendarOr404(st: GwsState, id: string): SeenCalendar | null {
  const viewer = st.account().emailAddress
  const cal = calendarRow(st, id === 'primary' ? viewer : id)
  if (cal === undefined) return null
  const mine = [...rulesOf(st, cal).values()].filter(
    ({ scope, value }) =>
      scope === 'default' ||
      (scope === 'user' && same(value, viewer)) ||
      (scope === 'domain' && value.toLowerCase() === domainOf(viewer)),
  )
  const accessRole = ROLES[Math.max(...mine.map(({ role }) => ROLES.indexOf(role)))]
  if (accessRole === undefined) return null
  const { hidden, primary: _, ...row } = cal
  const listing = cal.listings.get(addressKey(viewer))
  const ownAccount = same(viewer, st.defaultAccount().emailAddress)
  return {
    ...row,
    accessRole,
    holder: holderOf(st, cal),
    ...(isPersonal(cal) && same(cal.id, viewer) ? { primary: true } : {}),
    listed: listing?.listed ?? mine.some(({ scope, role }) => scope === 'user' && role !== 'none'),
    settings: { ...(ownAccount && hidden === true ? { hidden } : {}), ...listing?.settings },
  }
}

export function calendarIn(ctx: GwsCtx): SeenCalendar {
  const cal = calendarOr404(ctx.db, ctx.params.calendarId ?? '')
  if (cal === null) throw notFound()
  return cal
}

/** The row behind a calendar the asker owns, or the refusal of one they do not. */
export function ownRow(ctx: GwsCtx): CalendarEntry {
  const cal = calendarIn(ctx)
  if (cal.accessRole !== 'owner') throw needsRole('owner')
  return ctx.db.calendars.get(cal.id) ?? cal
}

export function needsRole(role: string): Refused {
  return new Refused(
    403,
    'requiredAccessLevel',
    `You need to have ${role} access to this calendar.`,
    { domain: 'calendar' },
  )
}
