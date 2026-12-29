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

import type { Reply } from '../../../engine/index.ts'
import type { JsonObj } from '../wire/json.ts'
import { isIanaZone, parseDateTime } from './zone.ts'

interface Where {
  domain?: string
  locationType?: string
  location?: string
}

/** A refusal in the shape Calendar gives one: `errors`, and no `status`. */
export class Refused extends Error {
  constructor(
    readonly code: number,
    readonly reason: string,
    message: string,
    readonly at: Where = {},
  ) {
    super(message)
  }

  reply(): Reply {
    const { code, reason, message } = this
    const { domain = 'global', ...where } = this.at
    return {
      status: code,
      body: { error: { errors: [{ domain, reason, message, ...where }], code, message } },
    }
  }
}

// Google's answer for a value its parser cannot read at all: a bare
// `Bad Request`, with no mention of the field or the value. Probed live
// against an unparseable dateTime and an impossible calendar date
// (2026-02-30), which answer identically.
export function badRequest(): Refused {
  return new Refused(400, 'badRequest', 'Bad Request')
}

/** A value of the right kind that says nothing Calendar can do. */
export function invalid(message: string): Refused {
  return new Refused(400, 'invalid', message)
}

/** A field left out that Calendar needs. */
export function required(message: string): Refused {
  return new Refused(400, 'required', message)
}

export function notFound(): Refused {
  return new Refused(404, 'notFound', 'Not Found')
}

/** An id another event of the calendar has. */
export function taken(): Refused {
  return new Refused(409, 'duplicate', 'The requested identifier already exists.')
}

export function emptyRange(): Refused {
  return new Refused(400, 'timeRangeEmpty', 'The specified time range is empty.', {
    domain: 'calendar',
    ...parameter('timeMax'),
  })
}

function parameter(location: string): Where {
  return { locationType: 'parameter', location }
}

export function invalidParameter(
  name: string,
  message: string,
  reason = 'invalidParameter',
): Refused {
  return new Refused(400, reason, message, parameter(name))
}

/** A sync names what changed, so it takes no parameter that would choose among it. */
export function syncAlone(other: string): Refused {
  const [reason, message] =
    other === 'orderBy'
      ? ['syncTokenWithNonDefaultOrdering', 'non-default ordering']
      : ['syncTokenWithRequestRestrictions', 'other request restrictions']
  return new Refused(400, reason, `Sync token cannot be used with ${message}.`, {
    domain: 'calendar',
  })
}

export function badPage(): Refused {
  return invalid('Invalid page token value.')
}

export function staleToken(): Refused {
  return new Refused(
    410,
    'fullSyncRequired',
    'Sync token is no longer valid, a full sync is required.',
    { domain: 'calendar', ...parameter('syncToken') },
  )
}

/** A whole number a query gives, from `least` up to `most`. */
export function wholeIn(
  query: URLSearchParams,
  name: string,
  least = 1,
  most = Infinity,
): number | undefined {
  const text = query.get(name)
  if (text === null) return undefined
  if (!/^-?\d+$/.test(text)) throw invalidParameter(name, `Invalid integer value: '${text}'.`)
  const value = Number(text)
  if (value >= least && value <= most) return value
  const end = most === Infinity ? '∞)' : `${String(most)}]`
  throw invalidParameter(
    name,
    `Invalid value '${text}'. Values must be within the range: [${String(least)}, ${end}`,
  )
}

/** Whether a query sets a flag, however `true` is capitalized. */
export function flagIn(query: URLSearchParams, name: string): boolean {
  const text = query.get(name) ?? 'false'
  if (!/^(true|false)$/i.test(text)) {
    throw invalidParameter(name, `Invalid boolean value: '${text}'.`)
  }
  return text.toLowerCase() === 'true'
}

/** The values a query gives a parameter, each one of `allowed`; a refusal counts the ones of a list. */
export function choicesIn(
  query: URLSearchParams,
  name: string,
  allowed: string[],
  isList = false,
): string[] {
  const values = query.getAll(name)
  const at = values.findIndex((value) => !allowed.includes(value))
  if (at < 0) return values
  throw invalidParameter(
    isList ? `${name}[${String(at)}]` : name,
    `Invalid string value: '${values[at] ?? ''}'. Allowed values: [${[...allowed].sort().join(', ')}]`,
  )
}

/** The instant an RFC 3339 time with an offset names, null for none. */
export function instantIn(text: string | null): number | null {
  if (text === null) return null
  if (typeof parseDateTime(text)?.offset !== 'number') throw badRequest()
  return Date.parse(text)
}

/** The zone a request asks its times in, `fallback` for one Calendar does not know. */
export function zoneIn(asked: string | null, fallback: string): string {
  return asked !== null && isIanaZone(asked) ? asked : fallback
}

/** A collection with the etag of what it holds, which is a hash here. */
export function tagged({ kind = null, ...rest }: JsonObj): JsonObj {
  return { kind, etag: `"${hashOf(rest)}"`, ...rest }
}

function hashOf(held: JsonObj | JsonObj[]): string {
  return createHash('sha256').update(JSON.stringify(held)).digest('base64url').slice(0, 22)
}

/** One page of the account's calendars or settings; with a sync token, none or a 410. */
export function pageOf(
  kind: string,
  query: URLSearchParams,
  held: JsonObj[],
  asked: JsonObj[],
): JsonObj {
  const size = Math.min(wholeIn(query, 'maxResults') ?? 100, 250)
  const synced = query.get('syncToken') || null
  // A list that changed since is asked for whole again, which Calendar may do
  // to any token, instead of the entries that changed.
  if (synced !== null && synced !== hashOf(held)) throw staleToken()
  // Each page carries what the first one was of, so that a list which moved
  // between two of them is asked for again.
  const paging = /^([\w-]{22})\.(\d+)$/.exec(query.get('pageToken') ?? `${hashOf(held)}.0`)
  if (paging === null) throw badPage()
  const [, version = '', offset = '0'] = paging
  const rows = synced === null ? asked : []
  const next = Number(offset) + size
  return tagged({
    kind,
    ...(next < rows.length
      ? { nextPageToken: `${version}.${String(next)}` }
      : { nextSyncToken: version }),
    items: rows.slice(Number(offset), next),
  })
}
