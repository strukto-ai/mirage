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
import { flagLeaf } from '../../commands/cli/source.ts'
import { Argument, CommandSpec, type CommandSpecInit } from '../../commands/spec/types.ts'
import type { JsonValue } from '../../types.ts'
import { entryNode } from './entry.ts'

const QUERY: Record<string, JsonValue> = {
  type: 'object',
  properties: {
    database_id: { type: 'string', description: 'The database ID.' },
    filter_properties: {
      type: 'array',
      items: { type: 'string' },
      description: 'A list of page property value IDs associated with the database.',
    },
    sorts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          property: { type: 'string' },
          direction: { enum: ['ascending', 'descending'] },
        },
      },
    },
    filter: { type: 'object', description: 'When supplied, limits which pages are returned.' },
    page_size: { type: 'integer', default: 100 },
    archived: { type: 'boolean' },
  },
  required: ['database_id'],
}

function leaf(args: Argument[], fields: Partial<CommandSpecInit> = {}): CommandSpec {
  return new CommandSpec({
    name: 'tool',
    subcommands: [new CommandSpec({ name: 'run', arguments: args, ...fields })],
  })
}

describe('entryNode', () => {
  it.each([
    new CommandSpec({
      name: 'tool',
      arguments: [new Argument('--token')],
      subcommands: [new CommandSpec({ name: 'run' })],
    }),
    leaf([new Argument('-v', { action: 'count' })]),
    leaf([new Argument('--token', { env: 'TOKEN' })]),
    leaf([new Argument('-n', { numericShorthand: true })]),
    leaf([new Argument('-k', { shortValue: false })]),
    leaf([new Argument('--color', { nargs: '?', attachedOnly: true })]),
    leaf([new Argument('--pair', { nargs: 2 })]),
    leaf([new Argument('FILE', { nargs: '+' })]),
    leaf([new Argument('FILE', { providedBy: ['--file'] })]),
    leaf([new Argument('--x', { nargs: '?' })]),
    leaf([new Argument('--x'), new Argument('FILE', { nargs: '*', textWhen: ['--x'] })]),
    leaf([], { oldOptionStyle: true }),
    leaf([new Argument('-C', { type: 'path' })], { operandBase: '-C' }),
    leaf([], { ignoreTokens: new Set(['--']) }),
    leaf([new Argument('--mode', { choices: ['a|b', 'c'] })]),
    leaf([new Argument('MODE', { nargs: '?', choices: ['a b', 'c'] })]),
    leaf([new Argument('MODE', { choices: [''] })]),
  ])('refuses a node one line cannot state exactly (%#)', (spec) => {
    expect(entryNode(spec)).toBe(false)
  })

  it('accepts a flag-mode tree', () => {
    const [spec] = flagLeaf('query', '', QUERY)
    expect(entryNode(new CommandSpec({ name: 'notion', subcommands: [spec] }))).toBe(true)
  })
})
