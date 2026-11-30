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

// A query option the fake does not read, refused as Graph refuses a bad one
// rather than answered as if it were not there.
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

// OneNote's own answer for an id it does not hold.
export function notFound(): Reply {
  return {
    status: 404,
    body: {
      error: {
        code: '20102',
        message: 'The requested resource does not exist.',
        '@api.url': 'https://aka.ms/onenote-errors#C20102',
      },
    },
  }
}

export type Json = Record<string, JsonValue>

export function selected(raw: string | null): string[] | null {
  if (raw === null || raw.trim() === '') return null
  return raw
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f !== '')
}

export function pick(item: Json, fields: string[] | null, expanded: Set<string>): Json {
  if (fields === null) return item
  const keep = new Set(['id', ...fields, ...expanded])
  return Object.fromEntries(Object.entries(item).filter(([key]) => keep.has(key)))
}

// The navigation properties a $expand names, each of them one `allowed`
// holds; a nested option on one is not read.
export function expanded(raw: string | null, allowed: readonly string[]): Set<string> {
  const names = selected(raw) ?? []
  for (const name of names) {
    if (!allowed.includes(name)) {
      throw new QueryError(
        'BadRequest',
        `The fake expands only ${allowed.join(', ')}, not '${name}'.`,
      )
    }
  }
  return new Set(names)
}

function count(raw: string, option: string, least: number): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < least) {
    throw new QueryError('BadRequest', `Invalid ${option} value '${raw}'.`)
  }
  return n
}

// How many items one page answers: $top up to `most`, else `fallback`;
// null for every item.
export function pageSize(
  raw: string | null,
  fallback: number | null,
  most: number | null,
): number | null {
  if (raw === null) return fallback
  const n = count(raw, '$top', 1)
  return most === null ? n : Math.min(n, most)
}

export function skipped(raw: string | null): number {
  return raw === null ? 0 : count(raw, '$skip', 0)
}

export interface Order {
  field: 'title' | 'createdDateTime' | 'lastModifiedDateTime'
  desc: boolean
}

const ORDERED = /^(title|createdDateTime|lastModifiedDateTime)(?:\s+(asc|desc))?$/

// A section's pages come newest first unless $orderby names one of the
// fields Graph orders pages by.
export function pageOrder(raw: string | null): Order {
  if (raw === null) return { field: 'lastModifiedDateTime', desc: true }
  const hit = ORDERED.exec(raw.trim())
  if (hit === null) {
    throw new QueryError(
      'BadRequest',
      `The fake orders pages only by title or a time, not '${raw}'.`,
    )
  }
  return { field: hit[1] as Order['field'], desc: hit[2] === 'desc' }
}
