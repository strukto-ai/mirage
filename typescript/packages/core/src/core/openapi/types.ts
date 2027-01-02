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

export type Location = 'path' | 'query' | 'header' | 'cookie' | 'body' | 'body_whole'

/**
 * Where one key of a command's JSON object goes in the request: `path`,
 * `query`, `header` or `cookie` for a param, `body` for a property of the
 * body object, `body_whole` for the whole body. `name` is the param's or
 * property's own.
 */
export interface OpenAPIBinding {
  readonly key: string
  readonly location: Location
  readonly name: string
  /**
   * How a param's value is written (`form`, `deepObject`, `pipeDelimited`,
   * `spaceDelimited` in the query, `simple` in the path or a header, `form`
   * in a cookie, `json` for a param the spec writes as JSON `content`);
   * `file` for a workspace file, a multipart part or the whole body; null for
   * any other body input.
   */
  readonly style: string | null
  /** Whether a list or object spreads over several keys (`form`) or values (`simple`). */
  readonly explode: boolean
  /** The media type a multipart part is sent as, from its property's `encoding.contentType`; absent or null for the part's own default. */
  readonly contentType?: string | null
}

/**
 * One operation as the command it becomes: its subcommand, the spec's
 * operationId (null without one), summary then
 * description, upper-case method, path template, the JSON schema of its
 * flattened object, where each key goes, and its body's media type as the
 * spec writes it: JSON, a form, multipart, or any other, sent as the text or
 * the file given (null for none).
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
  /** Schema of an unambiguous JSON success response, when declared. */
  readonly outputSchema?: Readonly<Record<string, JsonValue>> | null
}

/** What a CLI is built from: the spec's title and its selected operations that became commands, in order. */
export interface OpenAPISource {
  readonly title: string
  readonly operations: readonly OpenAPIOperation[]
}

/**
 * One part of a multipart body: the form field, its bytes, the file's name
 * for a file part, and its media type (null sends none, which reads as
 * text).
 */
export interface OpenAPIPart {
  readonly name: string
  readonly data: Uint8Array
  readonly filename: string | null
  readonly contentType: string | null
}

/**
 * One call's request before the base URL and auth: the filled, encoded path,
 * the query pairs, header params, and the JSON body (sent when `hasBody`, even
 * null) or the form's pairs (null to send none); query and form pairs come
 * percent-encoded. A multipart body's `parts`, and any other type's `raw`
 * bytes, are null to send none.
 */
export interface OpenAPIRequest {
  readonly path: string
  readonly query: readonly (readonly [string, string])[]
  readonly headers: Readonly<Record<string, string>>
  readonly jsonBody: JsonValue
  readonly form: readonly (readonly [string, string])[] | null
  readonly hasBody: boolean
  readonly parts: readonly OpenAPIPart[] | null
  readonly raw: Uint8Array | null
}

/** A file a tool call answered with: where it is, its media type and its bytes. */
export interface OpenAPIFile {
  readonly url: string
  readonly mediaType: string
  readonly data: Uint8Array
}

/**
 * What one call answered: its body, and its headers, names lower case, a
 * repeated header's values joined by `, `.
 */
export interface OpenAPIAnswer {
  readonly body: Uint8Array
  readonly headers: Readonly<Record<string, string>>
}
