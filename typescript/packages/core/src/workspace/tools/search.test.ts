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
import { declaration } from './declarations.ts'
import { catalog, definitions, rank, search, searchText } from './search.ts'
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

it('finds a tool by its full name and not its siblings', () => {
  const quote = order('quote')
  const cancel = order('cancel')
  const functions = new Map([quote, cancel].map((fn) => [fn.name, fn]))
  expect(search(functions, { query: quote.name })).toEqual({
    tools: [{ name: quote.name, description: declaration(quote) }],
  })
  expect(search(functions, { query: 'mcp__orders__missing' })).toEqual({ tools: [] })
  expect(search(new Map(), { query: 'shipment' })).toEqual({ tools: [] })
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
  expect(rank(functions, 'warehouse')).toEqual(['ship'])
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

function tool(name: string, description: string): ToolFunction {
  return new ToolFunction(name, [name], description, { type: 'object' }, jsonWords)
}

function calendar(
  name: string,
  description: string,
  extra: Record<string, JsonValue> = {},
): ToolFunction {
  const schema = {
    type: 'object',
    properties: {
      start_time: { type: 'string', description: 'When it starts.' },
      attendees: { type: 'array', items: { type: 'string' } },
    },
  }
  const served = {
    name,
    description,
    inputSchema: schema,
    annotations: {},
    definition: { name, ...extra },
  }
  return new ToolFunction(name, ['calendar', name], description, schema, jsonWords, null, served, {
    sourceName: 'calendar',
  })
}

it('reads an MCP tool as Codex reads one', () => {
  // Codex's text for an MCP tool: its qualified, called and served names, the
  // server, title, description and argument names, without the arguments'
  // descriptions.
  const fn = calendar('createEvent', '  Create a calendar event. ', { title: 'Create event' })
  expect(searchText(fn)).toBe(
    'mcp__calendar__createEvent createEvent createEvent calendar ' +
      'Create event Create a calendar event. attendees start_time',
  )
})

it('reads any other tool as a Codex function', () => {
  const fn = order('quote', {
    type: 'object',
    description: 'One quote.',
    properties: {
      to: { anyOf: [{ type: 'string', description: 'A code.' }] },
      packages: { type: 'array', items: { type: 'number' } },
    },
  })
  expect(searchText(fn)).toBe(
    'mcp__orders__quote mcp  orders  quote Manage a shipment. One quote. to A code. packages',
  )
})

it('ranks as Codex BM25 does', () => {
  // The order Codex's tool search gives these three: a description that names
  // both words outranks names that hold one of them.
  const functions = new Map<string, ToolFunction>([
    [
      'listObservations',
      calendar('listObservations', 'List observations with filters, newest first.'),
    ],
    ['getObservation', calendar('getObservation', 'Get one observation by its id.')],
    ['list_items', tool('list_items', 'List the items in a list.')],
  ])
  expect(rank(functions, 'list observations')).toEqual([
    'listObservations',
    'list_items',
    'getObservation',
  ])
  expect(rank(functions, 'the')).toEqual([])
})

it('stems English words', () => {
  const functions = new Map([
    ['list_items', tool('list_items', 'List everything.')],
    ['get_status', tool('get_status', 'Report the status.')],
    ['fetch_stories', tool('fetch_stories', 'Read the newest posts.')],
  ])
  expect(rank(functions, 'item')).toEqual(['list_items'])
  expect(rank(functions, 'story')).toEqual(['fetch_stories'])
  expect(rank(functions, 'statu')).toEqual([])
})

it('reads a camelCase name as one word', () => {
  // Codex reads `listObservations` as one word: a search for observations
  // finds it by its description, not its name.
  const functions = new Map([
    ['listObservations', tool('listObservations', 'Read the spans.')],
    ['login', tool('login', 'Configure OAuth.')],
  ])
  expect(rank(functions, 'observations')).toEqual([])
  expect(rank(functions, 'listobservations')).toEqual(['listObservations'])
  expect(rank(functions, 'oauth')).toEqual(['login'])
})

it('reads a lone surrogate as a replacement character', () => {
  const functions = new Map([['ship', tool('ship', 'Send a parcel \ud800 now.')]])
  expect(rank(functions, 'parcel \udfff')).toEqual(['ship'])
})
