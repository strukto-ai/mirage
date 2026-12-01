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

/** Percent-encode every byte but letters, digits and `-._~`, as python's `quote(value, safe="")`. */
function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/**
 * Split a command's JSON object into the request it describes. A null query,
 * header or body value is left out; each param is written in its style (a
 * list repeats a `form` query param, joins with commas in the path or a
 * header); a path value is percent-encoded whole and may not be empty, `.` or
 * `..`, so it cannot leave its segment; an empty form sends no body. Throws an
 * Error for a key no binding takes, a missing or such path value, or a form
 * body that is not an object.
 */
export function requestOf(
  operation: OpenAPIOperation,
  args: Readonly<Record<string, JsonValue>>,
): OpenAPIRequest {
  const keys = new Set(operation.bindings.map((binding) => binding.key))
  for (const key of Object.keys(args)) {
    if (!keys.has(key)) throw new Error(`unknown argument '${key}'`)
  }
  let path = operation.path
  const query: [string, string][] = []
  const headers: Record<string, string> = {}
  const fields: Record<string, JsonValue> = {}
  let whole: JsonValue = null
  for (const binding of operation.bindings) {
    const value = args[binding.key] ?? null
    if (binding.location === 'path') {
      if (value === null) throw new Error(`missing '${binding.key}'`)
      const segment = flat(value, ',', binding.explode)
      if (segment === '' || segment === '.' || segment === '..') {
        throw new Error(`'${binding.key}' cannot be '${segment}'`)
      }
      path = path.replaceAll(`{${binding.name}}`, encodeSegment(segment))
    } else if (value === null) {
      continue
    } else if (binding.location === 'query') {
      query.push(...queryPairs(binding, value))
    } else if (binding.location === 'header') {
      headers[binding.name] = flat(value, ',', binding.explode)
    } else if (binding.location === 'body') {
      fields[binding.name] = value
    } else {
      whole = value
    }
  }
  const wholeBody = operation.bindings.some((binding) => binding.location === 'body_whole')
  const payload: JsonValue = wholeBody ? whole : fields
  if (isForm(operation.body) && payload !== null) {
    if (typeof payload !== 'object' || Array.isArray(payload))
      throw new Error('a form body must be an object')
    const pairs = formPairs(payload)
    return { path, query, headers, jsonBody: null, form: pairs.length > 0 ? pairs : null }
  }
  return { path, query, headers, jsonBody: operation.body !== null ? payload : null, form: null }
}

/** A list or object written as one value: items joined by `sep`; an object's keys and values alternate, or with `explode` read `k=v`. */
function flat(value: JsonValue, sep: string, explode: boolean): string {
  if (Array.isArray(value)) return value.map(scalar).join(sep)
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
    if (explode) return entries.map(([k, v]) => `${k}=${scalar(v)}`).join(sep)
    return entries.flatMap(([k, v]) => [k, scalar(v)]).join(sep)
  }
  return scalar(value)
}

/** A query param's pairs in its style. */
function queryPairs(binding: OpenAPIBinding, value: JsonValue): [string, string][] {
  const isObject = value !== null && typeof value === 'object' && !Array.isArray(value)
  if (binding.style === 'deepObject' && isObject) return formPairs({ [binding.name]: value })
  if (binding.style === 'form' && binding.explode) {
    if (Array.isArray(value)) return value.map((item) => [binding.name, scalar(item)])
    if (isObject) return Object.entries(value).map(([k, v]) => [k, scalar(v)])
    return [[binding.name, scalar(value)]]
  }
  const sep =
    binding.style === 'spaceDelimited' ? ' ' : binding.style === 'pipeDelimited' ? '|' : ','
  return [[binding.name, flat(value, sep, false)]]
}
