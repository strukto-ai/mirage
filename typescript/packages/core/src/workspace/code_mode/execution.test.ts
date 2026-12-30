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
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { IOResult } from '../../io/types.ts'
import { currentRequest, withinRequest } from '../../io/web/request.ts'
import type { Action } from '../../policy/types.ts'
import { QuickJsRuntime } from '../../runtime/js/quickjs/runtime.ts'
import { MontyRuntime } from '../../runtime/python/monty/runtime.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { codeMode, MirageToolOperations } from '../agent/operations.ts'
import { Workspace } from '../workspace/workspace.ts'
import { parseSource } from './input.ts'
import { CellOutput } from './output.ts'
import type { ToolResult } from '../agent/types.ts'

const text = (result: ToolResult): string => result.content.map((item) => item.text).join('')

it('drains Monty observations once in the owning session', () => observations('monty'))
it.skipIf(!process.env.MIRAGE_QUICKJS_HOME)(
  'drains QuickJS observations once in the owning session',
  () => observations('quickjs'),
)

async function observations(runtime: 'monty' | 'quickjs'): Promise<void> {
  const js = runtime === 'quickjs'
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: [js ? new QuickJsRuntime() : new MontyRuntime()] },
  )
  try {
    const session = await ws.session('owner')
    const code = codeMode(session)
    expect(code.wait.name).toBe('code_wait')
    expect(await session.tools.offered()).toContain('code_wait')
    expect(code.wait.inputSchema.required).toEqual(['cell_id'])
    const program = js
      ? "text('π🐍'); yield_control(); text('last'); exit(); text('wrong')"
      : "print('π🐍')\nyield_control()\nprint('last')\nexit()\nprint('wrong')"
    const started = await code.execute({ code: program })
    const cellId = started.cellId
    expect(cellId, text(started)).toBeTruthy()
    if (!cellId) throw new Error('No cell')
    expect(text(started)).toBe(`Script running with cell ID ${cellId}\nπ🐍\n`)
    expect((await ws.tools.codeWait(cellId, { terminate: true })).isError).toBe(true)
    const result = await new MirageToolOperations(session).call('code_wait', { cell_id: cellId })
    expect(text(result)).toBe('Script completed\nlast\n')
    expect(result.isError).toBeFalsy()
    expect(result.cellId).toBeUndefined()
    expect((await code.wait.execute({ cell_id: cellId })).isError).toBe(true)
    const progress = "notify('almost'); " + (js ? "text('ok')" : "print('ok')")
    const notes: string[] = []
    const answer = await session.tools.codeExecute(runtime, progress, {
      notify: (value) => notes.push(value),
    })
    expect(text(answer)).toBe('ok\n')
    expect(notes).toEqual(['almost'])
    expect(text(await code.execute({ code: progress }))).toContain('[Notification] almost')
    const limited = await code.execute({
      code: js ? "text('abc🐍')" : "print('abc🐍')",
      max_output_tokens: 1,
    })
    expect(text(limited)).toBe('abc\n[Code Mode output truncated, 5 bytes omitted]\n')
    if (js) {
      const args = { code: '// @exec: {"yield_time_ms": 0}\ntext("done")' }
      const next = await code.execute(args)
      expect(next.cellId).toBeTruthy()
      expect(text(await code.wait.execute({ cell_id: next.cellId }))).toBe(
        'Script completed\ndone\n',
      )
      for (const header of ['{', '[]', '{"unknown": 2}', '{"yield_time_ms": true}']) {
        expect((await code.execute({ code: `// @exec: ${header}\nexit()` })).isError).toBe(true)
      }
    }
  } finally {
    await ws.close()
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it('keeps the cell on poll timeout or waiter abort and joins termination', async () => {
  const entered = deferred()
  const gate = deferred()
  const monty = new MontyRuntime()
  monty.externalLookup = {
    blocked: async () => {
      entered.resolve()
      await gate.promise
      return null
    },
  }
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC, machines: [monty] })
  try {
    const code = codeMode(ws)
    const first = await code.execute({ code: 'await blocked()', yield_time_ms: 0 })
    expect(first.cellId).toBeTruthy()
    const args = { cell_id: first.cellId }
    await entered.promise
    expect((await code.wait.execute({ ...args, yield_time_ms: 0 })).cellId).toBe(first.cellId)
    const controller = new AbortController()
    const pending = code.wait.execute(args, controller.signal)
    await expect(
      code.wait.execute({ ...args, terminate: true }, AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(text(await code.wait.execute(args))).toContain('active waiter')
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(text(await code.wait.execute({ ...args, terminate: true }))).toBe('Script terminated\n')
    expect((await code.wait.execute(args)).isError).toBe(true)
    expect(text(await code.execute({ code: "print('ok')" }))).toBe('ok\n')
    for (const extra of [
      { yield_time_ms: -1 },
      { max_output_tokens: null },
      { max_output_tokens: false },
      { unknown: 0 },
    ]) {
      expect((await code.execute({ code: 'exit()', ...extra })).isError).toBe(true)
    }
    for (const bad of [
      {},
      { cell_id: '' },
      { cell_id: 'x', max_tokens: -1 },
      { cell_id: 'x', terminate: 1 },
    ]) {
      expect((await code.wait.execute(bad)).isError).toBe(true)
    }
  } finally {
    gate.resolve()
    await ws.close()
  }
})

it('reserves cell slots per session until collection and refuses to start at capacity', async () => {
  const ws = new Workspace({}, { mode: MountMode.EXEC })
  const cells = ws.codeCells
  const start = vi.fn(() => ws.shell(':', { stream: true }))
  try {
    const first = await cells.run('owner', start, 0)
    if (!first.cellId) throw new Error(first.text)
    for (let i = 1; i < 32; i++) await cells.run('owner', start, 0)
    expect(await cells.run('owner', start, 0)).toEqual({
      isError: true,
      text: 'code_execute: collect or terminate an existing cell first\n',
    })
    expect(start).toHaveBeenCalledTimes(32)
    expect((await cells.run('other', start)).isError).toBe(false)
    expect((await cells.wait('owner', first.cellId)).text).toBe('Script completed\n')
    expect((await cells.run('owner', start)).isError).toBe(false)
    expect(cells.count('owner')).toBe(31)
  } finally {
    await ws.close()
  }
})

it('separates a yield from output still in transit and ignores a second unobserved yield', async () => {
  const ws = new Workspace({}, { mode: MountMode.EXEC })
  try {
    const first = await ws.codeCells.run('owner', async (control) => {
      control('yield', '2')
      control('yield', '6')
      return ws.shell('printf πlast', { stream: true })
    })
    if (!first.cellId) throw new Error(first.text)
    expect(first.text).toBe('Script running with cell ID ' + first.cellId + '\nπ')
    expect((await ws.codeCells.wait('owner', first.cellId)).text).toBe('Script completed\nlast')
  } finally {
    await ws.close()
  }
})

it('reports a host failure after yield once and frees its slot', async () => {
  const ws = new Workspace({}, { mode: MountMode.EXEC })
  const gate = deferred()
  try {
    const first = await ws.codeCells.run('owner', async (control) => {
      control('yield', '0')
      await gate.promise
      throw new Error('engine failed')
    })
    if (!first.cellId) throw new Error(first.text)
    gate.resolve()
    await expect(ws.codeCells.wait('owner', first.cellId)).rejects.toThrow('engine failed')
    expect(ws.codeCells.count('owner')).toBe(0)
  } finally {
    gate.resolve()
    await ws.close()
  }
})

it('polls a Worker cell through a later yield and completion across requests', async () => {
  const ws = new Workspace({}, { mode: MountMode.EXEC })
  const firstGate = deferred()
  const lastGate = deferred()
  try {
    const first = await withinRequest(() =>
      ws.codeCells.run(
        'owner',
        async (control) => {
          await firstGate.promise
          control('yield', '0')
          await lastGate.promise
          return ws.shell('printf done', { stream: true })
        },
        0,
      ),
    )
    const id = first.cellId
    if (!id) throw new Error(first.text)
    const wait = () => withinRequest(() => ws.codeCells.wait('owner', id))
    const next = wait()
    firstGate.resolve()
    expect((await next).cellId).toBe(id)
    lastGate.resolve()
    expect((await wait()).text).toBe('Script completed\ndone')
  } finally {
    firstGate.resolve()
    lastGate.resolve()
    await ws.close()
  }
})

it('aborts a yielded Worker cell in the request that owns its I/O', async () => {
  const entered = deferred()
  const gate = deferred()
  const monty = new MontyRuntime()
  monty.externalLookup = {
    blocked: async () => {
      entered.resolve()
      await gate.promise
      return null
    },
  }
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC, machines: [monty] })
  let cancelledInOwner = false
  try {
    ws.codeCells.withinRequest = withinRequest
    const codeShell = ws.codeShell.bind(ws)
    vi.spyOn(ws, 'codeShell').mockImplementationOnce(async (...args) => {
      const owner = currentRequest()
      const execution = await codeShell(...args)
      const cancel = execution.cancel.bind(execution)
      vi.spyOn(execution, 'cancel').mockImplementationOnce(() => {
        cancelledInOwner = owner !== null && currentRequest() === owner
        cancel()
      })
      return execution
    })
    const first = await ws.tools.codeExecute('monty', 'await blocked()', { yieldTimeMs: 0 })
    const cell = first.cellId
    if (!cell) throw new Error(text(first))
    await entered.promise
    const result = await ws.tools.codeWait(cell, { terminate: true })
    expect(text(result)).toBe('Script terminated\n')
    expect(cancelledInOwner).toBe(true)
  } finally {
    gate.resolve()
    await ws.close()
  }
})

it.each([false, true])(
  'delivers pending output once on termination (abort waiter: %s)',
  async (abort) => {
    const gate = deferred()
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC })
    try {
      const first = await ws.codeCells.run(
        ws.defaultSessionId,
        async (control) => {
          await gate.promise
          control('limit', 'last warning')
          return ws.shell(':', { stream: true })
        },
        0,
      )
      if (!first.cellId) throw new Error(first.text)
      const controller = new AbortController()
      const waiting = ws.tools.codeWait(first.cellId, { signal: controller.signal })
      const stopping = ws.tools.codeWait(first.cellId, { terminate: true })
      if (abort) {
        controller.abort()
        await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
      }
      gate.resolve()
      const terminal = 'Script terminated\n'
      if (!abort) expect(text(await waiting)).toBe(terminal + 'last warning\n')
      expect(text(await stopping)).toBe(terminal + (abort ? 'last warning\n' : ''))
      expect((await ws.tools.codeWait(first.cellId)).isError).toBe(true)
    } finally {
      gate.resolve()
      await ws.close()
    }
  },
)

it('prevents a reused session from collecting old cells during store deletion', async () => {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
  )
  const store = ws.sessionManager.store
  const remove = store.delete.bind(store)
  const entered = deferred()
  const release = deferred()
  vi.spyOn(store, 'delete').mockImplementationOnce(async (keys) => {
    entered.resolve()
    await release.promise
    await remove(keys)
  })
  try {
    const owner = await ws.session('owner')
    const old = await owner.tools.codeExecute('monty', "store('key', 'old')\nyield_control()")
    if (!old.cellId) throw new Error(text(old))
    const closing = ws.closeSession('owner')
    let fresh: ToolResult
    try {
      await entered.promise
      const replacement = await ws.session('owner')
      expect((await replacement.tools.codeWait(old.cellId)).isError).toBe(true)
      await replacement.vfsMd('/VFS.md')
      fresh = await replacement.tools.codeExecute('monty', "print(load('key'))", { yieldTimeMs: 0 })
    } finally {
      release.resolve()
      await closing
    }
    if (!fresh.cellId) throw new Error(text(fresh))
    const current = await ws.session('owner')
    expect(current.vfs.isMount('/VFS.md')).toBe(true)
    expect(text(await current.tools.codeWait(fresh.cellId))).toBe('Script completed\nNone\n')
  } finally {
    await ws.close()
  }
})

it('allows only Codex directives to shorten the caller’s wait', () => {
  for (const [caller, program, expected] of [
    [2 ** 31 - 1, 0, 0],
    [20, 50, 20],
  ] as const) {
    const code = '// @exec: {"yield_time_ms":' + String(program) + '}\ntext(1)'
    expect(parseSource(code, false, caller)).toMatchObject({ code, yieldTimeMs: caller })
    expect(parseSource(code, true, caller)).toMatchObject({
      code: 'text(1)',
      yieldTimeMs: expected,
    })
  }
})

it('preserves UTF-8 and reports buffer loss', () => {
  const output = new CellOutput()
  const data = new TextEncoder().encode('π')
  output.append(data.slice(0, 1))
  expect(output.take(undefined, false)).toBe('')
  output.append(data.slice(1))
  expect(output.take(undefined, false)).toBe('π')
  output.append(data.slice(0, 1))
  expect(output.take(undefined, false)).toBe('')
  output.append(data.slice(1))
  expect(output.take(0, true)).toContain('2 bytes omitted')
  output.append(new Uint8Array(1024 * 1024 + 4).fill(65))
  output.append(new Uint8Array(8))
  const result = output.take(1024 * 1024, true)
  expect(result.startsWith('A'.repeat(1024 * 1024))).toBe(true)
  expect(result).toContain('12 bytes omitted')
  output.append(new TextEncoder().encode('ok'))
  output.warnings.push('limit reached')
  expect(output.take(undefined, true)).toBe('ok\nlimit reached\n')
})

it('delivers progress independently of wait and closes handles with their session', async () => {
  const gate = deferred()
  const delivered = deferred()
  const messages: string[] = []
  const monty = new MontyRuntime()
  monty.externalLookup = { blocked: () => gate.promise }
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC, machines: [monty] })
  try {
    const session = await ws.session('owner')
    const first = await session.tools.codeExecute(
      'monty',
      "print('start')\nyield_control()\nawait blocked()\nnotify('progress')\nprint('end')",
      {
        notify: (message) => {
          messages.push(message)
          delivered.resolve()
        },
      },
    )
    if (!first.cellId) throw new Error(text(first))
    expect(text(first)).toMatch(/start\n$/)
    expect(messages).toEqual([])
    gate.resolve()
    await delivered.promise
    expect(messages).toEqual(['progress'])
    const last = await session.tools.codeWait(first.cellId)
    expect(text(last)).toBe('Script completed\nend\n')
    const failed = await session.tools.codeExecute('monty', 'yield_control()\n1 / 0')
    if (!failed.cellId) throw new Error(text(failed))
    const error = await session.tools.codeWait(failed.cellId, { maxTokens: 1 })
    expect(error.isError).toBe(true)
    expect(text(error)).toMatch(/Script failed[\s\S]*truncated/)
    const stale = await session.tools.codeExecute('monty', 'yield_control()')
    if (!stale.cellId) throw new Error(text(stale))
    await ws.closeSession('owner')
    const reopened = await ws.session('owner')
    expect((await reopened.tools.codeWait(stale.cellId)).isError).toBe(true)
  } finally {
    gate.resolve()
    await ws.close()
  }
})

it.each<Action | null>([null, { kind: 'deny', reason: 'no' }])(
  'tells the agent what the policies let through of a judged program (%o)',
  async (answer) => {
    const asked = new Map<string, string[]>()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [new MontyRuntime()],
        policies: [
          {
            postExecute(ctx) {
              const wrote = [ctx.output, ctx.stderr].map((data) => new TextDecoder().decode(data))
              asked.set(ctx.line.split(' ')[0] ?? '', wrote)
              return answer
            },
          },
        ],
        codeModeLimits: { maxCalls: 1 },
      },
    )
    ws.registerCli(
      'probe',
      new CLI({
        spec: new CommandSpec({ name: 'probe', subcommands: [new CommandSpec({ name: 'run' })] }),
        handlers: { run: new CLIHandler({ fn: () => Promise.resolve([null, new IOResult()]) }) },
      }),
    )
    const heard: string[] = []
    try {
      // The yield answers at once, with nothing the policy has not judged.
      const first = await ws.tools.codeExecute(
        'monty',
        `notify('secret')
for _ in range(2):
    try:
        await mcp__probe__run()
    except RuntimeError:
        pass
yield_control()
print('last')`,
        { yieldTimeMs: 60_000, notify: (message) => heard.push(message) },
      )
      if (!first.cellId) throw new Error(text(first))
      expect(text(first)).toBe(`Script running with cell ID ${first.cellId}\n`)
      const last = await ws.tools.codeWait(first.cellId)
      const [printed = '', said = ''] = asked.get('python3') ?? []
      expect(printed).toBe('[Notification] secret\nlast\n')
      expect(said).toMatch(/^mcp__probe__run: TOTAL_CALLS_EXCEEDED \(2 > 1\)/)
      expect(text(last)).toBe(
        answer === null
          ? `Script completed\n${printed}${said}`
          : 'Script failed\npython3: Permission denied\npolicy denied: no\n',
      )
      expect(heard).toEqual([])
    } finally {
      await ws.close()
    }
  },
)
