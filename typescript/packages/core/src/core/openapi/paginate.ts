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

import type { JsonValue } from '../../types.ts'
import {
  CURSOR_WORDS,
  MORE_KEYS,
  NON_RECORD_KEYS,
  OFFSET_PARAMS,
  PAGE_KEYS,
  PAGE_PARAMS,
  PREVIOUS_WORDS,
  RECORD_KEYS,
  SIZE_PARAMS,
  START_AFTER_PARAMS,
  LAST_PAGE_KEYS,
  TOTAL_KEYS,
  TOTAL_PAGE_KEYS,
} from './constants.ts'
import type { OpenAPIBinding, OpenAPIOperation } from './types.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.core.openapi.paginate')

/** Where the next page is: a URL the answer named (possibly relative to the page's), or the same call with one argument changed. */
export interface NextPage {
  readonly url: string | null
  readonly arguments: Record<string, JsonValue> | null
}

function isObject(value: JsonValue | undefined): value is Readonly<Record<string, JsonValue>> {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The next page after `page`, searched for in this order: a `Link` header's
 * `rel="next"`; then, unless the page is empty or says it has no more, a
 * next-page URL in the body; a next value in the body that matches one of the
 * operation's query parameters; a page number parameter, past the body's page
 * count; an offset parameter, advanced by the page's records; a
 * `starting_after` parameter, set to the last record's id. Null when nothing
 * says there is a next page. `headers` have lower-case names.
 */
export function nextPage(
  operation: OpenAPIOperation,
  args: Readonly<Record<string, JsonValue>>,
  page: JsonValue,
  headers: Readonly<Record<string, string>>,
): NextPage | null {
  const link = headers.link
  if (link !== undefined && link !== '') return linkNext(link)
  const records = recordsOf(page)
  if ((records !== null && records.length === 0) || noMore(page)) return null
  const url = bodyLink(page, 0)
  if (url !== null) return { url, arguments: null }
  const query = operation.bindings.filter((b) => b.location === 'query')
  const found = cursor(page, query)
  if (found !== null) {
    const [binding, value] = found
    if (value === null || value === '' || value === args[binding.key]) return null
    return { url: null, arguments: { ...args, [binding.key]: value } }
  }
  for (const step of [pageNumber, offset, startAfter]) {
    const next = step(operation, args, page, records, query)
    if (next !== null) return next
  }
  return null
}

/**
 * A page's records: the page itself when it is a list, else the list under a
 * records key (`data`, `items`, ...) at the top or one level down, else the
 * one list at the top; null when there is none.
 */
export function recordsOf(page: JsonValue): JsonValue[] | null {
  if (Array.isArray(page)) return page
  if (!isObject(page)) return null
  for (const [key, value] of Object.entries(page)) {
    if (RECORD_KEYS.has(norm(key)) && Array.isArray(value)) return value
  }
  for (const [key, value] of Object.entries(page)) {
    if (isObject(value) && !NON_RECORD_KEYS.has(norm(key))) {
      for (const [inner, item] of Object.entries(value)) {
        if (RECORD_KEYS.has(norm(inner)) && Array.isArray(item)) return item
      }
    }
  }
  const lists = Object.entries(page).filter(
    ([key, value]) => Array.isArray(value) && !NON_RECORD_KEYS.has(norm(key)),
  )
  return lists.length === 1 ? (lists[0]?.[1] as JsonValue[]) : null
}

/** A name in lower case with only its letters and digits, so `next_cursor`, `nextCursor` and `page[cursor]` compare. */
function norm(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** The `rel="next"` target of a `Link` header, unless the link says it has no results (Sentry's `results="false"`). */
function linkNext(link: string): NextPage | null {
  for (const entry of link.matchAll(/<([^>]*)>((?:\s*;\s*[^,;<]+)*)/g)) {
    const params = new Map<string, string>()
    for (const part of (entry[2] ?? '').split(';')) {
      const cut = part.indexOf('=')
      const name = (cut === -1 ? part : part.slice(0, cut)).trim().toLowerCase()
      const value =
        cut === -1
          ? ''
          : part
              .slice(cut + 1)
              .trim()
              .replace(/^"+|"+$/g, '')
      if (name !== '') params.set(name, value)
    }
    if (!(params.get('rel') ?? '').toLowerCase().split(/\s+/).includes('next')) continue
    if ((params.get('results') ?? '').toLowerCase() === 'false') return null
    return { url: entry[1] ?? '', arguments: null }
  }
  return null
}

/** Every key and value in a page's objects, outside its lists, the top level first. */
function* scalars(page: JsonValue, depth = 0): Generator<[string, JsonValue]> {
  if (!isObject(page) || depth > 4) return
  const nested: JsonValue[] = []
  for (const [key, value] of Object.entries(page)) {
    if (isObject(value)) nested.push(value)
    else if (!Array.isArray(value)) yield [key, value]
  }
  for (const value of nested) yield* scalars(value, depth + 1)
}

/**
 * The arguments a followed page URL stands at: each query param it carries in
 * place of the run's, read back the way the request writes it, so a later
 * page the arguments advance continues from that page rather than from the
 * first. An object keeps the run's value.
 */
export function argumentsAt(
  operation: OpenAPIOperation,
  args: Readonly<Record<string, JsonValue>>,
  url: string,
): Record<string, JsonValue> {
  const pairs = new URL(url).search
    .slice(1)
    .split('&')
    .filter((pair) => pair !== '')
    .map((pair): [string, string] => {
      const cut = pair.indexOf('=')
      return cut === -1 ? [decoded(pair), ''] : [decoded(pair.slice(0, cut)), pair.slice(cut + 1)]
    })
  const moved: Record<string, JsonValue> = { ...args }
  for (const binding of operation.bindings) {
    const raws = pairs.filter(([name]) => name === binding.name).map(([, raw]) => raw)
    const last = raws.at(-1)
    if (binding.location !== 'query' || last === undefined) continue
    const schema = schemaOf(operation, binding.key)
    if (binding.style !== 'json' && typed(schema, ['object']) !== null) continue
    moved[binding.key] = carried(binding, schema, raws, last)
  }
  return moved
}

/** A query text decoded as a form decodes it (`+` a space, `%XX` its byte), never failing on a stray `%`. */
function decoded(raw: string): string {
  return new URLSearchParams(`v=${raw}`).get('v') ?? raw
}

/**
 * The value a query param's raw texts stand for: JSON for one written as
 * `content`, a JSON null included; for a list, each repeated value, or the
 * one value split where its style joins it before each item is decoded, so an
 * encoded separator inside an item stays (a list written as an `anyOf` or
 * `oneOf` branch too, beside `null` or one item); else the last text, a whole
 * number where the param is numeric.
 */
function carried(
  binding: OpenAPIBinding,
  schema: Readonly<Record<string, JsonValue>>,
  raws: string[],
  lastRaw: string,
): JsonValue {
  const texts = raws.map(decoded)
  const last = decoded(lastRaw)
  if (binding.style === 'json') {
    try {
      return JSON.parse(last) as JsonValue
    } catch {
      logger.debug?.(`${binding.name}: a carried value is not JSON`)
      return last
    }
  }
  const listed = typed(schema, ['array'])
  if (listed === null) return numberOrText(schema, last)
  const joined =
    binding.style === 'spaceDelimited'
      ? /%20|\+/
      : binding.style === 'pipeDelimited'
        ? /%7[Cc]|\|/
        : ','
  const items =
    binding.style === 'form' && binding.explode
      ? texts
      : lastRaw === ''
        ? []
        : lastRaw.split(joined).map(decoded)
  const item = listed.items
  const itemSchema = item !== null && typeof item === 'object' && !Array.isArray(item) ? item : {}
  return items.map((text) => numberOrText(itemSchema, text))
}

function numberOrText(schema: Readonly<Record<string, JsonValue>>, text: string): JsonValue {
  return numeric(schema) && /^-?\d+$/.test(text) ? Number(text) : text
}

/** Whether a page says it is the last: `has_more: false` or alike. */
function noMore(page: JsonValue): boolean {
  for (const [key, value] of scalars(page)) {
    if (MORE_KEYS.has(norm(key)) && value === false) return true
  }
  return false
}

/** Whether a value is a URL, absolute or relative to the page's own (`/x`, `?page=2`, `./x`, `../x`), rather than a cursor. */
function isUrl(value: JsonValue | undefined): value is string {
  return (
    typeof value === 'string' &&
    ['http://', 'https://', '/', '?', './', '../'].some((start) => value.startsWith(start))
  )
}

/** A next-page URL in the body: under a key holding `next` (`next`, `nextLink`, `links.next`, `next.href`), outside its lists. */
function bodyLink(page: JsonValue, depth: number): string | null {
  if (!isObject(page) || depth > 4) return null
  for (const [key, value] of Object.entries(page)) {
    if (!norm(key).includes('next')) continue
    if (isUrl(value)) return value
    if (isObject(value)) {
      for (const inner of ['href', 'url']) {
        const target = value[inner]
        if (isUrl(target)) return target
      }
    }
  }
  for (const value of Object.values(page)) {
    const found = bodyLink(value, depth + 1)
    if (found !== null) return found
  }
  return null
}

function cursorLike(name: string): boolean {
  const n = norm(name)
  return (
    CURSOR_WORDS.some((word) => n.includes(word)) &&
    !PREVIOUS_WORDS.some((word) => n.includes(word))
  )
}

/** Whether a body key names the value a query parameter takes: the same name, `next` and the name, or one ending with the other. */
function matches(key: string, param: string): boolean {
  const k = norm(key)
  const p = norm(param)
  return (
    k !== '' &&
    p !== '' &&
    (k === p ||
      k === `next${p}` ||
      (Math.min(k.length, p.length) >= 4 && (k.endsWith(p) || p.endsWith(k))))
  )
}

/**
 * The query parameter a next value in the body feeds, and that value: a key
 * matched to a parameter by name, else the one cursor-like key and the one
 * cursor-like parameter. A key naming the next value (`next_cursor`) wins
 * over one that may echo the current (`cursor`). A null value says there is
 * no next page.
 */
function cursor(
  page: JsonValue,
  query: readonly OpenAPIBinding[],
): [OpenAPIBinding, JsonValue] | null {
  const found = [...scalars(page)]
    .filter(
      ([key, value]) =>
        cursorLike(key) &&
        (value === null || typeof value === 'string' || typeof value === 'number'),
    )
    .sort(([a], [b]) => Number(!norm(a).startsWith('next')) - Number(!norm(b).startsWith('next')))
  for (const [key, value] of found) {
    for (const binding of query) {
      if (matches(key, binding.name)) return [binding, value]
    }
  }
  const cursors = query.filter((b) => cursorLike(b.name))
  const only = cursors[0]
  const pair = found[0]
  if (found.length === 1 && cursors.length === 1 && only !== undefined && pair !== undefined) {
    return [only, pair[1]]
  }
  return null
}

function schemaOf(operation: OpenAPIOperation, key: string): Readonly<Record<string, JsonValue>> {
  const properties = operation.inputSchema.properties
  const schema = isObject(properties) ? properties[key] : undefined
  return isObject(schema) ? schema : {}
}

function numeric(schema: Readonly<Record<string, JsonValue>>): boolean {
  return typed(schema, ['integer', 'number']) !== null
}

/** The schema, else its first `anyOf` or `oneOf` branch, whose `type` allows one of `kinds`; null where none does. */
function typed(
  schema: Readonly<Record<string, JsonValue>>,
  kinds: readonly string[],
): Readonly<Record<string, JsonValue>> | null {
  const branches = schema.anyOf ?? schema.oneOf
  for (const option of [schema, ...(Array.isArray(branches) ? branches : [])]) {
    if (!isObject(option)) continue
    const kind = option.type
    const allowed = Array.isArray(kind) ? kind : [kind]
    if (allowed.some((item) => typeof item === 'string' && kinds.includes(item))) return option
  }
  return null
}

function numberOf(value: JsonValue | undefined): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  return null
}

function first(page: JsonValue, keys: ReadonlySet<string>): number | null {
  for (const [key, value] of scalars(page)) {
    if (keys.has(norm(key)) && numberOf(value) !== null) return numberOf(value)
  }
  return null
}

/**
 * The next page number, while the body's last page, or its page count, if
 * any, has more: from the page the body says it is, else the argument, else
 * the parameter's default, else its first page (0 when its minimum, or with
 * none its default, is 0, else 1), from which a count is numbered.
 */
function pageNumber(
  operation: OpenAPIOperation,
  args: Readonly<Record<string, JsonValue>>,
  page: JsonValue,
  records: JsonValue[] | null,
  query: readonly OpenAPIBinding[],
): NextPage | null {
  const binding = query.find((b) => PAGE_PARAMS.has(norm(b.name)))
  if (binding === undefined) return null
  const schema = schemaOf(operation, binding.key)
  const minimum = numberOf(schema.minimum)
  const fallback = numberOf(schema.default)
  const origin = (minimum === null ? fallback === 0 : minimum === 0) ? 0 : 1
  const current = first(page, PAGE_KEYS) ?? numberOf(args[binding.key]) ?? fallback ?? origin
  const total = first(page, TOTAL_PAGE_KEYS)
  const last = first(page, LAST_PAGE_KEYS) ?? (total === null ? null : total - 1 + origin)
  if (last !== null && current + 1 > last) return null
  if (last === null && records === null) return null
  return { url: null, arguments: { ...args, [binding.key]: current + 1 } }
}

/** The offset past this page's records, while fewer records than the page size asked for, or the body's total, do not say it was the last. */
function offset(
  operation: OpenAPIOperation,
  args: Readonly<Record<string, JsonValue>>,
  page: JsonValue,
  records: JsonValue[] | null,
  query: readonly OpenAPIBinding[],
): NextPage | null {
  const binding = query.find(
    (b) => OFFSET_PARAMS.has(norm(b.name)) && numeric(schemaOf(operation, b.key)),
  )
  if (binding === undefined || records === null || records.length === 0) return null
  const current =
    numberOf(args[binding.key]) ?? numberOf(schemaOf(operation, binding.key).default) ?? 0
  const following = current + records.length
  const sized = query.find((b) => SIZE_PARAMS.has(norm(b.name)) && numberOf(args[b.key]) !== null)
  const size = sized === undefined ? null : numberOf(args[sized.key])
  if (size !== null && records.length < size) return null
  const total = first(page, TOTAL_KEYS)
  if (total !== null && following >= total) return null
  return { url: null, arguments: { ...args, [binding.key]: following } }
}

/** The last record's id, for a `starting_after` parameter. */
function startAfter(
  _operation: OpenAPIOperation,
  args: Readonly<Record<string, JsonValue>>,
  _page: JsonValue,
  records: JsonValue[] | null,
  query: readonly OpenAPIBinding[],
): NextPage | null {
  const binding = query.find((b) => START_AFTER_PARAMS.has(norm(b.name)))
  const last = records === null ? undefined : records[records.length - 1]
  if (binding === undefined || !isObject(last)) return null
  const id = last.id
  if (id === undefined || id === null || typeof id === 'object' || typeof id === 'boolean') {
    return null
  }
  if (id === args[binding.key]) return null
  return { url: null, arguments: { ...args, [binding.key]: id } }
}
