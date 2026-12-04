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
import { formPairs, isForm, scalar } from './form.ts'
import type { OpenAPIBinding, OpenAPIOperation, OpenAPIRequest } from './types.ts'

/** Percent-encode every byte but letters, digits and `-._~`, RFC 3986's unreserved characters. */
export function percentEncoded(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/**
 * Split a command's JSON object into the request it describes. A required key
 * must be given, and outside a JSON body not as null; an optional null query or
 * header value is left out, a null body property or whole body is sent as null; each param,
 * and each form field, is written in its style (a
 * list repeats a `form` query param, joins with commas in the path or a
 * header); a path value is percent-encoded whole and may not be empty, `.` or
 * `..`, so it cannot leave its segment; the query and form pairs come
 * percent-encoded, each list item before it is joined, so an item's own comma
 * stays apart from the delimiter; an empty form sends no body. Throws an
 * Error for a key no binding takes, a required key missing, such a path value, a header
 * value holding a line break or NUL, or a form body that is not an object.
 */
export function requestOf(
  operation: OpenAPIOperation,
  args: Readonly<Record<string, JsonValue>>,
): OpenAPIRequest {
  const keys = new Set(operation.bindings.map((binding) => binding.key))
  for (const key of Object.keys(args)) {
    if (!keys.has(key)) throw new Error(`unknown argument '${key}'`)
  }
  const bodies = new Set(
    isForm(operation.body)
      ? []
      : operation.bindings
          .filter((binding) => binding.location === 'body' || binding.location === 'body_whole')
          .map((binding) => binding.key),
  )
  const required = operation.inputSchema.required
  for (const key of Array.isArray(required) ? required.map(String) : []) {
    if (!Object.hasOwn(args, key) || (args[key] === null && !bodies.has(key)))
      throw new Error(`missing '${key}'`)
  }
  let path = operation.path
  const query: [string, string][] = []
  const headers: Record<string, string> = {}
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
      const segment = flat(value, ',', binding.explode)
      if (segment === '' || segment === '.' || segment === '..') {
        throw new Error(`'${binding.key}' cannot be '${segment}'`)
      }
      path = path.replaceAll(`{${binding.name}}`, percentEncoded(segment))
    } else if (value === null) {
      continue
    } else if (binding.location === 'query') {
      query.push(...queryPairs(binding, value))
    } else {
      const header = flat(value, ',', binding.explode)
      if (/[\r\n\0]/.test(header))
        throw new Error(`'${binding.key}' cannot hold a line break or NUL`)
      headers[binding.name] = header
    }
  }
  const wholeBody = operation.bindings.some((binding) => binding.location === 'body_whole')
  const payload: JsonValue = wholeBody ? (wholeGiven ? whole : null) : Object.fromEntries(fields)
  if (isForm(operation.body) && payload !== null) {
    if (typeof payload !== 'object' || Array.isArray(payload))
      throw new Error('a form body must be an object')
    const encodings = new Map(
      operation.bindings.filter((b) => b.location === 'body').map((b) => [b.name, b]),
    )
    const pairs = Object.entries(payload).flatMap(([name, item]) =>
      item === null
        ? []
        : queryPairs(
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
    return {
      path,
      query,
      headers,
      jsonBody: null,
      form: pairs.length > 0 ? pairs : null,
      hasBody: false,
    }
  }
  const hasBody = operation.body !== null && (wholeGiven || !wholeBody)
  return { path, query, headers, jsonBody: hasBody ? payload : null, form: null, hasBody }
}

/** A list or object written as one value: items, each passed through `encode`, joined by `sep`; an object's keys and values alternate, or with `explode` read `k=v`. */
function flat(
  value: JsonValue,
  sep: string,
  explode: boolean,
  encode: (text: string) => string = (text) => text,
): string {
  if (Array.isArray(value)) return value.map((item) => encode(scalar(item))).join(sep)
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
    if (explode) return entries.map(([k, v]) => `${encode(k)}=${encode(scalar(v))}`).join(sep)
    return entries.flatMap(([k, v]) => [encode(k), encode(scalar(v))]).join(sep)
  }
  return encode(scalar(value))
}

/** A query param's pairs in its style, percent-encoded. */
function queryPairs(binding: OpenAPIBinding, value: JsonValue): [string, string][] {
  const isObject = value !== null && typeof value === 'object' && !Array.isArray(value)
  let pairs: [string, string][]
  if (binding.style === 'deepObject' && isObject) pairs = formPairs({ [binding.name]: value })
  else if (binding.style === 'form' && binding.explode) {
    if (Array.isArray(value)) pairs = value.map((item) => [binding.name, scalar(item)])
    else if (isObject) pairs = Object.entries(value).map(([k, v]) => [k, scalar(v)])
    else pairs = [[binding.name, scalar(value)]]
  } else {
    const sep =
      binding.style === 'spaceDelimited' ? '%20' : binding.style === 'pipeDelimited' ? '%7C' : ','
    return [[percentEncoded(binding.name), flat(value, sep, false, percentEncoded)]]
  }
  return pairs.map(([k, v]) => [percentEncoded(k), percentEncoded(v)])
}
