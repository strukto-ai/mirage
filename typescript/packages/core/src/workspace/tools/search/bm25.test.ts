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

import { expect, it, vi } from 'vitest'
import type { JsonValue } from '../../../types.ts'
import { Activity } from '../../../utils/activity.ts'
import { ToolFunction, jsonWords } from '../functions.ts'
import * as metadata from './metadata.ts'
import { rank } from './query.ts'

it('indexes lazily and reuses one document across runtime aliases', () => {
  const tool = {
    name: 'quote',
    description: 'Calculate a price.',
    inputSchema: { type: 'object' },
    annotations: {},
  }
  const direct = new ToolFunction(
    tool.name,
    ['orders', tool.name],
    tool.description,
    tool.inputSchema,
    jsonWords,
    null,
    tool,
    {
      owner: new Activity(),
      sourceName: 'orders',
      sourceDescription: 'Shipping',
    },
  )
  const alias = direct.withRegistration({ name: 'mcp__orders__quote' })
  const build = vi.spyOn(metadata, 'documentTerms')
  try {
    expect(rank(new Map([[direct.name, direct]]), 'quote')).toEqual([direct])
    expect(rank(new Map([[alias.name, alias]]), 'quote')).toEqual([alias])
    expect(build).not.toHaveBeenCalled()
    expect(rank(new Map([[direct.name, direct]]), 'shipping')).toEqual([direct])
    expect(rank(new Map([[alias.name, alias]]), 'price')).toEqual([alias])
    expect(build).toHaveBeenCalledTimes(1)
  } finally {
    build.mockRestore()
  }
})

it('prevents hidden terms from influencing visible ranking', () => {
  const owner = new Activity()
  const first = new ToolFunction(
    'a',
    ['a'],
    'crimson',
    { type: 'object' },
    jsonWords,
    null,
    undefined,
    { owner },
  )
  const second = new ToolFunction(
    'b',
    ['b'],
    'orange',
    { type: 'object' },
    jsonWords,
    null,
    undefined,
    { owner },
  )
  const hidden = new ToolFunction(
    'c',
    ['c'],
    'crimson',
    { type: 'object' },
    jsonWords,
    null,
    undefined,
    { owner },
  )
  const query = 'crimson orange'
  const visible = new Map([
    ['a', first],
    ['b', second],
  ])
  const all = new Map(visible).set('c', hidden)
  expect(rank(all, query, 1)).toEqual([second])
  expect(rank(visible, query, 1)).toEqual([first])
  expect(rank(all, query, 1)).toEqual([second])
})

it('reindexes a changed name without rebuilding other operations', () => {
  const initial = new ToolFunction(
    'mcp__old',
    ['repo', 'show'],
    '',
    {},
    jsonWords,
    null,
    undefined,
    {
      owner: new Activity(),
    },
  )
  const hidden = initial.withRegistration({ name: 'secret', words: ['repo', 'private'] })
  const renamed = initial.withRegistration({ name: 'mcp__new' })
  expect(
    rank(
      new Map([
        ['old_alias', initial],
        ['hidden', hidden],
      ]),
      'old',
    ),
  ).toEqual([initial])
  const build = vi.spyOn(metadata, 'documentTerms')
  try {
    const visible = new Map([['new_alias', renamed]])
    expect(rank(visible, 'old')).toEqual([])
    expect(rank(visible, 'new')).toEqual([renamed])
    expect(rank(new Map([['hidden', hidden]]), 'private')).toEqual([hidden])
    expect(build).toHaveBeenCalledTimes(1)
    expect(build).toHaveBeenCalledWith(renamed, 'new')
  } finally {
    build.mockRestore()
  }
})

it('searches large nested parameter descriptions without spreading tokens onto the call stack', () => {
  const fn = new ToolFunction(
    'quote',
    ['orders', 'quote'],
    'Calculate a price.',
    {
      properties: { item: { description: 'x '.repeat(150_000) + 'freight' } },
    },
    jsonWords,
  )
  expect(rank(new Map([[fn.name, fn]]), 'freight')).toEqual([fn])
})

it('ranks full name matches ahead of incidental mentions', () => {
  const actual = new ToolFunction(
    'list_invoices',
    ['billing', 'list-invoices'],
    '',
    { properties: { filter: { description: 'field '.repeat(500) } } },
    jsonWords,
  )
  const other = new ToolFunction('help', ['billing', 'help'], 'List invoices.', {}, jsonWords)
  const tools = new Map([
    [other.name, other],
    [actual.name, actual],
  ])
  expect(rank(tools, 'list invoices')).toEqual([actual, other])
  expect(rank(tools, 'billing invoice', 1)).toEqual([actual])
  expect(rank(tools, 'help')).toEqual([other])
})

it('indexes only reachable local parameter schemas', () => {
  let deep: JsonValue = { $ref: '#/$defs/Address' }
  for (let i = 0; i < 14; i++) deep = { items: deep }
  const fn = new ToolFunction(
    'checkout',
    ['checkout'],
    '',
    {
      properties: { long: deep },
      oneOf: [{ allOf: [{ $ref: '#/$defs/Address' }] }],
      $defs: {
        Address: {
          properties: {
            postal_code: { description: 'Shipping destination' },
            parent: { $ref: '#/$defs/Address' },
          },
        },
        Unused: { description: 'irrelevant' },
      },
    },
    jsonWords,
  )
  const tools = new Map([[fn.name, fn]])
  for (const query of ['postal', 'postal_code', 'destination'])
    expect(rank(tools, query)).toEqual([fn])
  expect(rank(tools, 'irrelevant')).toEqual([])
})
