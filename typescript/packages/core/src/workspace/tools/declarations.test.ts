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

const DEFS: Record<string, JsonValue> = {
  Date: { type: 'object', properties: { year: { type: 'integer' } }, required: ['year'] },
  'a/b~1c d': { type: 'string' },
  '%FF': { type: 'string' },
  '%41%': { type: 'string' },
  Alias: { $ref: '#/$defs/Date' },
  Node: {
    type: 'object',
    properties: {
      kids: { type: 'array', items: { $ref: '#/$defs/Node' } },
      name: { type: 'string' },
    },
  },
  Choice: { anyOf: [{ type: 'number' }, { type: 'string' }] },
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
      {
        $ref: '#/$defs/0',
        $defs: {
          ...Object.fromEntries(
            Array.from({ length: 20 }, (_, n) => [String(n), { $ref: `#/$defs/${String(n + 1)}` }]),
          ),
          20: { type: 'string' },
        },
      },
    ]
    for (const schema of invalid) expect(cli(schema)).toContain('(args: unknown)')
    const recursive: Record<string, JsonValue> = { type: 'array' }
    recursive.items = recursive
    expect(cli(recursive).length).toBeLessThan(300)
  })

  it.each<[Record<string, JsonValue>, string]>([
    [{ $ref: '#/$defs/Date' }, '{ year: number; }'],
    [{ anyOf: [{ $ref: '#/$defs/Date' }, { type: 'null' }] }, '{ year: number; } | null'],
    [{ $ref: '#/$defs/a~1b~01c%20d' }, 'string'],
    [{ $ref: '#%2F$defs%2FDate' }, '{ year: number; }'],
    [{ $ref: '#/$defs/%FF' }, 'string'],
    [{ $ref: '#/$defs/%41%' }, 'string'],
    [{ $ref: '#/$defs/Alias' }, '{ year: number; }'],
    [{ $ref: '#/$defs/Choice/anyOf/1' }, 'string'],
    [{ $ref: '#/$defs/Choice/anyOf/2' }, 'unknown'],
    [{ $ref: `#/$defs/Choice/anyOf/${'9'.repeat(5000)}` }, 'unknown'],
    [{ $ref: '#/$defs/Choice/anyOf/length' }, 'unknown'],
    [{ $ref: '#/$defs/Node' }, '{ kids?: Array<unknown>; name?: string; }'],
    [{ $ref: '#' }, '{ v?: unknown; }'],
    [{ $ref: '#Date' }, 'unknown'],
    [{ $ref: 7, allOf: 7, type: 'string' }, 'string'],
    [{ $ref: '#/$defs/Gone', type: 'string' }, 'string'],
    [
      { $ref: '#/$defs/Date', properties: { zone: { $ref: '#/$defs/Date' } } },
      '{ year: number; } & { zone?: { year: number; }; }',
    ],
    [
      { allOf: [{ $ref: '#/$defs/Date' }], type: 'object' },
      '{ year: number; } & { [key: string]: unknown; }',
    ],
    [
      { allOf: [{ type: 'string' }, { enum: ['cash', null] }], type: 'string' },
      'string & ("cash" | null)',
    ],
    [
      { allOf: [{ $ref: '#/$defs/Date' }], oneOf: [{ type: 'string' }, { type: 'null' }] },
      '{ year: number; } & (string | null)',
    ],
    [{ allOf: [{ $ref: '#/$defs/Choice' }, { minLength: 1 }] }, 'number | string'],
    [{ allOf: [{ minLength: 1 }] }, 'unknown'],
  ])('follows references and allOf in %j', (schema, expected) => {
    const text = cli({ properties: { v: schema }, $defs: DEFS })
    expect(text).toContain(`(args: { v?: ${expected}; })`)
  })

  it('follows references in the output schema', () => {
    const inputSchema = { type: 'object' }
    const outputSchema = {
      type: 'object',
      properties: { start: { $ref: '#/$defs/Date' } },
      $defs: DEFS,
    }
    const tool = {
      name: 'next',
      description: '',
      inputSchema,
      annotations: {},
      definition: { outputSchema },
    }
    const next = new ToolFunction(
      'mcp__cal__next',
      ['cal', 'next'],
      '',
      inputSchema,
      jsonWords,
      null,
      tool,
    )
    expect(declaration(next)).toContain('CallToolResult<{ start?: { year: number; }; }>')
  })

  it('never lets references crowd out plain arguments', () => {
    const wide = {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 300 }, (_, n) => [`k${String(n)}`, { type: 'string' }]),
      ),
    }
    const text = cli({
      properties: {
        a: { $ref: '#/$defs/Alias' },
        b: { $ref: '#/$defs/Wide' },
        z: { enum: Array.from({ length: 400 }, (_, n) => n) },
      },
      $defs: { Alias: { $ref: '#/$defs/Wide' }, Wide: wide },
    })
    expect(text).toContain('a?: { k0?: string;')
    expect(text).toContain('b?: unknown;')
    expect(text).toContain('398 | 399;')
  })

  it('keeps the plain type when references make it oversized', () => {
    const long = {
      type: 'object',
      properties: { x: { description: 'y'.repeat(9000), type: 'string' } },
    }
    const text = cli({
      properties: {
        a: { $ref: '#/$defs/Long' },
        b: { $ref: '#/$defs/Long' },
        id: { type: 'string' },
      },
      $defs: { Long: long },
    })
    expect(text).toContain('(args: { a?: unknown; b?: unknown; id?: string; })')
  })
})
