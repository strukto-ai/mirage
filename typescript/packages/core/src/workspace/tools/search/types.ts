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

import type { MCPTool } from '../../../commands/cli/mcp/types.ts'
import type { JsonValue } from '../../../types.ts'
import type { Activity } from '../../../utils/activity.ts'

export interface Operation {
  readonly sourceName: string
  readonly sourceDescription: string
  readonly kind: string
  readonly mcpTool?: MCPTool | undefined
  readonly shellEnabled?: boolean
  readonly owner?: Activity | undefined
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, JsonValue>>
  readonly definition: Readonly<Record<string, JsonValue>> | undefined
  /** What a program reads in a result's `structuredContent`; null when nothing says. */
  readonly resultSchema: Readonly<Record<string, JsonValue>> | null
  /** The command words that run it, the first naming the source it belongs to. */
  readonly words: readonly string[]
}

/** An eligible operation with the exact names of the requested interfaces. */
export interface Candidate<T> {
  value: T
  operation: Operation
  names: readonly string[]
}
