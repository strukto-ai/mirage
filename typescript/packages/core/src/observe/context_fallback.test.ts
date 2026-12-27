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

import { trace, type Attributes, type SpanOptions, type Tracer } from '@opentelemetry/api'
import { describe, expect, it, vi } from 'vitest'
import { currentCaller, bindCaller } from '../context/session_context.ts'
import { MontyRuntime } from '../runtime/python/monty/index.ts'
import { Tool } from '../tools/base.ts'
import { MountMode } from '../types.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'
import { record, revisionFor, recordingScope, startOp } from './context.ts'
import type * as asyncContextModule from '../utils/async_context.ts'

// The browser-runtime branch under node's test runner: the real
// FallbackStorage, no task isolation.
vi.mock('../utils/async_context.ts', async (importOriginal) => {
  const real = await importOriginal<typeof asyncContextModule>()
  return {
    ...real,
    asyncContextIsolatesTasks: false,
    createAsyncContext<T>() {
      return new real.FallbackStorage<T>()
    },
  }
})

function gate(): [Promise<void>, () => void] {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  return [held, release]
}

describe('revision pins on the fallback storage', () => {
  it('a pinned read stays pinned while an unpinned frame shadows it', async () => {
    // Pins are mount state handed over per bind, so every live frame's
    // map is searched: the unpinned op's null frame sits on top and
    // contributes nothing, and the pinned mount's map answers from
    // beneath it, where the slot's newest-wins read answered null.
    const pins = new Map([['/s3/report.json', 'r7']])
    const [holdPinned, releasePinned] = gate()
    const [holdNull, releaseNull] = gate()
    let beneathNull: string | null = null
    const pinned = bindCaller({ ...currentCaller(), revisions: { map: pins } }, async () => {
      await holdPinned
      beneathNull = revisionFor('/s3/report.json')
      releaseNull()
    })
    const unpinned = bindCaller({ ...currentCaller(), revisions: { map: null } }, async () => {
      releasePinned()
      await holdNull
    })
    await Promise.all([pinned, unpinned])
    expect(beneathNull).toBe('r7')
    expect(revisionFor('/s3/report.json')).toBeNull()
  })
})

function captureSpans(): Attributes[] {
  const spans: Attributes[] = []
  const tracer = {
    startSpan(name: string, options: SpanOptions = {}) {
      const attributes: Attributes = { name, ...options.attributes }
      spans.push(attributes)
      const span = trace.wrapSpanContext({
        traceId: 'a'.repeat(32),
        spanId: String(spans.length).padStart(16, '0'),
        traceFlags: 1,
      })
      span.setAttribute = (key, value) => {
        attributes[key] = value
        return span
      }
      return span
    },
  } as Tracer
  trace.setGlobalTracerProvider({ getTracer: () => tracer })
  return spans
}

describe('recording on the fallback storage', () => {
  it('keeps each workspace’s private calls guarded until they settle', async () => {
    const spans = captureSpans()
    const options = { mode: MountMode.EXEC, sessionId: 'same', workspaceId: 'same' }
    const a = new Workspace({ '/': new RAMVFS() }, options)
    const b = new Workspace({ '/': new RAMVFS() }, options)
    const [readyA, enteredA] = gate()
    const [readyB, enteredB] = gate()
    const [holdA, releaseA] = gate()
    const [holdB, releaseB] = gate()
    class Wait extends Tool {
      override readonly write = false
      override async execute(input: string): Promise<string> {
        if (input === 'private-a') {
          enteredA()
          await holdA
        } else {
          enteredB()
          await holdB
        }
        return input
      }
    }
    try {
      await a.addTools({ waitfor: new Wait({ interfaces: { mcp: true } }) })
      await b.addTools({ waitfor: new Wait({ interfaces: { mcp: true } }) })
      const [hit] = await a.tools.search('waitfor', { mcp: true })
      if (!hit?.mcp) throw new Error('missing tool')
      const first = a.tools.call(hit.mcp, { args: ['private-a'] })
      await Promise.race([readyA, first])
      expect((await b.tools.shell('printf visible')).isError).toBeFalsy()
      await b.vfs.write('/visible', new Uint8Array())
      const second = b.tools.call(hit.mcp, { args: ['private-b'] })
      await Promise.race([readyB, second])
      releaseA()
      expect((await first).content[0]?.text).toBe('private-a')
      releaseB()
      expect((await second).content[0]?.text).toBe('private-b')
      expect(spans).toContainEqual(
        expect.objectContaining({
          name: 'shell',
          'mirage.command': 'printf visible',
          'mirage.stdout': 'visible',
        }),
      )
      expect(spans).toContainEqual(
        expect.objectContaining({ name: 'process', 'process.command_line': 'printf visible' }),
      )
      expect(spans).toContainEqual(
        expect.objectContaining({ name: 'vfs.write', 'mirage.vfs.path': '/visible' }),
      )
      expect(JSON.stringify(spans)).not.toContain('private-')
    } finally {
      releaseA()
      releaseB()
      await Promise.all([a.close(), b.close()])
      trace.disable()
    }
  })

  it('keeps a Code Mode shell private when it starts after the first yield', async () => {
    const spans = captureSpans()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [new MontyRuntime()],
      },
    )
    const [start, release] = gate()
    const [done, finish] = gate()
    const shell = ws.codeShell.bind(ws)
    vi.spyOn(ws, 'codeShell').mockImplementationOnce(async (...args) => {
      await start
      const execution = await shell(...args)
      execution.onSettled(finish)
      return execution
    })
    try {
      const first = await ws.tools.codeExecute('monty', "print('private-source')", {
        yieldTimeMs: 0,
      })
      if (!first.cellId) throw new Error('missing cell')
      release()
      await done
      const last = await ws.tools.codeWait(first.cellId)
      expect(last.content[0]?.text).toContain('private-source')
      expect(spans).toContainEqual(expect.objectContaining({ name: 'shell' }))
      expect(JSON.stringify(spans)).not.toContain('private-source')
      await ws.shell('echo visible')
      expect(spans).toContainEqual(expect.objectContaining({ 'mirage.command': 'echo visible' }))
    } finally {
      release()
      await ws.close()
      trace.disable()
    }
  })

  it('a record lands after a concurrent recording settles', async () => {
    // The slot's restore dropped every record written after a
    // concurrent line finished: the recorder read as absent and
    // `record` returned silently. The frame stack keeps the live
    // line's recorder until its own settle.
    const [hold, release] = gate()
    const first = recordingScope(async () => {
      await hold
    })
    const [, records] = await recordingScope(async () => {
      release()
      await first
      record('read', '/x', 'test', 3, startOp())
    })
    expect(records).toHaveLength(1)
    expect(records[0]?.path).toBe('/x')
    await first
  })
})
