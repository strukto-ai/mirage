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

import type { CodeRuntime } from '../../runtime/types.ts'

/** The command `code_execute` runs a program through on each sandbox. Mirrors Python's INTERPRETERS. */
export const INTERPRETERS: Readonly<Record<CodeRuntime, string>> = {
  monty: 'python3',
  quickjs: 'node',
}

/** The session's built-in tools, in the order the entry points list them. */
export const TOOL_NAMES = [
  'shell',
  'read',
  'write',
  'edit',
  'ls',
  'grep',
  'glob',
  'code_execute',
] as const

/** Reserve these names for the MCP server even when management is disabled. */
export const MCP_TOOL_NAMES = ['tools_list', 'tools_search', 'tools_add', 'tools_remove'] as const

/** How many matches a tool search answers when no limit is given. */
export const SEARCH_LIMIT = 8

/** Prefix for generated names and disambiguated MCP tools. */
export const PREFIX = 'mcp'
