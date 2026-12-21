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

import { expect, it } from 'vitest'
import { FunctionError } from '../../runtime/errors.ts'
import type { JsonValue } from '../../types.ts'
import { Activity } from '../../utils/activity.ts'
import { declaration } from './declarations.ts'
import { catalog, definitions, listing, rank, search } from './search.ts'
import { ToolFunction, jsonWords } from './functions.ts'

function order(verb: string, schema: Record<string, JsonValue> = { type: 'object' }): ToolFunction {
  return new ToolFunction(
    `mcp__orders__${verb}`,
    ['orders', verb],
    'Manage a shipment.',
    schema,
    jsonWords,
  )
}

it('searches nested argument docs and returns catalog entries', () => {
  const quote = order('quote', {
    type: 'object',
    properties: {
      packages: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            weight: { type: 'number', description: 'Used to calculate freight.' },
          },
        },
      },
    },
  })
  const cancel = order('cancel')
  const functions = new Map([quote, cancel].map((fn) => [fn.name, fn]))
  const expected = [cancel, quote].map((fn) => ({ name: fn.name, description: declaration(fn) }))
  const entries = catalog(functions)
  expect(entries.slice(0, -1)).toEqual(expected)
  const helper = entries.at(-1)
  if (!helper || typeof helper !== 'object' || Array.isArray(helper))
    throw new Error('Missing tool_search declaration')
  expect(Object.keys(helper).sort()).toEqual(['description', 'name'])
  expect(helper.name).toBe('tool_search')
  expect(helper.description).toContain('tool_search(args:')
  for (const query of ['FREIGHT', 'weight', 'orders freight']) {
    expect(search(functions, { query, limit: 1 })).toEqual({ tools: [expected[1]] })
  }
})

it('indexes keys in recursive and boolean schemas', () => {
  const schema: Record<string, JsonValue> = { type: 'object' }
  schema.properties = { package: schema, freight: true }
  const quote = order('quote', schema)
  const functions = new Map([[quote.name, quote]])
  expect(search(functions, { query: 'freight' })).toEqual({
    tools: catalog(functions).slice(0, -1),
  })
  expect(declaration(quote)).toContain('freight?: unknown;')
})

it('resolves an exact name without returning siblings from the same server', () => {
  const quote = order('quote')
  const cancel = order('cancel')
  const functions = new Map([quote, cancel].map((fn) => [fn.name, fn]))
  expect(search(functions, { query: quote.name })).toEqual({
    tools: [{ name: quote.name, description: declaration(quote) }],
  })
  expect(search(functions, { query: 'mcp__orders__missing' })).toEqual({ tools: [] })
  expect(search(new Map(), { query: 'shipment' })).toEqual({ tools: [] })
})

it('updates a generated name after a collision', () => {
  const quote = order('quote').withRegistration({ owner: new Activity() })
  const renamed = quote.withRegistration({ name: quote.name + '__2' })
  expect(rank(new Map([[quote.name, quote]]), '2')).toEqual([])
  expect(rank(new Map([[renamed.name, renamed]]), '2')).toEqual([renamed])
  expect(rank(new Map([[quote.name, quote]]), '2')).toEqual([])
})

it('defaults to eight matches and can return more than twenty', () => {
  const tools = Array.from({ length: 25 }, (_, i) => order(`op${String(24 - i).padStart(2, '0')}`))
  const functions = new Map(tools.map((fn) => [fn.name, fn]))
  const entries = catalog(functions)
  expect(entries).toHaveLength(26)
  expect(search(functions, { query: 'shipment' })).toEqual({ tools: entries.slice(0, 8) })
  expect(search(functions, { query: 'shipment', limit: 25 })).toEqual({
    tools: entries.slice(0, -1),
  })
})

it.each<[Record<string, JsonValue>, string]>([
  [{}, 'query must contain 1 to 256 characters'],
  [{ query: 1 }, 'query must contain 1 to 256 characters'],
  [{ query: '  ' }, 'query must contain 1 to 256 characters'],
  [{ query: 'a'.repeat(257) }, 'query must contain 1 to 256 characters'],
  [{ query: 'a', limit: true }, 'limit must be an integer from 1 to 100'],
  [{ query: 'a', limit: null }, 'limit must be an integer from 1 to 100'],
  [{ query: 'a', limit: 1.5 }, 'limit must be an integer from 1 to 100'],
  [{ query: 'a', limit: 0 }, 'limit must be an integer from 1 to 100'],
  [{ query: 'a', limit: 101 }, 'limit must be an integer from 1 to 100'],
  [{ query: 'a', extra: true }, 'unexpected argument'],
])('rejects invalid search arguments %j', (args, message) => {
  for (const find of [search, definitions]) {
    expect(() => find(new Map(), args)).toThrow(
      new FunctionError('tool_search', `tool_search: ${message}`),
    )
  }
})

it('reads the schema of each anyOf branch', () => {
  const functions = new Map([
    [
      'ship',
      {
        name: 'ship',
        description: 'Send a parcel.',
        inputSchema: {
          type: 'object',
          properties: {
            to: { anyOf: [{ type: 'string', description: 'warehouse code' }, { type: 'null' }] },
          },
        },
        definition: undefined,
        words: ['ship'],
      },
    ],
  ])
  expect(rank(functions, 'warehouse').map((fn) => fn.name)).toEqual(['ship'])
})

it('answers MCP definitions for a program that is not Codex JavaScript', () => {
  const tool = {
    name: 'ship',
    description: 'Send a parcel.',
    inputSchema: { type: 'object' },
    definition: undefined,
    words: ['ship'],
  }
  expect(definitions(new Map([['ship', tool]]), { query: 'parcel' })).toEqual({
    tools: [{ name: 'ship', description: 'Send a parcel.', inputSchema: { type: 'object' } }],
  })
})

it('gives a definition without a description an empty one', () => {
  const tool = {
    name: 'mcp__post__ship',
    description: '',
    inputSchema: { type: 'object' },
    definition: { name: 'mcp__post__ship', inputSchema: { type: 'object' } },
    words: ['post', 'ship'],
  }
  const entry = { name: 'mcp__post__ship', inputSchema: { type: 'object' }, description: '' }
  const functions = new Map([[tool.name, tool]])
  expect(definitions(functions, { query: 'ship' })).toEqual({ tools: [entry] })
  expect(listing(functions)).toEqual([entry])
})

it('matches a singular query against a plural name', () => {
  const tool = (name: string, description: string) => ({
    name,
    description,
    inputSchema: { type: 'object' },
    definition: undefined,
    words: [name],
  })
  const functions = new Map([
    ['list_items', tool('list_items', 'List everything.')],
    ['get_status', tool('get_status', 'Report the status.')],
    ['fetch_stories', tool('fetch_stories', 'Read the newest posts.')],
  ])
  expect(rank(functions, 'item').map((fn) => fn.name)).toEqual(['list_items'])
  expect(rank(functions, 'story').map((fn) => fn.name)).toEqual(['fetch_stories'])
  expect(rank(functions, 'statu').map((fn) => fn.name)).toEqual([])
})

it('splits a camelCase name into its words', () => {
  // Langfuse's MCP names its tools in camelCase; read as one word,
  // `listObservations` never matched a search for observations.
  const tool = (name: string, description: string) => ({
    name,
    description,
    inputSchema: { type: 'object' },
    definition: undefined,
    words: [name],
  })
  const functions = new Map([
    ['listObservations', tool('listObservations', 'Find and review observations.')],
    ['comments_create', tool('comments_create', 'Attach a comment to a trace or observation.')],
    ['getHTTPStatus', tool('getHTTPStatus', 'Report the server.')],
  ])
  expect(rank(functions, 'list observations').map((fn) => fn.name)[0]).toBe('listObservations')
  expect(rank(functions, 'http status').map((fn) => fn.name)).toEqual(['getHTTPStatus'])
})

it('still matches a joined word whole', () => {
  // Splitting `OAuth` and `GitHub` into parts keeps the whole word, so a
  // query that spells it in lower case still finds it.
  const tool = (name: string, description: string) => ({
    name,
    description,
    inputSchema: { type: 'object' },
    definition: undefined,
    words: [name],
  })
  const functions = new Map([
    ['login', tool('login', 'Configure OAuth.')],
    ['repos', tool('repos', 'List GitHub repositories.')],
  ])
  expect(rank(functions, 'oauth').map((fn) => fn.name)).toEqual(['login'])
  expect(rank(functions, 'github').map((fn) => fn.name)).toEqual(['repos'])
  expect(rank(functions, 'OAuth').map((fn) => fn.name)).toEqual(['login'])
})
