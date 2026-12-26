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

import { STRUKTO } from '../../resources/constants.ts'
import type { SecretRef } from '../../secrets/config.ts'
import { isConfigPointer } from '../../secrets/sources.ts'
import { isPlainObject } from '../../utils/records.ts'

import type { ToolOptions, ToolSource } from '../../tools/types.ts'

/**
 * An MCP source a machine runs over stdio, as its `command`, `args` and `cwd`
 * when set; null for any other source. Each may name a saved tool's field
 * (`{from: strukto, ref, key}`), which the server fills in before the
 * workspace builds. Mirrors Python's `stdio_command`.
 */
export function stdioCommand(source: unknown): {
  command: string | SecretRef
  args: string[] | SecretRef
  cwd?: string | SecretRef
} | null {
  const ref = isPlainObject(source) ? source.mcp : undefined
  if (!isPlainObject(ref) || !('command' in ref)) return null
  if (Object.keys(ref).some((key) => !['command', 'args', 'cwd'].includes(key)))
    throw new Error("an MCP server's command takes only command, args and cwd")
  const { command, args = [], cwd = '' } = ref
  if (!saved(command) && (typeof command !== 'string' || command.trim() === ''))
    throw new Error("an MCP server's command must not be empty")
  if (!saved(args) && (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')))
    throw new Error("an MCP server's args must be a list of strings")
  if (!saved(cwd) && typeof cwd !== 'string')
    throw new Error("an MCP server's cwd must be a string")
  const found = { command, args: saved(args) ? args : [...args] }
  return 'cwd' in ref ? { ...found, cwd } : found
}

/** Whether a value names a saved entry's field (`{from: strukto, ref, key}`). */
function saved(value: unknown): value is SecretRef {
  return isConfigPointer(value) && (value as { from: unknown }).from === STRUKTO
}

/** One registration shared by shell commands, MCP and Code Mode. */
export interface ToolBlock<
  Source extends ToolSource | 'mcp' | 'openapi' = ToolSource | 'mcp' | 'openapi',
> extends Omit<ToolOptions, 'auth'> {
  source: Source
}
