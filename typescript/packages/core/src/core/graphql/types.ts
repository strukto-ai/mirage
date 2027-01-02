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

/**
 * One operation as a command. `document` is all a call sends: the operation
 * and the fragments it uses. A generated operation's ends where the fields it
 * asks for begin: `selection` is those a call gets unless its `select` input
 * names others, and null for an operation the host wrote.
 */
export interface GraphQLOperation {
  readonly name: string
  /** Its exact name, for `operationName`. */
  readonly operationId: string
  readonly description: string
  readonly document: string
  readonly selection: string | null
  /** Whether it is a mutation. */
  readonly write: boolean
  readonly inputSchema: Readonly<Record<string, JsonValue>>
  /** What its answer's data holds, for whoever reads the tool's types. */
  readonly outputSchema: Readonly<Record<string, JsonValue>> | null
}

/** What a CLI is built from: the document its operations come from, or the endpoint they were generated from, and those operations in order. */
export interface GraphQLSource {
  readonly document: string
  readonly operations: readonly GraphQLOperation[]
}

/** What one call answered: its data, and what the service said went wrong beside it. */
export interface GraphQLAnswer {
  readonly data: Record<string, JsonValue>
  readonly errors: string | null
}
