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

/** One named query as a command, with its variables and known response keys. */
export interface GraphQLOperation {
  readonly name: string
  /** The query's exact name for operationName. */
  readonly operationId: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, JsonValue>>
  /** The same variables with IDs read as text. */
  readonly flagSchema: Readonly<Record<string, JsonValue>>
  readonly outputSchema: Readonly<Record<string, JsonValue>> | null
}

/** The original document including fragments, with queries in document order. */
export interface GraphQLSource {
  readonly document: string
  readonly operations: readonly GraphQLOperation[]
  /** Public schema used to type the results. */
  readonly schemaSdl?: string
}
