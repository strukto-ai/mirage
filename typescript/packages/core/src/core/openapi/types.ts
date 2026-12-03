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

export type Location = 'path' | 'query' | 'header' | 'body' | 'body_whole'

/**
 * Where one key of a command's JSON object goes in the request: `path`,
 * `query` or `header` for a param, `body` for a property of the body object,
 * `body_whole` for the whole body. `name` is the param's or property's own.
 */
export interface OpenAPIBinding {
  readonly key: string
  readonly location: Location
  readonly name: string
  /** How a param's value is written (`form`, `deepObject`, `pipeDelimited`, `spaceDelimited` in the query, `simple` in the path or a header); null for the body. */
  readonly style: string | null
  /** Whether a list or object spreads over several keys (`form`) or values (`simple`). */
  readonly explode: boolean
}

/**
 * One operation as the command it becomes: its subcommand, the spec's
 * operationId (null without one), summary then
 * description, upper-case method, path template, the JSON schema of its
 * flattened object, where each key goes, and its body's media type as the
 * spec writes it, JSON or a form (null for none).
 */
export interface OpenAPIOperation {
  readonly name: string
  readonly operationId: string | null
  readonly description: string
  readonly method: string
  readonly path: string
  readonly inputSchema: Readonly<Record<string, JsonValue>>
  readonly bindings: readonly OpenAPIBinding[]
  readonly body: string | null
}

/**
 * What a CLI is built from: the spec's title, its selected operations that
 * became commands, and those that did not as name and why, each in order.
 */
export interface OpenAPISource {
  readonly title: string
  readonly operations: readonly OpenAPIOperation[]
  /** Each subcommand takes one option per argument instead of one JSON object. */
  readonly flags?: boolean
  readonly skipped?: readonly (readonly [string, string])[]
}

/**
 * One call's request before the base URL and auth: the filled, encoded path,
 * query pairs, header params, and the JSON body (sent when `hasBody`, even
 * null) or the form's pairs (null to send none).
 */
export interface OpenAPIRequest {
  readonly path: string
  readonly query: readonly (readonly [string, string])[]
  readonly headers: Readonly<Record<string, string>>
  readonly jsonBody: JsonValue
  readonly form: readonly (readonly [string, string])[] | null
  readonly hasBody: boolean
}
