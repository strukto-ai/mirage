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
import { asArray } from '../../utils/records.ts'
import { FORM_MEDIA, JSON_MEDIA, MULTIPART_MEDIA } from './constants.ts'
import { bodyKind } from './media.ts'
import { resolved } from './pointer.ts'

/** The OpenAPI styles of the list formats no comma joins; any other format keeps its name, which no style has. */
const STYLES: ReadonlyMap<string, string> = new Map([
  ['ssv', 'spaceDelimited'],
  ['pipes', 'pipeDelimited'],
])

/** A parameter's own keys. Swagger writes its schema's keys among them. */
const PARAMETER_KEYS: ReadonlySet<string> = new Set([
  'name',
  'in',
  'required',
  'collectionFormat',
  'allowEmptyValue',
])

/** How a parameter's list is written, as an OpenAPI `style` and `explode`. */
function styled(param: JsonObject): JsonObject {
  if (param.type !== 'array') return {}
  const format = typeof param.collectionFormat === 'string' ? param.collectionFormat : 'csv'
  if (format === 'multi') return { style: 'form', explode: true }
  if (format === 'csv' && (param.in === 'path' || param.in === 'header')) return { explode: false }
  return { style: format === 'csv' ? 'form' : (STYLES.get(format) ?? format), explode: false }
}

/** A parameter's schema; a file's is a binary string. */
function schemaOf(param: JsonObject): JsonObject {
  const own = Object.entries(param).filter(([key]) => !PARAMETER_KEYS.has(key))
  const schema: JsonObject = Object.fromEntries(own)
  return schema.type === 'file' ? { ...schema, type: 'string', format: 'binary' } : schema
}

/** The media types an operation names, else the document's, else JSON, each with `entry`. */
function contentOf(
  document: JsonObject,
  op: JsonObject,
  key: 'consumes' | 'produces',
  entry: JsonObject,
): JsonObject {
  const named = asArray(op[key] ?? document[key]).filter((media) => typeof media === 'string')
  return Object.fromEntries((named.length > 0 ? named : [JSON_MEDIA]).map((type) => [type, entry]))
}

/** The body a form's fields make: multipart where one is a file, or the operation takes no other form. */
function formBody(content: JsonObject, fields: readonly JsonObject[]): JsonObject {
  const kinds = Object.keys(content).map(bodyKind)
  const multipart =
    fields.some((field) => field.type === 'file') ||
    (kinds.includes('multipart') && !kinds.includes('form'))
  const required = fields.filter((field) => field.required === true).map((field) => field.name)
  const named = (valueOf: (field: JsonObject) => JsonObject): JsonObject =>
    Object.fromEntries(fields.map((field) => [String(field.name), valueOf(field)]))
  const schema = { type: 'object', properties: named(schemaOf), required }
  return {
    required: required.length > 0,
    content: {
      [multipart ? MULTIPART_MEDIA : FORM_MEDIA]: { schema, encoding: named(styled) },
    },
  }
}

/**
 * A Swagger 2.0 operation's request as OpenAPI 3.0 writes one, its path's
 * parameters joined with its own: a `body` parameter, or the `formData` ones
 * together, become its `requestBody`, and every other takes its keywords
 * under `schema`. Schemas keep their references and their keywords.
 */
export function upgraded(document: JsonObject, item: JsonObject, op: JsonObject): JsonObject {
  const parameters: JsonObject[] = []
  const fields = new Map<string, JsonObject>()
  const out: JsonObject = { ...op, parameters }
  for (const raw of [...asArray(item.parameters), ...asArray(op.parameters)]) {
    const param = resolved(document, raw)
    const { name, in: location, description, required } = param
    if (location === 'formData') fields.set(String(name), param)
    else if (location === 'body') {
      const content = contentOf(document, op, 'consumes', { schema: param.schema })
      out.requestBody = { description, required, content }
    } else {
      const schema = schemaOf(param)
      parameters.push({ name, in: location, description, required, schema, ...styled(param) })
    }
  }
  if (fields.size > 0)
    out.requestBody = formBody(contentOf(document, op, 'consumes', {}), [...fields.values()])
  return out
}

/** A Swagger 2.0 answer's `content`, as OpenAPI 3.0 writes it: its schema under each type the operation produces. */
export function answerContent(
  document: JsonObject,
  op: JsonObject,
  answer: JsonObject,
): JsonObject {
  return contentOf(document, op, 'produces', { schema: answer.schema })
}
