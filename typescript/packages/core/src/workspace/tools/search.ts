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

import { openStreamSync } from '../../rs/stream.ts'
import { FunctionError } from '../../runtime/errors.ts'
import type { JsonValue } from '../../types.ts'
import { isRecord } from '../../utils/records.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { PREFIX, SEARCH_LIMIT } from './constants.ts'
import { declaration, identifier, type Operation } from './declarations.ts'

const DEC = new TextDecoder()

export const SEARCH_DESCRIPTION = [
  'Use `await tools.tool_search({query: "..."})` to rank tools.',
  'Inspect the TypeScript declaration before calling `tools[match.name](args)`.',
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

function part(text: string): string[] {
  const trimmed = text.trim()
  return trimmed ? [trimmed] : []
}

function schemaParts(schema: Readonly<Record<string, JsonValue>>, depth = 0): string[] {
  if (depth > 16) return []
  const parts = typeof schema.description === 'string' ? part(schema.description) : []
  const props = schema.properties
  if (isRecord(props)) {
    for (const [key, value] of Object.entries(props)) {
      parts.push(...part(key))
      if (isRecord(value)) parts.push(...schemaParts(value, depth + 1))
    }
  }
  if (isRecord(schema.items)) parts.push(...schemaParts(schema.items, depth + 1))
  const branches = schema.anyOf
  if (Array.isArray(branches)) {
    for (const branch of branches) {
      if (isRecord(branch)) parts.push(...schemaParts(branch, depth + 1))
    }
  }
  return parts
}

/**
 * The text Codex's tool search ranks a tool by. An MCP server's tool reads as
 * Codex reads an MCP tool: its qualified name, the name it is called by, the
 * server's own name for it, its source, title and description and the names of
 * its arguments. Any other tool reads as Codex reads a function: its name, the
 * name with spaces for underscores, its description and each description and
 * property name in its schema. Mirrors Python's `search_text`.
 */
export function searchText(fn: Operation): string {
  const tool = fn.tool
  if (tool === undefined) {
    return [
      ...part(fn.name),
      ...part(fn.name.replaceAll('_', ' ')),
      ...part(fn.description),
      ...schemaParts(fn.inputSchema),
    ].join(' ')
  }
  const source = fn.sourceName ?? fn.words[0] ?? ''
  const title = tool.definition?.title
  const props = tool.inputSchema.properties
  return [
    identifier(PREFIX, source, tool.name),
    fn.name,
    tool.name,
    source,
    ...(typeof title === 'string' ? part(title) : []),
    ...part(tool.description),
    ...(isRecord(props) ? Object.keys(props).sort(compareCodePoints) : []),
  ].join(' ')
}

/** Each lone surrogate as U+FFFD, so the text crosses to the stream as JSON. */
function wellFormed(text: string): string {
  return text.replace(
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
    '�',
  )
}

/**
 * The keys of the tools whose search text holds a word of the query, best
 * first, as Codex's tool search ranks them: BM25 over each `searchText`, its
 * words lower-cased, split at Unicode word boundaries, stemmed in English and
 * common words skipped. Equal scores keep key order.
 */
export function rank(functions: ReadonlyMap<string, Operation>, query: string): string[] {
  const entries = [...functions].sort(([a], [b]) => compareCodePoints(a, b))
  const stream = openStreamSync('tool_search', {
    documents: entries.map(([, fn]) => wellFormed(searchText(fn))),
    query: wellFormed(query),
  })
  try {
    const ranked = JSON.parse(DEC.decode(stream.finish())) as number[]
    return ranked.flatMap((index) => entries[index]?.[0] ?? [])
  } finally {
    stream.close()
  }
}

/**
 * The query, trimmed, and the limit every tool search takes: a query of 1 to
 * 256 characters and a whole limit from 1 to 100. Throws an Error naming the
 * one out of its range.
 */
export function checked(query: unknown, limit: unknown): [string, number] {
  if (typeof query !== 'string' || !query.trim() || Array.from(query).length > 256)
    throw new Error('query must contain 1 to 256 characters')
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('limit must be an integer from 1 to 100')
  return [query.trim(), limit]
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
  return rank(functions, query)
    .slice(0, limit)
    .flatMap((key) => functions.get(key) ?? [])
}

/** Find tools for a Codex JavaScript program, each answered as the declaration ALL_TOOLS gives it. */
export function search(
  functions: ReadonlyMap<string, Operation>,
  args: Readonly<Record<string, JsonValue>>,
): JsonValue {
  return { tools: ranked(functions, args).map(entry) }
}

/** Find tools for a program, each answered as its MCP definition. */
export function definitions(
  functions: ReadonlyMap<string, Operation>,
  args: Readonly<Record<string, JsonValue>>,
): JsonValue {
  return {
    tools: ranked(functions, args).map(
      (fn) =>
        fn.definition ?? {
          name: fn.name,
          description: fn.description,
          inputSchema: fn.inputSchema,
        },
    ),
  }
}
