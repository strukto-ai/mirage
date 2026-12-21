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

import type { Ctx, JsonValue, Reply } from '../../engine/index.ts'

export type Json = Record<string, JsonValue>

export class QueryError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export class ConflictError extends Error {
  constructor(message = 'Name already exists') {
    super(message)
  }
}

export function badRequest(err: QueryError): Reply {
  return { status: 400, body: { error: { code: err.code, message: err.message } } }
}

export function selected(raw: string | null): string[] | null {
  if (raw === null || raw.trim() === '') return null
  const fields = raw
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f !== '')
  return fields.length === 0 ? null : fields
}

export function expandedVersions(raw: string | null): boolean {
  if (raw === null || raw.trim() === '') return false
  const names = raw
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f !== '')
  for (const name of names) {
    if (name !== 'versions') {
      throw new QueryError('invalidRequest', `Unsupported $expand value '${name}'.`)
    }
  }
  return names.includes('versions')
}

export interface Order {
  field: 'name' | 'lastModifiedDateTime' | 'size'
  desc: boolean
}

const ORDER_RE = /^(name|lastModifiedDateTime|size)(?:\s+([aA][sS][cC]|[dD][eE][sS][cC]))?$/

export function parseOrderBy(raw: string | null): Order | null {
  if (raw === null || raw.trim() === '') return null
  const hit = ORDER_RE.exec(raw.trim())
  if (hit === null) {
    throw new QueryError('invalidRequest', `Unsupported $orderby value '${raw}'.`)
  }
  return {
    field: hit[1] as Order['field'],
    desc: (hit[2] ?? '').toLowerCase() === 'desc',
  }
}

export function parseTop(raw: string | null): number | null {
  if (raw === null) return null
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new QueryError('invalidRequest', `Invalid $top value '${raw}'.`)
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new QueryError('invalidRequest', `Invalid $top value '${raw}'.`)
  }
  return n
}

export function parseSkipToken(raw: string | null): number {
  if (raw === null) return 0
  const hit = /^skip:(\d+)$/.exec(raw)
  if (hit === null) {
    throw new QueryError('invalidRequest', `Invalid $skiptoken value '${raw}'.`)
  }
  const n = Number(hit[1])
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new QueryError('invalidRequest', `Invalid $skiptoken value '${raw}'.`)
  }
  return n
}

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/i

interface IsoInstant {
  sec: bigint
  // Fractional second digits with trailing zeros stripped; lexicographical order
  // equals exact numeric fractional order for arbitrary digit counts.
  frac: string
}

function isoInstant(value: string): IsoInstant | null {
  const m = ISO_RE.exec(value.trim())
  if (m === null) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = Number(m[6])
  const frac = (m[7] ?? '').replace(/0+$/, '')
  const tz = m[8] ?? 'Z'
  // Use setUTCFullYear instead of Date.UTC so years 0000-0099 are not remapped to 1900-1999.
  const check = new Date(0)
  check.setUTCFullYear(year, month - 1, day)
  check.setUTCHours(hour, minute, second, 0)
  const ms = check.getTime()
  if (
    Number.isNaN(ms) ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null
  }
  let offsetMinutes = 0
  if (tz.toUpperCase() !== 'Z') {
    const sign = tz[0] === '-' ? -1 : 1
    const digits = tz.slice(1).replace(':', '')
    const offH = Number(digits.slice(0, 2))
    const offM = Number(digits.slice(2, 4))
    if (offH > 23 || offM > 59) return null
    offsetMinutes = sign * (offH * 60 + offM)
  }
  const sec = BigInt(Math.trunc(ms / 1000)) - BigInt(offsetMinutes) * 60n
  return { sec, frac }
}

export function compareIsoTime(a: string, b: string, desc = false): number {
  const ia = isoInstant(a)
  const ib = isoInstant(b)
  if (ia !== null && ib !== null) {
    let cmp: number
    if (ia.sec !== ib.sec) cmp = ia.sec < ib.sec ? -1 : 1
    else cmp = ia.frac < ib.frac ? -1 : ia.frac > ib.frac ? 1 : 0
    return desc ? -cmp : cmp
  }
  // Keep invalid timestamps after valid ones in both ascending and descending order.
  if (ia !== null) return -1
  if (ib !== null) return 1
  const cmp = a < b ? -1 : a > b ? 1 : 0
  return desc ? -cmp : cmp
}

export function pick(item: Json, fields: string[] | null, extra: readonly string[] = []): Json {
  if (fields === null) return item
  const keep = new Set([...fields, ...extra])
  return Object.fromEntries(Object.entries(item).filter(([key]) => keep.has(key)))
}

// Normalize `_run` and `_tenant` on generated continuation links against the
// resolved request context (`ctx.run`, `ctx.tenant`) so header-vs-query
// precedence never produces links that drift to a different run or tenant.
export function canonicalLinkParams(ctx: Ctx): URLSearchParams {
  const params = new URLSearchParams(ctx.query)
  if (ctx.runPrefix !== '') {
    params.delete('_run')
  } else if (ctx.run !== 'default') {
    params.set('_run', ctx.run)
  } else {
    params.delete('_run')
  }
  // Always emit the resolved `_tenant`, including `default`, so following a
  // link with an `Authorization: Bearer` header never drifts back to the
  // bearer-named tenant when `default` was explicitly selected.
  params.set('_tenant', ctx.tenant)
  return params
}

export function nextLink(ctx: Ctx, baseUrl: string, nextOffset: number): string {
  const params = canonicalLinkParams(ctx)
  params.set('$skiptoken', `skip:${String(nextOffset)}`)
  return `${baseUrl}${ctx.url.pathname}?${params.toString()}`
}

export function pageSlice(
  ctx: Ctx,
  baseUrl: string,
  items: Json[],
  total: number,
  offset: number,
  top: number | null,
  fields: string[] | null,
  extra: readonly string[] = [],
): Reply {
  const body: Json = { value: items.map((item) => pick(item, fields, extra)) }
  if (top !== null && offset + top < total) {
    body['@odata.nextLink'] = nextLink(ctx, baseUrl, offset + top)
  }
  return { status: 200, body }
}

export function paginate(
  ctx: Ctx,
  baseUrl: string,
  items: Json[],
  fields: string[] | null,
  extra: readonly string[] = [],
): Reply {
  const top = parseTop(ctx.query.get('$top'))
  const offset = parseSkipToken(ctx.query.get('$skiptoken'))
  const end = top === null ? items.length : offset + top
  return pageSlice(ctx, baseUrl, items.slice(offset, end), items.length, offset, top, fields, extra)
}
