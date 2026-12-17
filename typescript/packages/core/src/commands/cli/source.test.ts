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
import { commandClash, flagLeaf, flattened, jsonLeaf, takesFlags } from './source.ts'

/** An object schema that requires one string property, `name`. */
function needs(name: string): Record<string, JsonValue> {
  return { type: 'object', properties: { [name]: { type: 'string' } }, required: [name] }
}

describe('jsonLeaf', () => {
  it('puts the rest and the schema in the epilog', () => {
    const spec = jsonLeaf('add-item', 'Add an item.\nMore text.', { type: 'object' }, 'args')
    expect(spec.name).toBe('add-item')
    expect(spec.description).toBe('Add an item.')
    expect(spec.epilog).toBe('More text.\n\nJSON arguments (schema):\n{"type":"object"}')
    expect(spec.arguments.map((a) => [a.names, a.nargs, a.help])).toEqual([[['JSON'], '?', 'args']])
  })

  it('starts a one-line description at the schema', () => {
    expect(jsonLeaf('x', 'One line.', {}, 'h').epilog).toBe('JSON arguments (schema):\n{}')
  })
})

describe('flattened', () => {
  it.each([
    ['a ref outside the schema', { $ref: 'https://x.example/s.json' }],
    ['a ref to nothing', { $ref: '#/$defs/Nope', $defs: {} }],
    ['a ref cycle', { $ref: '#/$defs/A', $defs: { A: { $ref: '#/$defs/A' } } }],
    ['a ref to a non-object', { $ref: '#/$defs/N', $defs: { N: 3 } }],
    ['a composed branch', { allOf: [{ anyOf: [{ type: 'object' }] }] }],
    ['a branch that is not an object', { allOf: [{ type: 'string' }] }],
  ])('leaves %s as it was', (_, schema) => {
    expect(flattened(schema)).toBe(schema)
  })

  it('joins the allOf lists on both sides of a $ref', () => {
    const out = flattened({
      $defs: { Base: { type: 'object', allOf: [needs('x')] } },
      $ref: '#/$defs/Base',
      allOf: [needs('y')],
    })
    expect([Object.keys(out.properties as object), out.required]).toEqual([
      ['x', 'y'],
      ['x', 'y'],
    ])
  })

  it('keeps both sides of a property allOf of one', () => {
    const out = flattened({
      type: 'object',
      $defs: {
        Base: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
      },
      properties: {
        p: {
          allOf: [{ $ref: '#/$defs/Base' }],
          properties: { y: { type: 'string' } },
          required: ['y'],
        },
      },
    })
    const p = (out.properties as Record<string, Record<string, unknown>>).p
    expect([Object.keys(p?.properties as object), p?.required]).toEqual([
      ['x', 'y'],
      ['x', 'y'],
    ])
  })

  it('reads a property allOf of one in place', () => {
    const schema = {
      type: 'object',
      $defs: { Color: { type: 'string', enum: ['red'] } },
      properties: {
        c: { allOf: [{ $ref: '#/$defs/Color' }], description: 'Hue.' },
        d: { allOf: [{ $ref: '#/$defs/Nope' }] },
      },
    }
    expect(flattened(schema).properties).toEqual({
      c: { type: 'string', enum: ['red'], description: 'Hue.' },
      d: { allOf: [{ $ref: '#/$defs/Nope' }] },
    })
  })
})

describe('commandClash', () => {
  it('names an option lookalike', () => {
    expect(commandClash([['-x', '-x']], 'tool')).toBe("tool '-x' would become the option '-x'")
  })

  it('names two that become one', () => {
    expect(
      commandClash(
        [
          ['a_b', 'a-b'],
          ['a-b', 'a-b'],
        ],
        'operation',
      ),
    ).toBe("operations 'a_b' and 'a-b' both become 'a-b'")
  })

  it('passes distinct names', () => {
    expect(
      commandClash(
        [
          ['a', 'a'],
          ['b', 'b'],
        ],
        'tool',
      ),
    ).toBeNull()
  })
})

const SCHEMA = {
  type: 'object',
  required: ['pull_number', 'draft'],
  properties: {
    pull_number: { type: 'integer', description: 'The number.\nMore.' },
    ratio: { type: ['number', 'null'], default: 0.5 },
    state: { type: ['string', 'null'], enum: ['open', 'closed', null] },
    kind: {
      anyOf: [{ type: 'string', enum: ['a', 'b', 'c'] }, { type: 'null' }],
      enum: ['a', 'b', 'z', null],
    },
    title: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    labels: { type: 'array', items: { type: 'string' } },
    draft: { type: 'boolean' },
    meta: { type: 'object' },
    either: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
    rows: { type: 'array', items: { type: 'object' } },
  },
}

describe('flagLeaf', () => {
  it('makes one option per property', () => {
    const [spec, inputs] = flagLeaf('pulls-update', 'Update.', SCHEMA)
    expect(
      spec.arguments.map((a) => [a.names, a.type, a.action, a.choices, a.required, a.metavar]),
    ).toEqual([
      [['--pull-number'], 'int', 'store', [], true, null],
      [['--ratio'], 'float', 'store', [], false, null],
      [['--state'], 'str', 'store', ['open', 'closed'], false, null],
      [['--kind'], 'str', 'store', ['a', 'b'], false, null],
      [['--title'], 'str', 'store', [], false, null],
      [['--labels'], 'str', 'append', [], false, null],
      [['--no-labels'], 'str', 'store_true', [], false, null],
      [['--draft'], 'str', 'store_true', [], false, null],
      [['--no-draft'], 'str', 'store_true', [], false, null],
      [['--meta'], 'str', 'store', [], false, 'JSON'],
      [['--either'], 'str', 'store', [], false, 'JSON'],
      [['--rows'], 'str', 'store', [], false, 'JSON'],
    ])
    const plain = { many: false, bareWhenOne: false, negation: null, required: false }
    expect(inputs).toEqual([
      { ...plain, option: '--pull-number', key: 'pull_number', kind: 'int' },
      { ...plain, option: '--ratio', key: 'ratio', kind: 'float' },
      { ...plain, option: '--state', key: 'state', kind: 'str' },
      { ...plain, option: '--kind', key: 'kind', kind: 'str' },
      { ...plain, option: '--title', key: 'title', kind: 'str' },
      {
        ...plain,
        option: '--labels',
        key: 'labels',
        kind: 'str',
        many: true,
        negation: '--no-labels',
      },
      {
        option: '--draft',
        key: 'draft',
        kind: 'bool',
        many: false,
        bareWhenOne: false,
        negation: '--no-draft',
        required: true,
      },
      { ...plain, option: '--meta', key: 'meta', kind: 'json' },
      { ...plain, option: '--either', key: 'either', kind: 'json' },
      { ...plain, option: '--rows', key: 'rows', kind: 'json' },
    ])
    expect(spec.allowAbbrev).toBe(false)
    const helps = new Map(spec.arguments.map((a) => [a.names[0], a.help]))
    expect([
      helps.get('--pull-number'),
      helps.get('--ratio'),
      helps.get('--draft'),
      helps.get('--no-draft'),
    ]).toEqual([
      'The number.',
      '(default: 0.5)',
      '(required: --draft or --no-draft)',
      'set --draft to false',
    ])
  })

  it('shows only the JSON options schema', () => {
    expect(flagLeaf('x', 'One.\nTwo.', SCHEMA)[0].epilog).toBe(
      'Two.\n\nJSON options (schema):\n' +
        '{"--meta":{"type":"object"},"--either":{"oneOf":[{"type":"string"},' +
        '{"type":"integer"}]},"--rows":{"type":"array","items":{"type":"object"}}}',
    )
    expect(flagLeaf('x', 'One.', { properties: { a: { type: 'string' } } })[0].epilog).toBeNull()
  })

  it('lets a required property with a default be left out', () => {
    // Langfuse's MCP marks `limit` both required and defaulted, and applies
    // the default to a call without it; only a property with no default
    // stays required.
    const [spec] = flagLeaf('list-prompts', 'List.', {
      type: 'object',
      required: ['limit', 'name'],
      properties: { limit: { type: 'integer', default: 50 }, name: { type: 'string' } },
    })
    expect(spec.arguments.map((a) => [a.names, a.required])).toEqual([
      [['--limit'], false],
      [['--name'], true],
    ])
    expect(spec.arguments[0]?.help).toBe('(default: 50)')
  })

  it('keeps a required file with a default required', () => {
    // A file's default sends no file, so a file flag stays required.
    const [spec] = flagLeaf(
      'upload',
      'Upload.',
      {
        type: 'object',
        required: ['doc'],
        properties: { doc: { type: 'string', format: 'binary', default: 'abc' } },
      },
      null,
      new Set(['doc']),
    )
    expect(spec.arguments.map((a) => [a.names, a.required])).toEqual([[['--doc'], true]])
  })

  it('repeats a scalar that may also come as a list', () => {
    const [spec, inputs] = flagLeaf('search', 'Search.', {
      properties: {
        query: {
          anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'One query or several.',
        },
        ids: {
          oneOf: [
            { type: 'array', items: { type: 'integer' } },
            { type: 'integer' },
            { type: 'null' },
          ],
        },
        mixed: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'integer' } }] },
        on: { anyOf: [{ type: 'boolean' }, { type: 'array', items: { type: 'boolean' } }] },
      },
      required: ['query'],
    })
    expect(
      spec.arguments.map((a) => [a.names, a.type, a.action, a.required, a.metavar, a.help]),
    ).toEqual([
      [
        ['--query'],
        'str',
        'append',
        false,
        null,
        'One query or several. (required: --query or --no-query)',
      ],
      [['--no-query'], 'str', 'store_true', false, null, 'set --query to an empty list'],
      [['--ids'], 'int', 'append', false, null, null],
      [['--no-ids'], 'str', 'store_true', false, null, 'set --ids to an empty list'],
      [['--mixed'], 'str', 'store', false, 'JSON', null],
      [['--on'], 'str', 'store', false, 'JSON', null],
    ])
    const plain = { negation: null, required: false }
    expect(inputs).toEqual([
      {
        option: '--query',
        key: 'query',
        kind: 'str',
        many: true,
        bareWhenOne: true,
        negation: '--no-query',
        required: true,
      },
      {
        option: '--ids',
        key: 'ids',
        kind: 'int',
        many: true,
        bareWhenOne: true,
        negation: '--no-ids',
        required: false,
      },
      { ...plain, option: '--mixed', key: 'mixed', kind: 'json', many: false, bareWhenOne: false },
      { ...plain, option: '--on', key: 'on', kind: 'json', many: false, bareWhenOne: false },
    ])
  })

  it('names clashing properties as the schema does', () => {
    const [spec, inputs] = flagLeaf('x', 'X.', {
      properties: {
        linodeId: { type: 'string' },
        linode_id: { type: 'string' },
        statementID: { type: 'string' },
        no_draft: { type: 'string' },
        draft: { type: 'boolean' },
      },
      required: ['draft'],
    })
    expect(spec.arguments.map((a) => a.names[0])).toEqual([
      '--linodeId',
      '--linode_id',
      '--statement-id',
      '--no-draft',
      '--draft',
    ])
    const draft = spec.arguments[spec.arguments.length - 1]
    expect([draft?.action, draft?.choices, draft?.required]).toEqual([
      'store',
      ['true', 'false'],
      true,
    ])
    expect(inputs[inputs.length - 1]).toEqual({
      option: '--draft',
      key: 'draft',
      kind: 'bool',
      many: false,
      bareWhenOne: false,
      negation: null,
      required: false,
    })
  })

  it.each([
    [{ type: 'object', properties: { q: { type: 'string' } } }, true],
    [{ allOf: [{ properties: { q: { type: 'string' } } }] }, false],
    [{ oneOf: [{ type: 'object' }] }, false],
    [{ $ref: '#/$defs/Args' }, false],
    [{ type: 'object' }, true],
    [{ additionalProperties: { type: 'string' } }, false],
    [{ additionalProperties: true }, false],
    [{ patternProperties: { '^x': {} } }, false],
    [{ properties: {}, additionalProperties: { type: 'string' } }, false],
    [{ properties: { q: { type: 'string' } }, additionalProperties: true }, true],
  ])('takes flags only for root properties (%j)', (schema, flat) => {
    expect(takesFlags(schema)).toBe(flat)
  })

  it.each([[['']], [['help']], [['a=b', 'a_b']], [['a-b', 'a_b']]])(
    'refuses a property with no option name (%j)',
    (keys) => {
      const properties = Object.fromEntries(keys.map((key) => [key, { type: 'string' }]))
      expect(() => flagLeaf('x', 'X.', { properties })).toThrow('has no option name of its own')
    },
  )
})
