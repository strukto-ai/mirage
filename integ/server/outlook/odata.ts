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

import type { JsonValue, Reply } from '../kit/typescript/index.ts'
import { DEFAULT_TOP, MAX_TOP } from './config.ts'

// The OData query options the mail routes read, and the refusals Graph sends
// for the ones they do not. A fake that silently ignored a `$filter` it could
// not read would answer the whole folder, and a client relying on the filter
// would never find out.

export class QueryError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export function badRequest(err: QueryError): Reply {
  return { status: 400, body: { error: { code: err.code, message: err.message } } }
}

export function notFound(): Reply {
  return {
    status: 404,
    body: {
      error: {
        code: 'ErrorItemNotFound',
        message: 'The specified object was not found in the store.',
      },
    },
  }
}

export type Json = Record<string, JsonValue>

// `$select=a,b`: the fields an item keeps beyond its id and etag, null for
// every field.
export function selected(raw: string | null): string[] | null {
  if (raw === null || raw.trim() === '') return null
  return raw
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f !== '')
}

// An item cut to `$select`, its own key order kept, as Graph answers it.
export function pick(item: Json, fields: string[] | null): Json {
  if (fields === null) return item
  const keep = new Set(['@odata.type', '@odata.etag', 'id', ...fields])
  return Object.fromEntries(Object.entries(item).filter(([key]) => keep.has(key)))
}

export function pageSize(raw: string | null): number {
  if (raw === null) return DEFAULT_TOP
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    throw new QueryError('BadRequest', `Invalid $top value '${raw}'.`)
  }
  return Math.min(n, MAX_TOP)
}

export function skipped(raw: string | null): number {
  if (raw === null) return 0
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    throw new QueryError('BadRequest', `Invalid $skip value '${raw}'.`)
  }
  return n
}

export interface Bound {
  op: 'ge' | 'gt' | 'le' | 'lt'
  at: number
}

const CLAUSE = /^receivedDateTime\s+(ge|gt|le|lt)\s+(\S+)$/

// `$filter` over the received time, the clauses joined by `and`: the one
// filter a mailbox listing by day sends. Anything else is refused by name.
export function receivedBounds(raw: string | null): Bound[] {
  if (raw === null || raw.trim() === '') return []
  return raw.split(/\s+and\s+/).map((clause) => {
    const hit = CLAUSE.exec(clause.trim())
    const at = hit === null ? Number.NaN : Date.parse(hit[2] ?? '')
    if (hit === null || Number.isNaN(at)) {
      throw new QueryError(
        'ErrorInvalidUrlQueryFilter',
        `The fake reads only receivedDateTime comparisons, not '${clause}'.`,
      )
    }
    return { op: hit[1] as Bound['op'], at }
  })
}

export function within(received: string, bounds: Bound[]): boolean {
  const at = Date.parse(received)
  return bounds.every((b) => {
    if (b.op === 'ge') return at >= b.at
    if (b.op === 'gt') return at > b.at
    if (b.op === 'le') return at <= b.at
    return at < b.at
  })
}

// `$orderby` over the received time, newest first unless `asc` says so.
export function newestFirst(raw: string | null): boolean {
  if (raw === null) return true
  const hit = /^receivedDateTime(?:\s+(asc|desc))?$/.exec(raw.trim())
  if (hit === null) {
    throw new QueryError('BadRequest', `The fake orders only by receivedDateTime, not '${raw}'.`)
  }
  return hit[1] !== 'asc'
}

// `$expand=attachments` or `$expand=attachments($select=a,b)`: whether each
// message carries its attachments, and which of their fields.
export function expandedAttachments(raw: string | null): { fields: string[] | null } | null {
  if (raw === null || raw.trim() === '') return null
  const hit = /^attachments(?:\(\$select=([^)]*)\))?$/.exec(raw.trim())
  if (hit === null) {
    throw new QueryError('BadRequest', `The fake expands only attachments, not '${raw}'.`)
  }
  return { fields: selected(hit[1] ?? null) }
}

// What a `Prefer` header asks of a body: plain text, or Graph's HTML.
export function prefersText(header: string | string[] | undefined): boolean {
  const values = Array.isArray(header) ? header : header === undefined ? [] : [header]
  return values.some((v) => /outlook\.body-content-type\s*=\s*"?text"?/i.test(v))
}
