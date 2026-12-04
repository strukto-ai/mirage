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

/** Operations one spec may select. */
export const MAX_OPERATIONS = 1024
/** Schema nodes one operation's params and body may expand to. */
export const MAX_SCHEMA_NODES = 100_000
/** Schema nodes all selected operations together may expand to. */
export const MAX_SPEC_NODES = 1_000_000
/** Characters of a string that count as one more schema node. */
export const NODE_CHARS = 64
/** How deep an operation's schemas may nest, counting each $ref hop. */
export const MAX_SCHEMA_DEPTH = 256
/** Schema keys whose values are instance data, never references. */
export const LITERAL_KEYS: ReadonlySet<string> = new Set([
  'example',
  'examples',
  'default',
  'const',
  'enum',
])
/** Schema keys whose values map names to schemas, any name allowed. */
export const MAP_KEYS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  '$defs',
  'definitions',
])
/** Bytes one reply may carry. */
export const MAX_REPLY = 16 * 1024 * 1024
/** The methods an OpenAPI path item may hold, in the order it lists them. */
export const METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const
/** Header params OpenAPI says are ignored; the client sets them itself. */
export const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'content-type',
  'authorization',
])
/** The parameter styles the CLI writes, by where the parameter goes. */
export const STYLES: Readonly<Record<string, ReadonlySet<string>>> = {
  path: new Set(['simple']),
  query: new Set(['form', 'spaceDelimited', 'pipeDelimited', 'deepObject']),
  header: new Set(['simple']),
}
/** The body media types the CLI sends. */
export const JSON_MEDIA = 'application/json'
export const FORM_MEDIA = 'application/x-www-form-urlencoded'
