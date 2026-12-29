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

import type { JsonValue, Reply } from '../../../engine/index.ts'
import { addressKey } from '../store/mailbox.ts'
import type { GwsState } from '../store/state.ts'
import type { CalendarEntry, CalendarRule } from '../store/types.ts'
import { asObj, asStr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { noContent, ok } from '../wire/reply.ts'
import type { GwsCtx } from '../wire/route.ts'
import { ROLES, SCOPES, calendarIn, holderOf, ownRow, ruleId, rulesOf, same } from './access.ts'
import {
  Refused,
  badRequest,
  flagIn,
  invalid,
  notFound,
  pageOf,
  required,
  tagged,
} from './request.ts'

function resourceOf(rule: CalendarRule): JsonObj {
  const { scope: type, value, role } = rule
  const scope = type === 'default' ? { type } : { type, value }
  return tagged({ kind: 'calendar#aclRule', id: ruleId(rule), scope, role })
}

function readable(ctx: GwsCtx): Map<string, CalendarRule> {
  const cal = calendarIn(ctx)
  if (ROLES.indexOf(cal.accessRole) < ROLES.indexOf('writerWithoutPrivateAccess')) {
    throw new Refused(403, 'forbidden', 'Forbidden')
  }
  return rulesOf(ctx.db, cal)
}

export function listRules(ctx: GwsCtx): Reply {
  const deleted = flagIn(ctx.query, 'showDeleted')
  const held = [...readable(ctx).values()]
  const asked = held.filter(({ role }) => deleted || role !== 'none')
  return ok(pageOf('calendar#acl', ctx.query, held.map(resourceOf), asked.map(resourceOf)))
}

function ruleIn(ctx: GwsCtx, rules: Map<string, CalendarRule>): CalendarRule {
  const rule = rules.get((ctx.params.ruleId ?? '').toLowerCase())
  if (rule === undefined) throw notFound()
  return rule
}

export function getRule(ctx: GwsCtx): Reply {
  return ok(resourceOf(ruleIn(ctx, readable(ctx))))
}

function roleIn(body: JsonObj): string {
  if ((body.role ?? null) === null) throw required('Missing role.')
  const role = asStr(body.role) ?? ''
  if (role !== 'none' && !ROLES.includes(role)) throw badRequest()
  return role
}

function scopeIn({
  type,
  value,
}: Record<string, JsonValue | undefined>): Omit<CalendarRule, 'role'> {
  if (type === undefined) throw required('Missing scope type.')
  const [scope, named] = [asStr(type) ?? '', (asStr(value) ?? '').toLowerCase()]
  if (!SCOPES.includes(scope)) throw badRequest()
  const isNamed = scope === 'domain' ? named !== '' : named.includes('@')
  if (scope !== 'default' && !isNamed) throw invalid('Invalid scope value.')
  return { scope, value: scope === 'default' ? '' : named }
}

// A calendar shared with a person comes into their list, and leaves it with the rule.
function relist(cal: CalendarEntry, { scope, value }: CalendarRule, listed: boolean): void {
  if (scope !== 'user') return
  const key = addressKey(value)
  cal.listings.set(key, { listed, settings: cal.listings.get(key)?.settings ?? {} })
}

// Nobody changes what they themselves may do, or takes a calendar from whose it is.
function refuseOwn(st: GwsState, cal: CalendarEntry, { scope, value }: CalendarRule): void {
  if (scope !== 'user') return
  if (same(value, st.account().emailAddress)) {
    throw new Refused(403, 'cannotChangeOwnAcl', 'Cannot change your own access level.', {
      domain: 'calendar',
    })
  }
  if ([cal.id, holderOf(st, cal)].some((address) => same(address, value))) {
    throw new Refused(
      403,
      'cannotModifyAclOfCalendarOwner',
      'Cannot modify the ACL entry of a calendar data owner.',
      { domain: 'calendar' },
    )
  }
}

function setRule(ctx: GwsCtx, cal: CalendarEntry, rule: CalendarRule): Reply {
  refuseOwn(ctx.db, cal, rule)
  cal.rules.set(ruleId(rule), rule)
  relist(cal, rule, rule.role !== 'none')
  return ok(resourceOf(rule))
}

export function insertRule(ctx: GwsCtx): Reply {
  const cal = ownRow(ctx)
  const body = asObj(ctx.json())
  return setRule(ctx, cal, { ...scopeIn(asObj(body.scope)), role: roleIn(body) })
}

export function changeRule(ctx: GwsCtx): Reply {
  const cal = ownRow(ctx)
  const held = ruleIn(ctx, rulesOf(ctx.db, cal))
  const body = asObj(ctx.json())
  if (
    body.scope !== undefined &&
    ruleId({ ...held, ...scopeIn(asObj(body.scope)) }) !== ruleId(held)
  ) {
    throw new Refused(403, 'invalidAclId', 'Provided acl id is invalid.', { domain: 'calendar' })
  }
  return setRule(ctx, cal, { ...held, role: roleIn({ role: held.role, ...body }) })
}

export function deleteRule(ctx: GwsCtx): Reply {
  const cal = ownRow(ctx)
  const rule = rulesOf(ctx.db, cal).get((ctx.params.ruleId ?? '').toLowerCase())
  if (rule === undefined) return noContent()
  refuseOwn(ctx.db, cal, rule)
  cal.rules.delete(ruleId(rule))
  relist(cal, rule, false)
  return noContent()
}
