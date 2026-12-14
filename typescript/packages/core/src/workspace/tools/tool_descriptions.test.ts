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
import { CLIFunction } from '../cli/functions.ts'
import {
  CODE_EXECUTE_DESCRIPTION,
  FUNCTION_LIST_LIMIT,
  codeExecuteDescription,
  signature,
} from './tool_descriptions.ts'

function functionOf(name: string, description = ''): CLIFunction {
  const schema = {
    type: 'object',
    properties: { weight: {}, service: {} },
    required: ['weight'],
  }
  return new CLIFunction(name, [name], description, schema, () => [])
}

describe('signature', () => {
  it('lists a function by its name, its keys and its first line', () => {
    const quote = functionOf('mcp__orders__quote', 'Price a shipment.\nIn dollars.')
    expect(signature(quote)).toBe('mcp__orders__quote({weight, service?}): Price a shipment.')
    expect(signature(functionOf('bare'))).toBe('bare({weight, service?})')
  })
})

describe('codeExecuteDescription', () => {
  it('says its runtimes, its mode and its functions', () => {
    const quote = functionOf('mcp__orders__quote', 'Price a shipment.')
    const table = new Map([[quote.name, quote]])
    const said = codeExecuteDescription(table, ['monty'], 'claude_code').split('\n')
    expect(said[0]).toBe(CODE_EXECUTE_DESCRIPTION)
    expect(said[1]).toBe('Runtimes: monty (Python, a subset of it).')
    expect(said[3]).toContain('raises when the command fails')
    expect(said.slice(4, 6)).toEqual([
      'Functions:',
      '- mcp__orders__quote({weight, service?}): Price a shipment.',
    ])
    expect(said.at(-1)).toContain('`COMMAND --help`')
    const codex = codeExecuteDescription(table, ['monty', 'quickjs'], 'codex')
    expect(codex).toContain('Runtimes: monty (Python, a subset of it), quickjs (JavaScript).')
    expect(codex).toContain('isError')
  })

  it('names no function where none is installed', () => {
    expect(codeExecuteDescription(new Map(), ['monty'], 'codex')).toBe(
      `${CODE_EXECUTE_DESCRIPTION}\nRuntimes: monty (Python, a subset of it).`,
    )
  })

  it('ends a long function list with a count of the rest', () => {
    const many = new Map(
      Array.from({ length: 100 }, (_, index): [string, CLIFunction] => {
        const name = `f${String(index)}`
        return [name, functionOf(name, 'x'.repeat(100))]
      }),
    )
    const said = codeExecuteDescription(many, ['monty'], 'claude_code').split('\n')
    const listed = said.filter((line) => line.startsWith('- f'))
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.length).toBeLessThan(100)
    expect(said.at(-2)).toBe(`- and ${String(100 - listed.length)} more`)
    expect(listed.reduce((sum, line) => sum + line.length + 1, 0)).toBeLessThanOrEqual(
      FUNCTION_LIST_LIMIT,
    )
  })
})
