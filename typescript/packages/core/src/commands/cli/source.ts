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

import { compactJsonText } from '../../core/render/json.ts'
import type { JsonValue } from '../../types.ts'
import { Argument, CommandSpec } from '../spec/types.ts'

/**
 * A subcommand taking one JSON object: the description's first line, then
 * the rest and the object's compact schema as its epilog; past `limit`
 * characters the schema is cut and the heading says so.
 */
export function jsonLeaf(
  name: string,
  description: string,
  schema: Readonly<Record<string, JsonValue>>,
  help: string,
  limit: number | null = null,
): CommandSpec {
  const text = description.trim()
  const cut = text.indexOf('\n')
  const first = cut === -1 ? text : text.slice(0, cut)
  const rest = cut === -1 ? '' : text.slice(cut + 1)
  const chars = Array.from(compactJsonText(schema))
  const cutSchema = limit !== null && chars.length > limit
  const heading = cutSchema
    ? `JSON arguments (schema, cut at ${String(limit)} of ${String(chars.length)} characters):`
    : 'JSON arguments (schema):'
  const shown = (cutSchema ? chars.slice(0, limit) : chars).join('')
  return new CommandSpec({
    name,
    description: first,
    epilog: `${rest.trim()}\n\n${heading}\n${shown}`.trimStart(),
    arguments: [new Argument('JSON', { nargs: '?', help })],
  })
}

/**
 * Why the subcommands some named things become cannot share one CLI: a name
 * that reads as an option, or two that become one; null when every one is
 * usable. `names` holds each thing's own name and its subcommand, in order.
 */
export function commandClash(
  names: readonly (readonly [string, string])[],
  noun: string,
): string | null {
  const seen = new Map<string, string>()
  for (const [own, command] of names) {
    if (command.startsWith('-')) return `${noun} '${own}' would become the option '${command}'`
    const first = seen.get(command)
    if (first !== undefined) return `${noun}s '${first}' and '${own}' both become '${command}'`
    seen.set(command, own)
  }
  return null
}
