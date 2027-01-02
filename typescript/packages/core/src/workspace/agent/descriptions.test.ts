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
import '../../clis/git.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { MontyRuntime } from '../../runtime/python/monty/index.ts'
import { MountMode } from '../../types.ts'
import { ToolFunction } from '../tools/functions.ts'
import { Workspace } from '../workspace/workspace.ts'
import {
  CODE_EXECUTE_DESCRIPTION,
  FUNCTION_LIST_LIMIT,
  SOURCE_HINTS_LIMIT,
  codeExecuteDescription,
  signature,
  sourceHints,
} from './descriptions.ts'

function functionOf(name: string, description = ''): ToolFunction {
  const schema = {
    type: 'object',
    properties: { weight: {}, service: {} },
    required: ['weight'],
  }
  return new ToolFunction(name, [name], description, schema, () => [])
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
    expect(said[1]).toContain('Python')
    expect(said.join('\n')).not.toContain('JavaScript')
    expect(said[2]).toContain('raises an exception')
    expect(said[3]).toContain('await NAME')
    expect(said.slice(4, 6)).toEqual([
      'Functions (? marks an optional key):',
      '- mcp__orders__quote({weight, service?}): Price a shipment.',
    ])
    expect(said.at(-1)).toContain('`COMMAND --help`')
    const codex = codeExecuteDescription(table, ['monty', 'quickjs'], 'codex')
    expect(codex).toContain('monty runs Python')
    expect(codex).toContain('quickjs runs JavaScript')
    expect(codex).toContain('isError')
  })

  it('names no function where none is installed', () => {
    const python = codeExecuteDescription(new Map(), ['monty'], 'codex')
    expect(python).toContain('print(value)')
    expect(python).not.toContain('Functions')
    const js = codeExecuteDescription(new Map(), ['quickjs'], 'codex')
    expect(js).toContain('text(value)')
    expect(js).not.toContain('Python')
    expect(codeExecuteDescription(new Map(), ['quickjs'], 'claude_code')).toContain('log(...)')
  })

  it('defers Codex declarations to the live catalog', () => {
    const quote = functionOf('quote', 'A long description. '.repeat(100))
    const makeTool = (name: string) =>
      new ToolFunction(
        name,
        ['orders', name],
        quote.description,
        quote.inputSchema,
        quote.lower,
        null,
        {
          name,
          description: quote.description,
          inputSchema: quote.inputSchema,
          annotations: {},
        },
        { sourceName: 'orders', sourceDescription: 'Shipping' },
      )
    const table = new Map([[quote.name, makeTool(quote.name)]])
    const js = codeExecuteDescription(table, ['quickjs'], 'codex')
    const python = codeExecuteDescription(table, ['monty'], 'codex')
    for (const prompt of [js, python]) {
      expect(prompt).toMatch(/### Global helpers[\s\S]*### `tool_search`/)
      for (const part of [
        'top-level await',
        'yield_control()',
        'notify(value)',
        'store(key, value)',
        'load(key)',
        'ALL_TOOLS',
        'cell_id',
        'code_wait',
      ])
        expect(prompt).toContain(part)
    }
    for (const part of [
      'QuickJS async module',
      '// @exec:',
      'text(value)',
      'result.isError',
      'await Promise.all(calls)',
      'await tools.tool_search',
      'matches.tools',
      'match.description',
      'await tools[match.name](args)',
      'tool_search(args:',
      'query: string;',
      'undefined',
    ])
      expect(js).toContain(part)
    for (const part of [
      'A long description',
      'quote',
      'CLI',
      'shell',
      'inputSchema',
      'Functions (',
    ])
      expect(js).not.toContain(part)
    expect(python).not.toContain('// @exec:')
    expect(python).toContain("result['content']")
    expect(python).not.toContain('result.content')
    for (const part of [
      'Pydantic Monty',
      'fresh interpreter',
      'print(value)',
      '`None`',
      'import asyncio',
      'import json',
      '{name, description, inputSchema}',
      'await tool_search(query="linear create issue", limit=8)',
      'matches["tools"]',
      'match["inputSchema"]',
      'await tools[match["name"]](args)',
      'await NAME(key=value)',
      'await asyncio.gather(*calls)',
      "result['isError']",
      'structuredContent',
    ])
      expect(python).toContain(part)
    const both = codeExecuteDescription(table, ['monty', 'quickjs'], 'codex')
    const hints = 'Searchable sources\n- orders — Shipping'
    expect(python).toBe(codeExecuteDescription(new Map(), ['monty'], 'codex') + '\n\n' + hints)
    expect(both).toContain(python.replace(hints, ''))
    expect(both).toContain(js)
    expect(both.split(hints)).toHaveLength(2)
    for (const runtimes of [['monty'], ['monty', 'quickjs']] as const) {
      const said = codeExecuteDescription(table, runtimes, 'claude_code')
      expect(said).toContain(hints)
      expect(said).not.toContain('fresh interpreter')
      expect(said).not.toContain('ALL_TOOLS')
    }
    const claude = codeExecuteDescription(table, ['quickjs'], 'claude_code')
    expect(claude).toContain(hints)
    expect(claude).toContain('log(...)')
    expect(claude).not.toContain('isError')

    const many = new Map<string, ToolFunction>()
    for (let i = 0; i < 100; i++) {
      const name = 'q' + String(i)
      many.set(name, makeTool(name))
    }
    for (const [targets, expected] of [
      [['quickjs'], js],
      [['monty'], python],
      [['monty', 'quickjs'], both],
    ] as const) {
      expect(codeExecuteDescription(many, targets, 'codex')).toBe(expected)
      for (const part of ['quote', 'weight', 'Functions (', 'A long description'])
        expect(expected).not.toContain(part)
    }
    expect(js).toBe(codeExecuteDescription(new Map(), ['quickjs'], 'codex') + '\n\n' + hints)
    const mixed = codeExecuteDescription(
      new Map([['ship', functionOf('ship').withRegistration({ sourceName: 'mail' })], ...table]),
      ['quickjs'],
      'codex',
    )
    expect(mixed).toContain('Searchable sources\n- mail — cli\n- orders — Shipping')
  })

  it('ends a long function list with a count of the rest', () => {
    const many = new Map(
      Array.from({ length: 100 }, (_, index): [string, ToolFunction] => {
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

it('keeps only short public titles in source hints', () => {
  const fn = functionOf('quote', 'Operation description').withRegistration({
    sourceName: 'orders',
    sourceDescription: 'Shipping\r\nDetails',
  })
  const mail = fn.withRegistration({
    sourceName: 'mail',
    sourceDescription: 'https://private.example',
  })
  expect(sourceHints([fn, mail, fn])).toBe('Searchable sources\n- mail — cli\n- orders — Shipping')
  const many = sourceHints(
    Array.from({ length: 100 }, (_, i) =>
      fn.withRegistration({ sourceName: `shop${String(i)}`, sourceDescription: '📦'.repeat(200) }),
    ),
  )
  expect(many.startsWith('Searchable sources\n- shop0 — ' + '📦'.repeat(79) + '…')).toBe(true)
  expect(many.endsWith('\n…')).toBe(true)
  expect(Array.from(many).length).toBeLessThanOrEqual(SOURCE_HINTS_LIMIT)
})

it('uses the active profile and enabled interfaces for code hints', async () => {
  const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
  try {
    await ws.addTools({
      repo: { source: { cli: 'git' }, interfaces: { cli: 'vcs' } },
      personal: { source: { cli: 'git' } },
      shellonly: { source: { cli: 'git' }, interfaces: { code_mode: false } },
    })
    const agent = await ws.session('agent', {
      profile: SessionProfile({ commands: { personal: 'deny' } }),
    })
    const tool = agent.tools.codeTool()
    expect(tool?.description.split('- repo — git (Content tracker)')).toHaveLength(2)
    expect(tool?.description).not.toContain('personal')
    expect(tool?.description).not.toContain('shellonly')
    await ws.setSessionProfile(
      'agent',
      SessionProfile({ commands: { personal: 'deny', vcs: 'deny' } }),
    )
    expect(agent.tools.codeTool()?.description).not.toContain('Searchable sources')
  } finally {
    await ws.close()
  }
})
