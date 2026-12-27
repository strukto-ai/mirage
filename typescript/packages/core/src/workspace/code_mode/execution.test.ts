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
import { currentRequest, inRequest } from '../../io/web/request.ts'
import { QuickJsRuntime } from '../../runtime/js/quickjs/runtime.ts'
import { MontyRuntime } from '../../runtime/python/monty/runtime.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { codeMode, MirageToolOperations, type ToolResult } from '../agent/operations.ts'
import { Workspace } from '../workspace/workspace.ts'
import { CellOutput } from './output.ts'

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
    const first = await inRequest(() =>
      ws.codeCells.run(
        ws.defaultSessionId,
        async () => {
          const owner = currentRequest()
          const execution = await ws.shell('python3 -c "await blocked()"', { stream: true })
          const cancel = execution.cancel.bind(execution)
          vi.spyOn(execution, 'cancel').mockImplementationOnce(() => {
            cancelledInOwner = owner !== null && currentRequest() === owner
            cancel()
          })
          return execution
        },
        0,
      ),
    )
    const cell = first.cellId
    if (!cell) throw new Error(first.text)
    await entered.promise
    const result = await inRequest(() => ws.tools.codeWait(cell, { terminate: true }))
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
  const result = output.take(1024 * 1024, true)
  expect(result.startsWith('A'.repeat(1024 * 1024))).toBe(true)
  expect(result).toContain('4 bytes omitted')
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
