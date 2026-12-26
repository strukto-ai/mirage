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

import type { BackendClient } from '../../core/api/base.ts'
import type { CLI, StructuredSource } from '../../commands/cli/types.ts'
import type { GraphQLConfig } from '../../core/graphql/config.ts'
import type { MCPConfig } from '../../core/mcp/config.ts'
import type { OpenAPIConfig } from '../../core/openapi/config.ts'
import type { IOResult } from '../../io/types.ts'
import type { CodeRuntime } from '../../runtime/types.ts'
import type { JsonValue } from '../../types.ts'
import type { Activity } from '../../utils/activity.ts'

/** Dispatch name and enabled interfaces after resolving source defaults. */
export interface ResolvedToolInterfaces {
  readonly codeMode: boolean
  readonly mcp: boolean
  readonly shell: boolean
  readonly alias: string
}

/** One prepared tool, keyed by source name independently of its shell alias. */
export interface ToolRegistration {
  readonly spec: string | CLI | StructuredSource
  readonly config?: Record<string, unknown> | null
  readonly interfaces?: ResolvedToolInterfaces
}

/**
 * One installed CLI: a head word bound to a program tree.
 *
 * The installed name is the dispatch key, not the spec's own name: two
 * installations of the same spec under different names (two accounts)
 * are two independent entries whose help and errors attribute to their
 * installed head. `config` is the installation's validated configModel
 * output, null when the spec declares none; every leaf fn gets `client`.
 * `activity` counts the lines running on the install and the output streams
 * they handed back; removal waits for it before closing `client`.
 */
export interface CLIInstall {
  readonly name: string
  readonly cli: CLI
  readonly config: unknown
  readonly client: BackendClient
  readonly activity: Activity
  /** Expose functions in Code Mode. Machine programs require opt-in. */
  readonly codeMode?: boolean
  /** Expose this install's operations as individual MCP tools. Defaults to false. */
  readonly mcp?: boolean
  /** Expose the head word in the virtual shell. Defaults to true. */
  readonly shellEnabled?: boolean
  /** Original tool key when the command has a different name. */
  readonly sourceName?: string
}

/** A generated tool call bound to the installation that supplied it. */
export interface CLIInvocation {
  readonly activity: Activity
  readonly argv: readonly string[]
}

/** Run a generated CLI line, optionally bound to an installation. */
export type CLIShell = (
  line: string,
  cliCall?: CLIInvocation,
  signal?: AbortSignal,
) => Promise<IOResult>

/** A tool source that needs no command tree. */
export interface StructuredInstall {
  readonly name: string
  readonly sourceName?: string
  readonly source: StructuredSource
  readonly config: MCPConfig | GraphQLConfig | OpenAPIConfig
  readonly client: BackendClient
  readonly activity: Activity
  readonly codeMode: boolean
  readonly mcp: boolean
}

export type ToolInstall = CLIInstall | StructuredInstall

export interface ToolSourceSummary {
  name: string
  kind: string
  cli: string | null
  mcp: boolean
  code_mode: boolean
}

export interface ToolMatch {
  source: string
  description: string
  inputSchema: Readonly<Record<string, JsonValue>>
  readOnlyHint: boolean
  outputSchema?: Readonly<Record<string, JsonValue>>
  cli?: string
  mcp?: string
  code_mode?: Partial<Record<CodeRuntime, string>>
}
