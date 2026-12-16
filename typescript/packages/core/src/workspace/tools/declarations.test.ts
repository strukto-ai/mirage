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

import { describe, expect, it } from 'vitest'
import type { JsonValue } from '../../types.ts'
import { declaration } from './declarations.ts'
import { ToolFunction, jsonWords } from './functions.ts'

function cli(schema: Record<string, JsonValue>): string {
  return declaration(
    new ToolFunction('mcp__orders__list', ['orders', 'list'], '', schema, jsonWords),
  )
}

describe('declaration', () => {
  it('describes weather with its typed return value', () => {
    const inputSchema = {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    }
    const tool = {
      name: 'get_weather',
      description: 'Return a sample temperature for Tokyo or Paris.',
      inputSchema,
      annotations: {},
      definition: {
        outputSchema: {
          type: 'object',
          additionalProperties: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        },
      },
    }
    const weather = new ToolFunction(
      'mcp__weather__get_weather',
      ['weather', tool.name],
      tool.description,
      inputSchema,
      jsonWords,
      null,
      tool,
    )
    expect(declaration(weather)).toBe(
      'Return a sample temperature for Tokyo or Paris.\n\n' +
        'exec tool declaration:\n```ts\n' +
        'declare const tools: { mcp__weather__get_weather(args: { city: string; }): ' +
        'Promise<CallToolResult<{ [key: string]: string | number; }>>; };\n```',
    )
  })

  it('preserves the Atlas deprecation and sorted argument comments', () => {
    const inputSchema = {
      type: 'object',
      properties: {
        path: { type: 'string' },
        tail: {
          type: 'number',
          description: 'If provided, returns only the last N lines of the file',
        },
        head: {
          type: 'number',
          description: 'If provided, returns only the first N lines of the file',
        },
      },
      required: ['path'],
    }
    const tool = {
      name: 'read_file',
      description:
        'Read the complete contents of a file as text. DEPRECATED: Use read_text_file instead.',
      inputSchema,
      annotations: {},
      definition: {
        outputSchema: {
          type: 'object',
          properties: { content: { type: 'string' } },
          required: ['content'],
        },
      },
    }
    const read = new ToolFunction(
      'mcp__atlas__read_file',
      ['atlas', tool.name],
      tool.description,
      inputSchema,
      jsonWords,
      null,
      tool,
    )
    expect(declaration(read)).toBe(
      'Read the complete contents of a file as text. DEPRECATED: Use read_text_file instead.\n\n' +
        'exec tool declaration:\n```ts\n' +
        'declare const tools: { mcp__atlas__read_file(args: {\n' +
        '  // If provided, returns only the first N lines of the file\n' +
        '  head?: number;\n' +
        '  path: string;\n' +
        '  // If provided, returns only the last N lines of the file\n' +
        '  tail?: number;\n' +
        '}): Promise<CallToolResult<{ content: string; }>>; };\n```',
    )
  })

  it('describes a CLI and quotes nonidentifier properties', () => {
    const text = cli({
      properties: {
        'sort-by': { enum: ['name', 'size', 'name'], description: 'Sort\nby\r\nfield\u2028only' },
        ids: { type: 'array', items: { type: ['integer', 'null'] } },
        'x`\nx': { const: 'x`' },
        filter: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
        unknown: { $ref: '#/definitions/missing' },
      },
    })
    expect(text).toContain('  // Sort by field only\n  "sort-by"?: "name" | "size";')
    expect(text).toContain('ids?: Array<number | null>;')
    expect(text).toContain('"x\\u0060\\nx"?: "x\\u0060";')
    expect(text).toContain('filter?: boolean | string;')
    expect(text).toContain('unknown?: unknown;')
    expect(text).toContain('Promise<CallToolResult>;')
    expect(cli({ type: 'object' })).toContain('args: { [key: string]: unknown; }')
  })

  it('bounds unknown, oversized and recursive schemas', () => {
    const invalid: Record<string, JsonValue>[] = [
      { enum: [{ name: 'x' }] },
      { const: Number.POSITIVE_INFINITY },
      { enum: Array.from({ length: 1000 }, (_, n) => n) },
      { type: Array.from({ length: 1000 }, () => 'string') },
      { properties: { ['x'.repeat(20_000)]: { type: 'string' } } },
      { const: 'x'.repeat(20_000) },
      { type: 'object', properties: { very_long: { description: '猫'.repeat(6000) } } },
      {
        type: 'object',
        properties: Object.fromEntries(Array.from({ length: 1000 }, (_, n) => [String(n), {}])),
      },
    ]
    for (const schema of invalid) expect(cli(schema)).toContain('(args: unknown)')
    const recursive: Record<string, JsonValue> = { type: 'array' }
    recursive.items = recursive
    expect(cli(recursive).length).toBeLessThan(300)
  })
})
