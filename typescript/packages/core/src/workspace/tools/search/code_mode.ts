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

import { FunctionError } from '../../../runtime/errors.ts'
import type { JsonValue } from '../../../types.ts'
import { SEARCH_LIMIT } from '../constants.ts'
import { declaration } from '../declarations.ts'
import { checked, rank } from './query.ts'
import type { Operation } from './types.ts'
import { compareCodePoints } from '../../../stdlib/str.ts'

export const SEARCH_DESCRIPTION = [
  'Search by source, operation or parameter with',
  '`const matches = await tools.tool_search({ query: "linear create issue", limit: 8 })`.',
  'Choose a match from `matches.tools`. Read its TypeScript declaration',
  'in `match.description`. Use the exact name in `await tools[match.name](args)`',
  'with one plain JSON object.',
  '',
  'exec tool declaration:',
  '```ts',
  'declare const tools: { tool_search(args: {',
  '  // Maximum number of tools to return. Defaults to 8.',
  '  limit?: number;',
  '  // Search query for deferred tools.',
  '  query: string;',
  '}): Promise<{ tools: Array<{ description: string; name: string; }>; }>; };',
  '```',
].join('\n')

function entry(fn: Operation): { name: string; description: string } {
  return { name: fn.name, description: declaration(fn) }
}

/** All session-visible declarations for a Codex JavaScript program. */
export function catalog(functions: ReadonlyMap<string, Operation>): JsonValue[] {
  const entries = [...functions.values()]
    .sort((a, b) => compareCodePoints(a.name, b.name))
    .map(entry)
  entries.push({ name: 'tool_search', description: SEARCH_DESCRIPTION })
  return entries
}

function ranked(
  functions: ReadonlyMap<string, Operation>,
  args: Readonly<Record<string, JsonValue>>,
): Operation[] {
  if (Object.keys(args).some((key) => key !== 'query' && key !== 'limit'))
    throw new FunctionError('tool_search', 'tool_search: unexpected argument')
  let query: string
  let limit: number
  try {
    ;[query, limit] = checked(args.query, args.limit === undefined ? SEARCH_LIMIT : args.limit)
  } catch (error) {
    throw new FunctionError('tool_search', `tool_search: ${(error as Error).message}`)
  }
  return rank(functions, query, limit)
}

/** Find tools for a Codex JavaScript program, each answered as the declaration ALL_TOOLS gives it. */
export function search(
  functions: ReadonlyMap<string, Operation>,
  args: Readonly<Record<string, JsonValue>>,
): JsonValue {
  return { tools: ranked(functions, args).map(entry) }
}

function definition(fn: Operation, detach = true): JsonValue {
  const original = fn.definition
  if (original === undefined) {
    return {
      name: fn.name,
      description: fn.description,
      inputSchema: detach ? structuredClone(fn.inputSchema) : { ...fn.inputSchema },
    }
  }
  const known = fn.resultSchema === null ? original : { ...original, outputSchema: fn.resultSchema }
  return {
    ...(detach ? structuredClone(known) : known),
    description: original.description ?? fn.description,
  }
}

/** Find tools for a program, each answered as its MCP definition. */
export function definitions(
  functions: ReadonlyMap<string, Operation>,
  args: Readonly<Record<string, JsonValue>>,
): JsonValue {
  return { tools: ranked(functions, args).map((fn) => definition(fn)) }
}

/**
 * Every tool a Codex Python program can call, each as the MCP definition its
 * `tool_search` hit gives, for `ALL_TOOLS`.
 */
export function listing(functions: ReadonlyMap<string, Operation>, detach = true): JsonValue[] {
  return [...functions.values()]
    .sort((a, b) => compareCodePoints(a.name, b.name))
    .map((fn) => definition(fn, detach))
}
