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
import { percentEncoded } from '../../utils/encoding.ts'
import { isRecord } from '../../utils/records.ts'
import { compactJsonText, valueText } from '../render/json.ts'
import { JSON_MEDIA, OCTET_MEDIA } from './constants.ts'
import { formPairs, isForm } from './form.ts'
import { bodyKind } from './media.ts'
import type { OpenAPIBinding, OpenAPIOperation, OpenAPIPart, OpenAPIRequest } from './types.ts'

/** Whether the operation takes workspace files, which only its command reads. */
export function requiresCli(operation: OpenAPIOperation): boolean {
  return operation.bindings.some((binding) => binding.style === 'file')
}

/**
 * Split a command's JSON object into the request it describes. A required key
 * must be given, and outside a JSON body not as null; a required key the spec
 * gives a default and the command leaves out is sent as that default; an optional null query or
 * header value is left out, a null body property or whole body is sent as null; each param,
 * and each form field, is written in its style (a
 * list repeats a `form` query param, joins with commas in the path or a
 * header); a path value is percent-encoded whole and may not be empty, `.` or
 * `..`, so it cannot leave its segment; the query and form pairs come
 * percent-encoded, each list item before it is joined, so an item's own comma
 * stays apart from the delimiter; an empty form sends no body. A param
 * written as JSON `content` sends its value as compact JSON text; cookies go
 * in one `Cookie` header, each value percent-encoded. A multipart body sends a
 * part per field: a file field's files from `files` (each name and bytes, by
 * key), a list of scalars as one part an item, an object as a JSON part, and a
 * field with a style of its own as a form would; any
 * other body type sends its file's bytes or its text, else `stdin`. Throws an
 * Error for a key no binding takes, a required key missing, such a path value,
 * a header value holding a line break or NUL, or a form body that is not an
 * object.
 */
export function requestOf(
  operation: OpenAPIOperation,
  given: Readonly<Record<string, JsonValue>>,
  files: Readonly<Record<string, readonly (readonly [string, Uint8Array])[]>> = {},
  stdin: Uint8Array | null = null,
): OpenAPIRequest {
  let args = given
  const keys = new Set(operation.bindings.map((binding) => binding.key))
  for (const key of Object.keys(args)) {
    if (!keys.has(key)) throw new Error(`unknown argument '${key}'`)
  }
  const kind = bodyKind(operation.body)
  const bodies = new Set(
    kind !== 'json'
      ? []
      : operation.bindings
          .filter((binding) => binding.location === 'body' || binding.location === 'body_whole')
          .map((binding) => binding.key),
  )
  const required = operation.inputSchema.required
  const properties = operation.inputSchema.properties
  for (const key of Array.isArray(required) ? required.map(String) : []) {
    if (kind === 'raw' && stdin !== null && isWhole(operation, key)) continue
    const prop = isRecord(properties) ? properties[key] : undefined
    if (!Object.hasOwn(args, key) && isRecord(prop) && Object.hasOwn(prop, 'default'))
      args = { ...args, [key]: prop.default ?? null }
    if (!Object.hasOwn(args, key) || (args[key] === null && !bodies.has(key)))
      throw new Error(`missing '${key}'`)
  }
  let path = operation.path
  const query: [string, string][] = []
  const headers: Record<string, string> = {}
  const cookies: string[] = []
  const fields: [string, JsonValue][] = []
  let whole: JsonValue = null
  let wholeGiven = false
  for (const binding of operation.bindings) {
    const given = Object.hasOwn(args, binding.key)
    const value = given ? (args[binding.key] ?? null) : null
    if (binding.location === 'body') {
      if (given) fields.push([binding.name, value])
    } else if (binding.location === 'body_whole') {
      wholeGiven = given
      whole = value
    } else if (binding.location === 'path') {
      const segment = written(binding, value, ',')
      if (segment === '' || segment === '.' || segment === '..') {
        throw new Error(`'${binding.key}' cannot be '${segment}'`)
      }
      path = path.replaceAll(`{${binding.name}}`, percentEncoded(segment))
    } else if (value === null) {
      continue
    } else if (binding.location === 'query') {
      query.push(...styledPairs(binding, value))
    } else if (binding.location === 'cookie') {
      cookies.push(...cookiePairs(binding, value))
    } else {
      const header = written(binding, value, ',')
      if (/[\r\n\0]/.test(header))
        throw new Error(`'${binding.key}' cannot hold a line break or NUL`)
      headers[binding.name] = header
    }
  }
  if (cookies.length > 0) headers.Cookie = cookies.join('; ')
  const wholeBody = operation.bindings.some((binding) => binding.location === 'body_whole')
  const payload: JsonValue = wholeBody ? (wholeGiven ? whole : null) : Object.fromEntries(fields)
  const none = { jsonBody: null, form: null, hasBody: false, parts: null, raw: null }
  if (kind === 'multipart') {
    return { path, query, headers, ...none, parts: partsOf(operation, new Map(fields), files) }
  }
  if (kind === 'raw') {
    const file = Object.values(files)[0]?.[0]?.[1]
    const text = whole === null ? null : new TextEncoder().encode(valueText(whole))
    return { path, query, headers, ...none, raw: file ?? text ?? stdin }
  }
  if (isForm(operation.body) && payload !== null) {
    if (typeof payload !== 'object' || Array.isArray(payload))
      throw new Error('a form body must be an object')
    const encodings = new Map(
      operation.bindings.filter((b) => b.location === 'body').map((b) => [b.name, b]),
    )
    const pairs = Object.entries(payload).flatMap(([name, item]) =>
      item === null
        ? []
        : styledPairs(
            encodings.get(name) ?? {
              key: name,
              location: 'body',
              name,
              style: 'form',
              explode: true,
            },
            item,
          ),
    )
    return { path, query, headers, ...none, form: pairs.length > 0 ? pairs : null }
  }
  const hasBody = operation.body !== null && (wholeGiven || !wholeBody)
  return { path, query, headers, ...none, jsonBody: hasBody ? payload : null, hasBody }
}

function isWhole(operation: OpenAPIOperation, key: string): boolean {
  return operation.bindings.some((b) => b.location === 'body_whole' && b.key === key)
}

/** A path or header value as one string: JSON text for a param written as JSON `content`, else its items joined by `sep`. */
function written(binding: OpenAPIBinding, value: JsonValue, sep: string): string {
  if (binding.style === 'json') return compactJsonText(value)
  return flat(value, sep, binding.explode)
}

/**
 * A multipart body's parts, in the operation's field order: a file field's
 * files, a field whose encoding names a style one part for each pair a form
 * would send, one whose encoding names a JSON type one JSON part, a list of
 * scalars one part an item, an object or a list of objects one JSON part, any
 * other value its text; a null or absent field sends nothing.
 */
function partsOf(
  operation: OpenAPIOperation,
  fields: ReadonlyMap<string, JsonValue>,
  files: Readonly<Record<string, readonly (readonly [string, Uint8Array])[]>>,
): OpenAPIPart[] {
  const encoder = new TextEncoder()
  const properties = operation.inputSchema.properties
  const schemas =
    properties !== null && typeof properties === 'object' && !Array.isArray(properties)
      ? properties
      : {}
  const parts: OpenAPIPart[] = []
  const text = (name: string, value: string, contentType: string | null = null): OpenAPIPart => ({
    name,
    data: encoder.encode(value),
    filename: null,
    contentType,
  })
  for (const binding of operation.bindings) {
    if (binding.location !== 'body') continue
    if (binding.style === 'file') {
      const media = binding.contentType ?? fileType(schemas[binding.key] ?? null)
      for (const [filename, data] of files[binding.key] ?? []) {
        parts.push({ name: binding.name, data, filename, contentType: media })
      }
      continue
    }
    const value = fields.get(binding.name) ?? null
    if (value === null) continue
    if (binding.style !== null) {
      parts.push(...styledPairs(binding, value, String).map(([name, item]) => text(name, item)))
      continue
    }
    const own = binding.contentType ?? null
    if (own !== null && bodyKind(own) === 'json') {
      parts.push(text(binding.name, compactJsonText(value), own))
      continue
    }
    if (Array.isArray(value) && !value.some((item) => item !== null && typeof item === 'object')) {
      for (const item of value)
        if (item !== null) parts.push(text(binding.name, valueText(item), own))
    } else if (typeof value === 'object') {
      parts.push(text(binding.name, compactJsonText(value), own ?? JSON_MEDIA))
    } else {
      parts.push(text(binding.name, valueText(value), own))
    }
  }
  return parts
}

/**
 * The media type a file part is sent as: the schema's `contentMediaType`, or
 * `application/octet-stream`; a list's, one that also allows `null` included,
 * is its items'.
 */
function fileType(schema: JsonValue): string {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return OCTET_MEDIA
  const kinds = Array.isArray(schema.type) ? schema.type : [schema.type]
  if (kinds.includes('array')) return fileType(schema.items ?? null)
  const media = schema.contentMediaType
  return typeof media === 'string' && !media.includes('*') ? media : OCTET_MEDIA
}

/** A list or object written as one value: items, each passed through `encode`, joined by `sep`; an object's keys and values alternate, or with `explode` read `k=v`. */
function flat(
  value: JsonValue,
  sep: string,
  explode: boolean,
  encode: (text: string) => string = (text) => text,
): string {
  if (Array.isArray(value)) return value.map((item) => encode(valueText(item))).join(sep)
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
    if (explode) return entries.map(([k, v]) => `${encode(k)}=${encode(valueText(v))}`).join(sep)
    return entries.flatMap(([k, v]) => [encode(k), encode(valueText(v))]).join(sep)
  }
  return encode(valueText(value))
}

/**
 * A cookie param's `name=value` pairs, each value percent-encoded: JSON text
 * for one written as `content`; with `explode`, a list one pair an item under
 * its name and an object one pair a key, as OpenAPI 3.2's `cookie` style
 * writes them; else one pair, its items joined by commas.
 */
function cookiePairs(binding: OpenAPIBinding, value: JsonValue): string[] {
  if (binding.style === 'json') return [`${binding.name}=${percentEncoded(compactJsonText(value))}`]
  if (binding.explode && Array.isArray(value)) {
    return value.map((item) => `${binding.name}=${percentEncoded(valueText(item))}`)
  }
  if (binding.explode && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value).map(
      ([key, item]) => `${percentEncoded(key)}=${percentEncoded(valueText(item))}`,
    )
  }
  return [`${binding.name}=${flat(value, ',', false, percentEncoded)}`]
}

/**
 * A query param's or form field's pairs in its style, each name and value
 * passed through `encode`. `deepObject` writes a list as it does an object,
 * each item under its index (`expand[0]`), as Stripe takes one.
 */
function styledPairs(
  binding: OpenAPIBinding,
  value: JsonValue,
  encode: (text: string) => string = percentEncoded,
): [string, string][] {
  const { name, style, explode } = binding
  if (style === 'json') return [[encode(name), encode(compactJsonText(value))]]
  const nested = value !== null && typeof value === 'object'
  let pairs: [string, string][]
  if (style === 'deepObject' && nested) pairs = formPairs({ [name]: value })
  else if (style === 'form' && explode) {
    if (Array.isArray(value)) pairs = value.map((item) => [name, valueText(item)])
    else if (nested) pairs = Object.entries(value).map(([k, v]) => [k, valueText(v)])
    else pairs = [[name, valueText(value)]]
  } else {
    const sep = style === 'spaceDelimited' ? ' ' : style === 'pipeDelimited' ? '|' : null
    return [[encode(name), flat(value, sep === null ? ',' : encode(sep), false, encode)]]
  }
  return pairs.map(([k, v]) => [encode(k), encode(v)])
}
