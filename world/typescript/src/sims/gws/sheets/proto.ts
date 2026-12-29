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
import { isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { invalidArgument, isReply, ok } from '../wire/reply.ts'
import type { GwsCtx, GwsHandler } from '../wire/route.ts'
import { UNIONS, isMessage, snake } from './fields.ts'
import type { Enumerated, Field, Fields, Scalar } from './fields.ts'
import { pickMask, readMask } from './mask.ts'
import type { MaskPath } from './mask.ts'

const PAYLOAD = 'Invalid JSON payload received.'

interface Violation {
  field: string
  description: string
}

/** Google's refusal of a request it cannot read, naming everything wrong with it. */
export function unreadable(fieldViolations: Violation[]): Reply {
  const message = fieldViolations.map((one) => one.description).join('\n')
  const details = [
    {
      '@type': 'type.googleapis.com/google.rpc.BadRequest',
      fieldViolations: fieldViolations.map((one) => ({ ...one })),
    },
  ]
  return {
    status: 400,
    body: { error: { code: 400, message, status: 'INVALID_ARGUMENT', details } },
  }
}

/** The violation of a value its field cannot hold. */
export const invalidValue = (field: string, type: string, value: string): Violation => ({
  field,
  description: `Invalid value at '${field}' (${type}), ${value}`,
})

export const enumType = ({ type, service = 'sheets.v4' }: Enumerated): string =>
  `type.googleapis.com/google.apps.${service}.${type}`

// What Google's API frontend takes on any method, whatever its message.
const STANDARD = new Set([
  '$.xgafv',
  '$alt',
  '$prettyPrint',
  'access_token',
  'alt',
  'callback',
  'fields',
  'key',
  'oauth_token',
  'prettyPrint',
  'quotaUser',
  'upload_protocol',
  'userIp',
])
const YES = /^(true|t|yes|y|1)$/i
const NO = /^(false|f|no|n|0)$/i

// A query parameter's text as the JSON its field would be sent as.
function sentAs(text: string, child: Field): JsonValue {
  return child !== 'string' && child !== 'bool' && /^\d+$/.test(text) ? Number(text) : text
}

/**
 * A request's query parameters as the message they fill, each by its camelCase
 * or snake_case name. Of a repeated one the last counts, all of them for a list.
 */
export function queryOf({ query }: GwsCtx, fields: Fields): JsonObj | Reply {
  const out: JsonObj = {}
  const bad: Violation[] = []
  const alt = query.get('$alt') ?? query.get('alt') ?? ''
  if (!['', 'json'].includes(alt.toLowerCase()))
    bad.push({ field: 'alt', description: `Invalid value "${alt}" for query parameter 'alt'` })
  for (const name of new Set(query.keys())) {
    if (STANDARD.has(name)) continue
    const found = fields.find(([key]) => key === name || snake(key) === name)
    if (found === undefined) {
      const why = `Cannot bind query parameter. Field '${name}' could not be found in request message.`
      bad.push({ field: '', description: `${PAYLOAD} Unknown name "${name}": ${why}` })
      continue
    }
    const [key, child] = found
    const sent = query.getAll(name)
    const listed = typeof child === 'object' && child !== null && 'list' in child
    out[key] = listed ? sent : readField(sentAs(sent.at(-1) ?? '', child), child, snake(key), bad)
  }
  return bad.length === 0 ? out : unreadable(bad)
}

/**
 * A request body as the message it is, read the way protobuf's JSON mapping
 * says: a field goes by its camelCase or snake_case name, null is absent, a
 * number may come as text, and anything else is refused.
 *
 * @param fields the message's tree.
 * @param at the request field the body fills, '' when it is the request itself.
 */
export function bodyOf(ctx: GwsCtx, fields: Fields, at = ''): JsonObj | Reply {
  let raw: JsonValue
  try {
    raw = ctx.json()
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return unreadable([{ field: '', description: `${PAYLOAD} ${error.message}` }])
  }
  if (!isObj(raw)) {
    const description = `${PAYLOAD} Unknown name "": Root element must be a message.`
    return unreadable([{ field: '', description }])
  }
  const bad: Violation[] = []
  const body = readMessage(raw, fields, at, bad)
  return bad.length === 0 ? body : unreadable(bad)
}

function readMessage(raw: JsonObj, fields: Fields, at: string, bad: Violation[]): JsonObj {
  const out: JsonObj = {}
  const union = UNIONS.get(fields)
  let taken = false
  for (const [name, value] of Object.entries(raw)) {
    const found = fields.find(([key]) => key === name || snake(key) === name)
    if (found === undefined) {
      const where = at === '' ? '' : ` at '${at}'`
      const description = `${PAYLOAD} Unknown name "${name}"${where}: Cannot find field.`
      bad.push({ field: at, description })
      continue
    }
    const [key, child] = found
    // A list with nothing in it is an absent one, as null is.
    const none = Array.isArray(value) && value.length === 0
    if (
      value === null ||
      (none && (child === null || (typeof child === 'object' && 'list' in child)))
    )
      continue
    if (union?.members.includes(key) === true) {
      const already = `oneof field '${union.name}' is already set. Cannot set '${key}'`
      if (taken)
        bad.push({ field: at, description: `Invalid value at '${at}' (oneof), ${already}` })
      taken = true
    }
    out[key] = readField(value, child, at === '' ? snake(key) : `${at}.${snake(key)}`, bad, name)
  }
  return out
}

// `name` is the field's as it was sent.
function readField(
  value: JsonValue,
  child: Field,
  at: string,
  bad: Violation[],
  name = at.slice(at.lastIndexOf('.') + 1),
): JsonValue {
  if (child === null) return value
  if (typeof child === 'object' && 'list' in child) {
    if (!Array.isArray(value)) return [readField(value, child.list, at, bad)]
    const items = value.filter((one) => one !== null)
    return items.map((one, i) => readField(one, child.list, `${at}[${String(i)}]`, bad))
  }
  if (child === 'row') {
    if (Array.isArray(value)) return value
    if (isObj(value)) return readMessage(value, [], at, bad)
    bad.push(
      invalidValue(at, 'type.googleapis.com/google.protobuf.ListValue', JSON.stringify(value)),
    )
    return value
  }
  if (Array.isArray(value)) {
    const dot = at.lastIndexOf('.')
    const where = dot === -1 ? '' : ` at '${at.slice(0, dot)}'`
    const description =
      `${PAYLOAD} Unknown name "${name}"${where}: ` +
      'Proto field is not repeating, cannot start list.'
    bad.push({ field: dot === -1 ? '' : at.slice(0, dot), description })
    return value
  }
  if (typeof child === 'object' && (isMessage(child) || 'map' in child)) {
    if (!isObj(value)) bad.push(invalidValue(at, 'TYPE_MESSAGE', JSON.stringify(value)))
    else if (isMessage(child)) return readMessage(value, child, at, bad)
    else {
      return Object.fromEntries(
        Object.entries(value).map(([key, one], i) => {
          if (!/^-?\d+$/.test(key))
            bad.push(invalidValue(`${at}[${String(i)}].key`, 'TYPE_INT32', JSON.stringify(key)))
          return [key, readField(one, child.map, `${at}[${key}]`, bad)]
        }),
      )
    }
    return value
  }
  const enumerated = typeof child === 'object'
  const type = enumerated ? enumType(child) : `TYPE_${child.toUpperCase()}`
  if (isObj(value)) {
    bad.push(invalidValue(at, type, 'Starting an object on a scalar field'))
    return value
  }
  const read = enumerated
    ? child.values.find((one, i) => one === String(value).toUpperCase() || i === value)
    : readScalar(value, child)
  if (read === undefined) bad.push(invalidValue(at, type, JSON.stringify(value)))
  return read ?? value
}

function readScalar(value: JsonValue, child: Exclude<Scalar, 'row'>): JsonValue | undefined {
  if (child === 'string') return typeof value === 'string' ? value : undefined
  // As live Docs and Sheets do: a bool may come as text or as a number.
  if (child === 'bool')
    return YES.test(String(value)) || (NO.test(String(value)) ? false : undefined)
  // An int32 sent as text is digits and a sign.
  if (child === 'int32' && typeof value === 'string' && !/^[+-]?\d+$/.test(value)) return undefined
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number)) return undefined
  return child !== 'int32' || (number | 0) === number ? number : undefined
}

/**
 * One method: its query read as the message it fills, and its answer cut down
 * to what `fields` names, whose paths the method is told.
 */
export function method(
  query: Fields,
  answer: Fields,
  run: (ctx: GwsCtx, asked: JsonObj, paths: readonly MaskPath[]) => Reply,
): GwsHandler {
  return (ctx) => {
    const asked = queryOf(ctx, query)
    if (isReply(asked)) return asked
    const paths = readMask(ctx.query.get('fields') ?? '', answer)
    if (paths === null) return invalidArgument('Request contains an invalid argument.')
    const reply = run(ctx, asked, paths)
    return paths.length === 0 || reply.status !== 200
      ? reply
      : ok(pickMask(reply.body as JsonValue, paths))
  }
}

// Protobuf's text form of a value, which Sheets names a cell it cannot hold in.
function textForm(value: JsonValue, indent: string): string {
  // shortcut: told to a few dozen levels, as each is indented further. Google's own end is unknown.
  if (indent.length > 200) return ''
  const deeper = `${indent}  `
  // Google puts a tab before the outermost list or object.
  const brace = indent === '' ? '\t {' : '{'
  if (value === null) return `${indent}null_value: NULL_VALUE\n`
  if (typeof value === 'string') return `${indent}string_value: ${JSON.stringify(value)}\n`
  if (typeof value === 'number')
    return `${indent}number_value: ${String(value)}${Number.isInteger(value) ? '.0' : ''}\n`
  if (typeof value === 'boolean') return `${indent}bool_value: ${String(value)}\n`
  if (Array.isArray(value)) {
    const values = value.map(
      (one) => `${deeper}values {\n${textForm(one, `${deeper}  `)}${deeper}}\n`,
    )
    return `${indent}list_value ${brace}\n${values.join('')}${indent}}\n`
  }
  const inner = `${deeper}  `
  const fields = Object.entries(value).map(
    ([key, one]) =>
      `${deeper}fields {\n${inner}key: ${JSON.stringify(key)}\n` +
      `${inner}value {\n${textForm(one, `${inner}  `)}${inner}}\n${deeper}}\n`,
  )
  return `${indent}struct_value ${brace}\n${fields.join('')}${indent}}\n`
}

/** Sheets' refusal of the first cell sent that holds no single value, null when all do. */
export function badCell(rows: readonly JsonValue[][]): string | null {
  for (const [i, row] of rows.entries()) {
    for (const [j, value] of row.entries()) {
      const holds =
        typeof value === 'number'
          ? Number.isFinite(value)
          : !(typeof value === 'object' && value !== null)
      if (!holds) return `Invalid values[${String(i)}][${String(j)}]: ${textForm(value, '')}`
    }
  }
  return null
}
