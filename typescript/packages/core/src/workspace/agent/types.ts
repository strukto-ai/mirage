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
import type { codeExecuteInput } from './descriptions.ts'

export interface ToolResult {
  [key: string]: unknown
  content: { type: 'text'; text: string }[]
  isError?: boolean
  cellId?: string
  mcp?: Record<string, JsonValue>
}

/** One operation, with its MCP name, input schema and session-bound handler. */
export interface MCPTool {
  readonly definition?: Readonly<Record<string, JsonValue>>
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, JsonValue>>
  readonly execute: (
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ) => Promise<ToolResult>
}

/** A session's code tool for SDKs that accept JSON Schema and a handler. */
export interface CodeTool extends MCPTool {
  readonly name: 'code_execute'
  readonly rawJs: boolean
  readonly wait: MCPTool
  readonly inputSchema: ReturnType<typeof codeExecuteInput>
}
