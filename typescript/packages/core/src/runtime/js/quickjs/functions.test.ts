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
import {
  ROOT_CONTEXT,
  context,
  trace,
  type Context as TraceContext,
  type SpanContext,
  type SpanOptions,
  type Tracer,
} from '@opentelemetry/api'
import { describe, expect, it } from 'vitest'
import type { ConfigClient } from '../../../core/api/base.ts'
import { CLI, CLIHandler } from '../../../commands/cli/types.ts'
import type { CommandFnResult, Context } from '../../../commands/types.ts'
import { FlagView } from '../../../commands/spec/flag_view.ts'
import { Argument, CommandSpec } from '../../../commands/spec/types.ts'
import { IOResult } from '../../../io/types.ts'
import { privateOperation } from '../../../observe/trace.ts'
import { MountMode, type PathSpec } from '../../../types.ts'
import { createAsyncContext } from '../../../stdlib/contextvars.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { FunctionError } from '../../errors.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import { MontyRuntime } from '../../python/monty/index.ts'
import { StoredValues } from '../../stored.ts'
import type { CodeMode, FunctionCall } from '../../types.ts'
import { FunctionCalls, FUNCTIONS_SHIM } from './functions.ts'
import { QuickJsRuntime } from './runtime.ts'
import { abortable } from '../../../stdlib/asyncio.ts'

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
  const asked = async (line: string, stored = new StoredValues()): Promise<unknown> => {
    const calls = new FunctionCalls(functions, stored)
    const first = JSON.parse(DEC.decode(await calls.answer(ENC.encode(line)))) as {
      value?: unknown
    }
    if (line.startsWith('["call"') && first.value !== undefined) {
      const [id, reply] = JSON.parse(DEC.decode(await calls.answer(ENC.encode('["next"]')))) as [
        number,
        unknown,
      ]
      expect(id).toBe(first.value)
      return reply
    }
    return first
  }

  it('answers a call with its value, on one line', async () => {
    const calls = new FunctionCalls(functions, new StoredValues())
    const started = await calls.answer(ENC.encode('["call", "echo", {"text": "a\\nb é"}]'))
    expect(DEC.decode(started)).toBe('{"value":1}')
    const said = await calls.answer(ENC.encode('["next"]'))
    expect(DEC.decode(said)).toBe('[1,{"value":{"got":{"text":"a\\nb é"}}}]')
  })

  it('shares one UTF-8 budget across pending replies until read', async () => {
    const calls = new FunctionCalls(functions, new StoredValues(), undefined, 200)
    const given = { text: 'é'.repeat(64) }
    const request = ENC.encode(JSON.stringify(['call', 'echo', given]))
    const take = async (): Promise<unknown> =>
      JSON.parse(DEC.decode(await calls.answer(ENC.encode('["next"]'))))
    const refused = {
      error: { name: 'RangeError', message: 'pending tool replies exceed max_memory' },
    }
    try {
      await calls.answer(request)
      await calls.answer(request)
      await calls.answer(ENC.encode('["call","notes__fail",{}]'))
      expect(await take()).toEqual([1, { value: { got: given } }])
      await calls.answer(request)
      expect(await take()).toEqual([2, refused])
      expect(await take()).toEqual([3, refused])
      expect(await take()).toEqual([4, { value: { got: given } }])
    } finally {
      await calls.close()
    }
  })

  it('reads the catalog lazily and separately from pending calls', async () => {
    let reads = 0
    const catalog = [{ name: 'echo', description: 'Echo\n東京' }]
    const calls = new FunctionCalls(functions, new StoredValues(), () => {
      reads++
      return catalog
    })
    const answer = async (line: string): Promise<unknown> =>
      JSON.parse(DEC.decode(await calls.answer(ENC.encode(line))))
    expect(await answer('["call","echo",{}]')).toEqual({ value: 1 })
    expect(reads).toBe(0)
    expect(await answer('["catalog"]')).toEqual({ value: catalog })
    expect(reads).toBe(1)
    expect(await answer('["next"]')).toEqual([1, { value: { got: {} } }])
    expect(await asked('["catalog"]')).toEqual({ value: [] })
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

  it('cancels and drains outstanding calls when a program ends', async () => {
    let stopped = 0
    const block: FunctionCall = async (_, signal) => {
      try {
        return await abortable(new Promise<never>(() => undefined), signal)
      } finally {
        stopped++
      }
    }
    const calls = new FunctionCalls({ block }, new StoredValues())
    const next = ENC.encode('["next"]')
    const request = ENC.encode('["call","block",{}]')
    expect(DEC.decode(await calls.answer(next))).toBe('null')
    for (let i = 1; i <= 32; i++)
      expect(DEC.decode(await calls.answer(request))).toBe(JSON.stringify({ value: i }))
    expect(DEC.decode(await calls.answer(request))).toContain('RangeError')
    expect(DEC.decode(await calls.answer(next))).toBe('null')
    await calls.close()
    expect(stopped).toBe(32)
  })

  it('lets any other failure through', async () => {
    await expect(asked('["call", "broken", {}]')).rejects.toThrow('a bug')
  })
})

function added(
  _client: ConfigClient,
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
log(Object.keys(tools).join(','), typeof text, typeof ALL_TOOLS, Object.isFrozen(tools))
`

const CODEX = `
const found = await tools.tool_search({query: 'notes list', limit: 1})
const [match] = found.tools
text(match.name)
const listed = await tools[match.name]()
text(listed.isError)
text(listed.content[0].text.slice(0, 13))
text(await tools.mcp__notes__add({ text: 'bad' }))
text(typeof mcp__notes__add + ' ' + typeof log)
`

describe('a QuickJS program', () => {
  it('runs both discovery and tools under the current turn when reusing a worker', async () => {
    const storage = createAsyncContext<TraceContext>()
    context.setGlobalContextManager({
      active: () => storage.getStore() ?? ROOT_CONTEXT,
      with(ctx, fn, thisArg, ...args) {
        return storage.run(ctx, () => fn.apply(thisArg, args)) as ReturnType<typeof fn>
      },
      bind: (_, target) => target,
      enable() {
        return this
      },
      disable() {
        return this
      },
    })
    const calls: unknown[] = []
    let shell: SpanContext | undefined
    let next = 0
    const tracer = {
      startSpan(name: string, options: SpanOptions = {}, ctx: TraceContext = context.active()) {
        const parent = trace.getSpanContext(ctx)
        if (name === 'tool.call') {
          calls.push([options.attributes?.['mirage.tool.name'], parent, privateOperation()])
        }
        const span = trace.wrapSpanContext({
          traceId: parent?.traceId ?? 'a'.repeat(32),
          spanId: String(++next).padStart(16, '0'),
          traceFlags: 1,
        })
        if (name === 'shell') shell ??= span.spanContext()
        return span
      },
    } as Tracer
    trace.setGlobalTracerProvider({ getTracer: () => tracer })
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new QuickJsRuntime()] },
    )
    try {
      ws.registerCli('notes', NOTES)
      const code = `const [hit] = (await tools.tool_search({query: 'notes list', limit: 1})).tools
text((await tools[hit.name]()).isError)`
      await ws.vfs.write('/lookup.mjs', ENC.encode(code))
      for (const [index, guarded] of [false, true, true, false].entries()) {
        shell = undefined
        const traceId = String(index + 1).repeat(32)
        const turn = trace.setSpanContext(ROOT_CONTEXT, {
          traceId,
          spanId: 'b'.repeat(16),
          traceFlags: 1,
        })
        await context.with(turn, async () => {
          if (guarded) expect((await ws.tools.codeExecute('quickjs', code)).isError).toBeFalsy()
          else expect((await ws.shell('node /lookup.mjs')).exitCode).toBe(0)
        })
        expect(shell).toMatchObject({ traceId })
        expect(calls.splice(0)).toEqual([
          ['tool_search', shell, guarded],
          ['mcp__notes__list', shell, guarded],
        ])
      }
    } finally {
      await ws.close()
      trace.disable()
      context.disable()
    }
  }, 30_000)

  it('calls an installed subcommand on tools and as a global, as Claude Code answers', async () => {
    expect(await ranOn('claude_code', 'prog.mjs', CLAUDE)).toEqual([
      0,
      'true 2\nadded x y\nfailed: McpToolError add: refused mcp__notes__add\nadded 1|added 2|added 3\nmcp__notes__add,mcp__notes__list,tool_search undefined undefined true\n',
      '',
    ])
  }, 30_000)

  it('gets MCP results on tools alone and prints with text() in codex mode', async () => {
    expect(await ranOn('codex', 'prog.mjs', CODEX)).toEqual([
      0,
      'mcp__notes__list\nfalse\n[{"text": "a"\n{"content":[{"type":"text","text":"add: refused"}],"isError":true}\nundefined undefined\n',
      '',
    ])
  }, 30_000)

  it('makes ALL_TOOLS a per-program catalog of only the session’s tools', async () => {
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new QuickJsRuntime()] })
    try {
      ws.registerCli('notes', NOTES)
      const session = await ws.session('reader', {
        profile: SessionProfile({ commands: { notes: { add: 'deny' } } }),
      })
      const program = `
const catalog = ALL_TOOLS
const notes = ALL_TOOLS.filter(t => t.name.startsWith("mcp__notes__"))
const match = notes.find(t => t.name.endsWith("__list"))
const [hit] = (await tools.tool_search({query: match.name, limit: 1})).tools
text(ALL_TOOLS === catalog)
text(notes.map(t => t.name).sort())
const declared = match.description.includes("declare const tools")
text(declared && match.description === hit.description)
text(JSON.parse((await tools[match.name]()).content[0].text).length)
`
      for (const [tools, expected] of [
        [ws.tools, '["mcp__notes__add","mcp__notes__list"]'],
        [session.tools, '["mcp__notes__list"]'],
      ] as const) {
        const result = await tools.codeExecute('quickjs', program)
        expect(result.isError).not.toBe(true)
        expect(result.content[0]?.text).toBe(`true\n${expected}\ntrue\n2\n`)
      }
    } finally {
      await ws.close()
    }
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

function barrier(): { wait: Promise<void>; open: () => void } {
  let open = (): void => undefined
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { wait, open }
}

describe('code_execute', () => {
  it.each(['codex', 'claude_code'] as const)(
    'lets race observe completion before all returns in input order in %s mode',
    async (mode) => {
      const entered = barrier()
      const released = barrier()
      const watchdog = AbortSignal.timeout(15_000)
      const gate = async (
        _client: ConfigClient,
        _paths: PathSpec[],
        _texts: string[],
        ctx: Context,
      ): Promise<CommandFnResult> => {
        const step = new FlagView(ctx.flags, ctx.spec).asStr('step') ?? ''
        if (step === 'slow') {
          entered.open()
          await abortable(released.wait, watchdog)
        } else if (step === 'fast') {
          await abortable(entered.wait, watchdog)
        } else if (step === 'release') released.open()
        return [ENC.encode(`${step}\n`), new IOResult()]
      }
      const ws = new Workspace(
        { '/': new RAMVFS() },
        { mode: MountMode.EXEC, machines: [new QuickJsRuntime()], codeMode: mode },
      )
      try {
        ws.registerCli(
          'gate',
          new CLI({
            spec: new CommandSpec({
              name: 'gate',
              arguments: [new Argument('--step', { required: true })],
            }),
            handlers: { '': new CLIHandler({ fn: gate }) },
          }),
        )
        const program = `
const run = step => tools.mcp__gate__gate({step})
const value = result => typeof result === 'string' ? result : result.content[0].text
const calls = [run('slow'), run('fast')]
const winner = await Promise.race(calls)
await run('release')
console.log(value(winner), (await Promise.all(calls)).map(value).join('|'))
`
        const result = await ws.tools.codeExecute('quickjs', program, watchdog)
        expect(result.isError).not.toBe(true)
        expect(result.content[0]?.text).toBe('fast slow|fast\n')
      } finally {
        entered.open()
        released.open()
        await ws.close()
      }
    },
    30_000,
  )

  it('lets an SDK pin one language or let the agent choose', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [new MontyRuntime(), new QuickJsRuntime()],
      },
    )
    try {
      const both = ws.tools.codeTool()
      if (both === undefined) throw new Error('missing code tool')
      expect(both.inputSchema.required).toEqual(['code', 'runtime'])
      expect((await both.execute({ code: 'print(1)' })).isError).toBe(true)
      expect((await both.execute({ code: 'print(1)', runtime: 'host' })).isError).toBe(true)
      const py = ws.tools.codeTool('monty')
      if (py === undefined) throw new Error('missing Python tool')
      expect(py.description).not.toContain('JavaScript')
      expect((await py.execute({ code: "store('count', 41)" })).isError).not.toBe(true)
      const js = { code: "text(load('count')+1)", runtime: 'quickjs' }
      expect((await py.execute(js)).isError).toBe(true)
      expect((await both.execute(js)).content[0]?.text).toBe('42\n')
      const session = await ws.session('js', {
        profile: SessionProfile({ commands: { python3: 'deny' } }),
      })
      const tool = session.tools.codeTool()
      if (tool === undefined) throw new Error('missing JavaScript tool')
      expect(tool.description).not.toContain('Python')
      expect(tool.inputSchema.required).toEqual(['code'])
      expect((await tool.execute({ code: 'text(1)' })).content[0]?.text).toBe('1\n')
    } finally {
      await ws.close()
    }
  }, 30_000)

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
