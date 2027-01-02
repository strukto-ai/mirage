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

import type { JsonObject } from '../../types.ts'
import { encodeText } from '../../shell/bytes.ts'
import { getLogger } from '../../utils/log.ts'
import { maskValues } from '../../secrets/summary.ts'
import { asObject, isRecord } from '../../utils/records.ts'
import { ERROR_CHARS } from './constants.ts'

const logger = getLogger('mirage.core.api.errors')

/**
 * A service answered a call with an error: the one base every backend's
 * service error shares, so a caller catches any of them by one type and
 * reads the status the same way. `status` is the HTTP status, null when the
 * failure carried none (an `ok: false` payload, a body that is not the
 * expected shape). A service's own error code stays on its subclass under
 * the service's name for it: `code` on an Error is the filesystem
 * condition here. Mirrors Python's mirage.core.api.errors.ApiError.
 */
export class ApiError extends Error {
  readonly status: number | null

  constructor(message: string, status: number | null = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

/** A failed call as one line: its status, how long the service asks to wait, and what it said. */
export function httpMessage(status: number, body: string, retryAfter: string | null): string {
  const wait = retryAfter === null ? '' : ` (Retry-After: ${retryAfter})`
  return `HTTP ${String(status)}${wait}${body === '' ? '' : `: ${body}`}`
}

/** As much of an error's text as a tool's answer quotes: none of a web page, and `ERROR_CHARS` of anything else. */
export function briefError(text: string): string {
  if (/^\s*<(?:!doctype html|html)\b/i.test(text)) return ''
  const points = Array.from(text)
  return points.length > ERROR_CHARS ? `${points.slice(0, ERROR_CHARS).join('')}…` : text
}

/** The name of a header that holds a credential. */
const CREDENTIAL = /auth|cookie|key|password|secret|token/i

/** Credentials a service might echo, with or without a scheme. */
export function headerSecrets(headers: Readonly<Record<string, string>>): string[] {
  const values: string[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (!CREDENTIAL.test(name)) continue
    values.push(value)
    const at = value.indexOf(' ')
    if (/authorization$/i.test(name) && at >= 0) values.push(value.slice(at + 1).trim())
  }
  return values
}

/** A number in hex digits of either case, for a pattern. */
function hex(value: number, width: number): string {
  const digits = value.toString(16).padStart(width, '0')
  return digits.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`)
}

/** What JSON writes after a backslash for the characters it has a short escape for. */
const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ['\\', '\\\\'],
  ['/', '/'],
  ['\b', 'b'],
  ['\f', 'f'],
  ['\n', 'n'],
  ['\r', 'r'],
  ['\t', 't'],
])

/** A pattern for a character as a service may write it: as it is, percent-encoded, or as JSON escapes it. */
function written(char: string): string {
  const plain = char.replace(/[$()*+./?[\\\]^{|}]/g, '\\$&')
  const bytes = Array.from(encodeText(char), (byte) => `%${hex(byte, 2)}`)
  const units = Array.from({ length: char.length }, (_, at) => char.charCodeAt(at))
  const escaped = units.map((unit) => `\\\\u${hex(unit, 4)}`)
  const short = ESCAPES.get(char)
  const ways = [plain, bytes.join(''), escaped.join('')]
  return `(?:${[...(short === undefined ? [] : [`\\\\${short}`]), ...ways].join('|')})`
}

/** What a service said with each of `secrets` replaced by `***`, however it wrote them; the longest first, so one that holds another is masked whole. */
export function withoutSecrets(text: string, secrets: Iterable<string>): string {
  const patterns = [...new Set(secrets)]
    .filter((secret) => secret !== '')
    .sort((a, b) => b.length - a.length)
    .map((secret) => Array.from(secret, written).join(''))
  return patterns.length === 0 ? text : text.replace(new RegExp(patterns.join('|'), 'g'), '***')
}

/** Remove credentials from a decoded service error, including details. */
export function maskError(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return maskValues(value, secrets)
  if (Array.isArray(value)) return value.map((item: unknown) => maskError(item, secrets))
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        maskValues(name, secrets),
        maskError(item, secrets),
      ]),
    )
  }
  return value
}

/** The JSON object an error answer carries, else an empty one. */
export function errorBody(text: string): JsonObject {
  try {
    return asObject(JSON.parse(text))
  } catch {
    logger.debug?.('an error body is not JSON')
    return {}
  }
}

/**
 * A paginated endpoint handed back a cursor it had already sent. Following
 * it would request a page already collected, forever; stopping quietly
 * would return a listing that looks complete and is not. Either way the
 * caller would be misled, so the walk fails instead.
 */
export class PaginationStalledError extends Error {
  readonly cursor: string

  constructor(cursor: string) {
    super(`pagination did not advance: cursor '${cursor}' came back twice`)
    this.name = 'PaginationStalledError'
    this.cursor = cursor
  }
}

/** A buffered response exceeded its decoded-byte limit, bounded by workspace
 * max_body_bytes. The workspace memory budget applies independently. */
export class ResponseTooLargeError extends Error {
  readonly code = 'EFBIG'
  readonly limit: number

  constructor(limit: number) {
    super(`API response body exceeds ${String(limit)} bytes`)
    this.name = 'ResponseTooLargeError'
    this.limit = limit
  }
}
