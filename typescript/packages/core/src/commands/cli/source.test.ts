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
import { commandClash, jsonLeaf } from './source.ts'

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

describe('jsonLeaf with a limit', () => {
  it('cuts a schema past its limit', () => {
    const text = `{"a":"${'y'.repeat(50)}"}`
    expect(jsonLeaf('x', 'd', { a: 'y'.repeat(50) }, 'h', 20).epilog).toBe(
      `JSON arguments (schema, cut at 20 of ${String(text.length)} characters):\n${text.slice(0, 20)}`,
    )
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
