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
import { getLogger } from '../../utils/log.ts'
import { isRecord } from '../../utils/records.ts'
import { MAX_SCHEMA_DEPTH } from './constants.ts'
import { OpenAPISpecError } from './errors.ts'

const logger = getLogger('mirage.core.openapi.pointer')

/** A JSON pointer percent-decoded (RFC 6901 in a URI fragment); one that is not valid UTF-8 stays as written. */
export function decodedPointer(ref: string): string {
  try {
    return decodeURIComponent(ref)
  } catch (error) {
    logger.debug?.(`keeping $ref ${ref} as written: ${String(error)}`)
    return ref
  }
}

/** What a `$ref` points at. Throws OpenAPISpecError for one outside the document or to nothing. */
export function pointer(document: JsonObject, ref: unknown): unknown {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    throw new OpenAPISpecError(
      `only local $ref is supported: '${typeof ref === 'string' ? ref : ''}'`,
    )
  }
  let current: unknown = document
  for (const part of decodedPointer(ref.slice(2)).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
    if (isRecord(current) && Object.hasOwn(current, key)) {
      current = current[key]
    } else if (
      Array.isArray(current) &&
      key.length <= String(current.length).length &&
      /^(?:0|[1-9][0-9]*)$/.test(key) &&
      Number(key) < current.length
    ) {
      current = (current as unknown[])[Number(key)]
    } else {
      throw new OpenAPISpecError(`$ref '${ref}' points at nothing`)
    }
  }
  return current
}

/**
 * A mapping with its own chain of `$ref`s followed, the keys written beside
 * each kept over its target's; what it holds stays as written. Throws
 * OpenAPISpecError for a reference to nothing, to no mapping, back to itself,
 * or through more than `MAX_SCHEMA_DEPTH` others. Calls `step` for each one
 * followed.
 */
export function resolved(document: JsonObject, node: unknown, step?: () => void): JsonObject {
  if (!isRecord(node)) throw new OpenAPISpecError('not a mapping')
  const seen: string[] = []
  let beside: JsonObject = {}
  let read = node
  while ('$ref' in read) {
    step?.()
    const { $ref: ref, ...own } = read
    const target = pointer(document, ref)
    if (seen.includes(ref as string))
      throw new OpenAPISpecError(`$ref '${seen[0] ?? ''}' refers back to itself`)
    if (seen.length === MAX_SCHEMA_DEPTH)
      throw new OpenAPISpecError(
        `$ref '${seen[0] ?? ''}' goes through more than ${String(MAX_SCHEMA_DEPTH)} others`,
      )
    if (!isRecord(target)) throw new OpenAPISpecError(`$ref '${String(ref)}' is not a mapping`)
    seen.push(ref as string)
    beside = { ...own, ...beside }
    read = target
  }
  return seen.length === 0 ? node : { ...read, ...beside }
}
