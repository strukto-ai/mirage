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

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { NOOPAccessor } from '../../../accessor/base.ts'
import { CLI, CLIHandler } from '../../../commands/cli/types.ts'
import type { CommandFnResult, Context } from '../../../commands/config.ts'
import { FlagView } from '../../../commands/spec/flag_view.ts'
import { Argument, CommandSpec } from '../../../commands/spec/types.ts'
import { IOResult } from '../../../io/types.ts'
import { MountMode, type PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { FunctionError } from '../../errors.ts'
import { StoredValues } from '../../stored.ts'
import type { CodeMode, FunctionCall } from '../../types.ts'
import { answer, FUNCTIONS_SHIM } from './functions.ts'
import { QuickJsRuntime } from './runtime.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

it('embeds the functions guest shipped in the Python package', () => {
  const path = new URL(
    '../../../../../../../python/mirage/runtime/js/quickjs/functions.js',
    import.meta.url,
  )
  expect(FUNCTIONS_SHIM).toBe(readFileSync(path, 'utf8'))
})

describe('answer', () => {
  const functions: Record<string, FunctionCall> = {
    echo: (given) => Promise.resolve({ got: given }),
    notes__fail: () => Promise.reject(new FunctionError('notes__fail', 'fail: no')),
    mcp__items__fail: () => Promise.reject(new FunctionError('mcp__items__fail', 'boom')),
    broken: () => Promise.reject(new Error('a bug')),
  }
  const asked = async (line: string, stored = new StoredValues()): Promise<unknown> =>
    JSON.parse(DEC.decode(await answer(functions, stored, ENC.encode(line))))

  it('answers a call with its value, on one line', async () => {
    const said = await answer(
      functions,
      new StoredValues(),
      ENC.encode('["call", "echo", {"text": "a\\nb é"}]'),
    )
    expect(DEC.decode(said)).toBe('{"value":{"got":{"text":"a\\nb é"}}}')
  })

  it("answers a failed call with the error its program throws, by Claude Code's name", async () => {
    expect(await asked('["call", "notes__fail", {}]')).toEqual({
      error: { name: 'McpToolError', message: 'fail: no' },
    })
    expect(await asked('["call", "mcp__items__fail", {}]')).toEqual({
      error: { name: 'McpToolError', message: 'boom' },
    })
  })

  it('refuses a line that is no call, a name it does not have, and arguments that are no object', async () => {
    for (const line of ['nope', '[]', '{"echo": {}}'])
      expect(await asked(line)).toEqual({
        error: { name: 'TypeError', message: 'a request is a JSON list' },
      })
    expect(await asked('["call", "echo"]')).toEqual({
      error: { name: 'TypeError', message: 'a call is a name and one object' },
    })
    expect(await asked('["call", "toString", {}]')).toEqual({
      error: { name: 'ReferenceError', message: 'toString is not defined' },
    })
    expect(await asked('["call", "echo", [1]]')).toEqual({
      error: { name: 'TypeError', message: 'echo takes one object of arguments' },
    })
  })

  it('loads back a stored value, and nothing for a key not stored', async () => {
    const stored = new StoredValues(20)
    expect(await asked('["store", "k", {"a": [1, null]}]', stored)).toEqual({})
    expect(await asked('["load", "k"]', stored)).toEqual({ value: { a: [1, null] } })
    expect(await asked('["store", "k", null]', stored)).toEqual({})
    expect(await asked('["load", "k"]', stored)).toEqual({ value: null })
    expect(await asked('["load", "gone"]', stored)).toEqual({})
    expect(await asked(`["store", "big", "${'x'.repeat(30)}"]`, stored)).toEqual({
      error: { name: 'RangeError', message: 'store: the stored values would pass 20 bytes' },
    })
    expect(await asked('["store", 1, 2]', stored)).toEqual({
      error: { name: 'TypeError', message: 'store key must be a string' },
    })
  })

  it('lets any other failure through', async () => {
    await expect(
      answer(functions, new StoredValues(), ENC.encode('["call", "broken", {}]')),
    ).rejects.toThrow('a bug')
  })
})

function added(
  _accessor: NOOPAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): CommandFnResult {
  const text = new FlagView(ctx.flags, ctx.spec).asStr('text') ?? ''
  if (text === 'bad')
    return [null, new IOResult({ exitCode: 1, stderr: ENC.encode('add: refused\n') })]
  return [ENC.encode(`added ${text}\n`), new IOResult()]
}

function listed(): CommandFnResult {
  return [ENC.encode('[{"text": "a"}, {"text": "b"}]\n'), new IOResult()]
}

const NOTES = new CLI({
  spec: new CommandSpec({
    name: 'notes',
    subcommands: [
      new CommandSpec({ name: 'add', arguments: [new Argument('--text', { required: true })] }),
      new CommandSpec({ name: 'list' }),
    ],
  }),
  handlers: {
    add: new CLIHandler({ fn: added, write: true }),
    list: new CLIHandler({ fn: listed }),
  },
})

async function ranOn(
  mode: CodeMode,
  name: string,
  program: string,
): Promise<[number, string, string]> {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: [new QuickJsRuntime()], codeMode: mode },
  )
  ws.registerCli('notes', NOTES)
  try {
    await ws.shell(`cat > /${name}`, { stdin: ENC.encode(program) })
    const ran = await ws.shell(`node /${name}`)
    return [ran.exitCode, DEC.decode(ran.stdout), DEC.decode(ran.stderr)]
  } finally {
    await ws.close()
  }
}

const CLAUDE = `
const rows = await tools.mcp__notes__list()
log(Array.isArray(rows), rows.length)
log(await mcp__notes__add({ text: 'x y' }))
try {
  await tools.mcp__notes__add({ text: 'bad' })
} catch (failed) {
  log('failed:', failed.name, failed.message, failed.toolName)
}
const all = await Promise.all(['1', '2', '3'].map((text) => tools.mcp__notes__add({ text })))
log(all.join('|'))
log(Object.keys(tools).join(','), typeof text, Object.isFrozen(tools))
`

const CODEX = `
const listed = await tools.mcp__notes__list()
text(listed.isError)
text(listed.content[0].text.slice(0, 13))
text(await tools.mcp__notes__add({ text: 'bad' }))
text(typeof mcp__notes__add + ' ' + typeof log)
`

describe('a QuickJS program', () => {
  it('calls an installed subcommand on tools and as a global, as Claude Code answers', async () => {
    expect(await ranOn('claude_code', 'prog.mjs', CLAUDE)).toEqual([
      0,
      'true 2\nadded x y\nfailed: McpToolError add: refused mcp__notes__add\nadded 1|added 2|added 3\nmcp__notes__add,mcp__notes__list undefined true\n',
      '',
    ])
  }, 30_000)

  it('gets MCP results on tools alone and prints with text() in codex mode', async () => {
    expect(await ranOn('codex', 'prog.mjs', CODEX)).toEqual([
      0,
      'false\n[{"text": "a"\n{"content":[{"type":"text","text":"add: refused"}],"isError":true}\nundefined undefined\n',
      '',
    ])
  }, 30_000)

  it('gives a script the same functions as a module', async () => {
    const script = `tools.mcp__notes__add({ text: 'late' }).then((said) => console.log(said))\n`
    expect(await ranOn('claude_code', 'prog.js', script)).toEqual([0, 'added late\n', ''])
  }, 30_000)
})

async function executed(mode: CodeMode, code: string): Promise<[string, boolean | undefined]> {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: [new QuickJsRuntime()], codeMode: mode },
  )
  ws.registerCli('notes', NOTES)
  try {
    const said = await ws.tools.call('code_execute', { runtime: 'quickjs', code })
    return [said.content[0]?.text ?? '', said.isError]
  } finally {
    await ws.close()
  }
}

describe('code_execute', () => {
  it("returns a js program's last expression as Claude Code does", async () => {
    const code =
      "const rows = await tools.mcp__notes__list()\nlog('n', rows.length)\nrows.map((row) => row.text)\n"
    expect(await executed('claude_code', code)).toEqual(["n 2\n[ 'a', 'b' ]\n", undefined])
    const [said, failed] = await executed('claude_code', "await mcp__notes__add({text: 'bad'})")
    expect(failed).toBe(true)
    expect(said.startsWith('McpToolError: add: refused\n')).toBe(true)
  }, 30_000)

  it('runs a js module that prints with text() as Codex does', async () => {
    const code =
      'const listed = await tools.mcp__notes__list()\ntext(JSON.parse(listed.content[0].text).length)\nlisted.isError\n'
    expect(await executed('codex', code)).toEqual(['2\n', undefined])
  }, 30_000)
})
