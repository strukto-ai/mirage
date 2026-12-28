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

import { metrics, type Meter } from '@opentelemetry/api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bearerConfig, servedMcp } from '../../tests/fixtures/mcp_server.ts'
import { MontyRuntime } from '../runtime/python/monty/index.ts'
import { Tool } from '../tools/base.ts'
import { MountMode } from '../types.ts'
import { configureLogging } from '../utils/log.ts'
import { ManualClock } from '../utils/clock.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { Session, Workspace } from '../workspace/workspace/workspace.ts'
import { toolSpan } from './trace.ts'

function capture() {
  const add = vi.fn()
  const record = vi.fn()
  const createCounter = vi.fn(() => ({ add }))
  const createHistogram = vi.fn(() => ({ record }))
  const getMeter = vi.fn(() => ({ createCounter, createHistogram }) as unknown as Meter)
  vi.spyOn(metrics, 'getMeterProvider').mockReturnValue({ getMeter })
  return { getMeter, createCounter, createHistogram, add, record }
}

describe('tool metrics without a recording tracer', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it.each([undefined, '0', 'yes'])('skips the meter and clock when disabled (%s)', async (flag) => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', flag)
    const provider = vi.spyOn(metrics, 'getMeterProvider')
    const clock = new ManualClock()
    const now = vi.spyOn(clock, 'monotonic')
    await toolSpan(clock, 'tool.call', {}, (_, fail) => {
      fail()
      return Promise.resolve()
    })
    expect(provider).not.toHaveBeenCalled()
    expect(now).not.toHaveBeenCalled()
  })

  it('still invokes tools on hosts with missing, typed or restricted environment bindings', async () => {
    const clock = new ManualClock()
    const meter = vi.spyOn(metrics, 'getMeterProvider')
    const denied = {
      get MIRAGE_TOOL_METRICS(): never {
        throw new Error('private-value')
      },
    }
    for (const host of [undefined, { env: { MIRAGE_TOOL_METRICS: 1 } }, { env: denied }]) {
      vi.stubGlobal('process', host)
      const answer = await toolSpan(clock, 'tool.call', {}, () => Promise.resolve(42))
      vi.unstubAllGlobals()
      expect(answer).toBe(42)
    }
    expect(meter).not.toHaveBeenCalled()
  })

  it('counts nested failures independently and never tags data from calls', async () => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', ' True ')
    const meter = capture()
    const mcp = await servedMcp()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      await ws.tools.list()
      await ws.tools.search('private-query')
      expect((await ws.tools.codeWait('private-id')).isError).toBe(true)
      expect((await ws.tools.write('/private-path', 'private-text')).isError).toBeFalsy()
      expect((await ws.tools.call('read', { path: '/private-missing' })).isError).toBe(true)
      const handled = await ws.tools.codeExecute('monty', 'await mcp__fruit__fail_always()')
      expect(handled.isError).toBeFalsy()
      expect((await ws.tools.codeExecute('monty', '1 / 0')).isError).toBe(true)
    } finally {
      await ws.close()
      await mcp.close()
    }
    expect(meter.getMeter).toHaveBeenCalledExactlyOnceWith('mirage.observe')
    expect(meter.createCounter).toHaveBeenCalledExactlyOnceWith('mirage.operation.count', {
      unit: '{operation}',
    })
    expect(meter.createHistogram).toHaveBeenCalledExactlyOnceWith('mirage.operation.duration', {
      unit: 's',
      advice: {
        explicitBucketBoundaries: [
          0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
        ],
      },
    })
    const results = [
      { operation: 'tool.call', outcome: 'success' },
      { operation: 'tool.call', outcome: 'error' },
      { operation: 'tool.call', outcome: 'error' },
      { operation: 'code.execute', outcome: 'success' },
      { operation: 'code.execute', outcome: 'error' },
    ]
    expect(meter.add.mock.calls).toEqual(results.map((labels) => [1, labels]))
    expect(meter.record).toHaveBeenCalledTimes(results.length)
    for (const [i, labels] of results.entries()) {
      expect(meter.record).toHaveBeenNthCalledWith(i + 1, expect.any(Number), labels)
    }
  })

  it('counts a yielded program once at its first response, even if the cell later fails', async () => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', '1')
    const meter = capture()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      // Validation before dispatch starts no operation.
      for (const key of ['yield_time_ms', 'max_output_tokens']) {
        const invalid = await ws.tools.call('code_execute', { code: '1', [key]: null })
        expect(invalid.isError).toBe(true)
        expect(invalid.content[0]?.text).toContain(key)
      }
      for (const name of ['write', 'edit']) {
        expect((await ws.tools.call(name, {})).isError).toBe(true)
      }
      expect(meter.getMeter).not.toHaveBeenCalled()
      const first = await ws.tools.codeExecute('monty', 'yield_control()\n1 / 0')
      if (!first.cellId) throw new Error('expected a yielded cell')
      const labels = { operation: 'code.execute', outcome: 'success' }
      expect(meter.add).toHaveBeenCalledExactlyOnceWith(1, labels)
      const last = await ws.tools.codeWait(first.cellId)
      expect(last.isError).toBe(true)
      expect(meter.add).toHaveBeenCalledTimes(1)
      expect(meter.record).toHaveBeenCalledExactlyOnceWith(expect.any(Number), labels)
    } finally {
      await ws.close()
    }
  })

  it("uses the workspace's monotonic clock for tool latency in seconds", async () => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', '1')
    const meter = capture()
    const clock = new ManualClock()
    class Tick extends Tool {
      override readonly write = false
      override execute(): Promise<string> {
        clock.advance(0.125)
        return Promise.resolve('ok')
      }
    }
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { clock, mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      await ws.addTools({ tick: new Tick({ interfaces: { mcp: true } }) })
      const result = await ws.tools.codeExecute('monty', 'await mcp__tick__tick(args=[])')
      expect(result.isError).toBeFalsy()
      expect(meter.record.mock.calls).toEqual([
        [0.125, { operation: 'tool.call', outcome: 'success' }],
        [0.125, { operation: 'code.execute', outcome: 'success' }],
      ])
    } finally {
      await ws.close()
    }
  })

  it('excludes built-in discovery and polling while allowing registrations of the same name', async () => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', '1')
    const meter = capture()
    const clock = new ManualClock()
    const now = vi.spyOn(clock, 'monotonic')
    for (const name of ['code_wait', 'tool_search', 'tools_list', 'tools_search']) {
      await toolSpan(
        clock,
        'tool.call',
        { 'mirage.tool.name': name, 'mirage.tool.kind': 'builtin' },
        () => Promise.resolve(),
      )
    }
    await toolSpan(clock, 'private-operation' as 'tool.call', {}, () => Promise.resolve())
    expect(now).not.toHaveBeenCalled()
    await toolSpan(
      clock,
      'tool.call',
      { 'mirage.tool.name': 'code_wait', 'mirage.tool.kind': 'mcp' },
      () => clock.sleep(0.125),
    )
    const labels = { operation: 'tool.call', outcome: 'success' }
    expect(meter.add).toHaveBeenCalledExactlyOnceWith(1, labels)
    expect(meter.record).toHaveBeenCalledExactlyOnceWith(0.125, labels)
  })

  it('picks up a late provider, preserves thrown errors and isolates concurrent outcomes', async () => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', 'true')
    const clock = new ManualClock()
    await toolSpan(clock, 'tool.call', {}, () => Promise.resolve())
    const meter = capture()
    const reason = new Error('private-error')
    const calls = await Promise.allSettled([
      toolSpan(clock, 'tool.call', {}, () => Promise.reject(reason)),
      toolSpan(clock, 'tool.call', {}, () => Promise.resolve(42)),
    ])
    expect(calls).toEqual([
      { status: 'rejected', reason },
      { status: 'fulfilled', value: 42 },
    ])
    expect(meter.add.mock.calls).toEqual([
      [1, { operation: 'tool.call', outcome: 'error' }],
      [1, { operation: 'tool.call', outcome: 'success' }],
    ])
  })

  it.each(['start', 'finish', 'meter'])(
    'keeps the cell handle when %s and logging fail',
    async (fault) => {
      vi.stubEnv('MIRAGE_TOOL_METRICS', '1')
      const meter = capture()
      const clock = new ManualClock()
      const broken = (): never => {
        throw new Error('private-value')
      }
      if (fault === 'meter') meter.add.mockImplementation(broken)
      else {
        const read = vi.spyOn(clock, 'monotonic')
        if (fault === 'finish') read.mockReturnValueOnce(0)
        read.mockImplementationOnce(broken)
      }
      // Inject only the measurement clock. Monty still has its execution clock.
      vi.spyOn(Session.prototype, 'recordClock', 'get').mockReturnValue(clock)
      const debug = vi.fn(broken)
      const prior = configureLogging({
        levels: { 'mirage.observe.trace': 'debug' },
        sink: { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      })
      const ws = new Workspace(
        { '/': new RAMVFS() },
        { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
      )
      try {
        const first = await ws.tools.codeExecute('monty', "yield_control()\nprint('done')")
        if (!first.cellId) throw new Error('expected a yielded cell')
        const last = await ws.tools.codeWait(first.cellId)
        expect(last.content[0]?.text).toContain('done')
        expect(debug).toHaveBeenCalledExactlyOnceWith('Could not record tool metrics', {
          logger: 'mirage.observe.trace',
        })
        expect(meter.add).toHaveBeenCalledTimes(fault === 'meter' ? 1 : 0)
      } finally {
        configureLogging(prior)
        await ws.close()
      }
    },
  )

  it('preserves the original cancellation if the final clock read throws', async () => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', 'true')
    const clock = new ManualClock()
    vi.spyOn(clock, 'monotonic')
      .mockReturnValueOnce(0)
      .mockImplementationOnce(() => {
        throw new Error('private-clock')
      })
    const reason = new DOMException('cancelled', 'AbortError')
    await expect(toolSpan(clock, 'tool.call', {}, () => Promise.reject(reason))).rejects.toBe(
      reason,
    )
  })

  it('counts a cancelled Monty write once even while its cache cleanup is blocked', async () => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', '1')
    const meter = capture()
    const mcp = await servedMcp()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered = false
    let cleaned = false
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      const agent = await ws.session('agent')
      const drop = ws.registry.dropCaches.bind(ws.registry)
      vi.spyOn(ws.registry, 'dropCaches').mockImplementation(async (client) => {
        if (client == null) return drop(client)
        entered = true
        await gate
        await drop(client)
        cleaned = true
      })
      const running = agent.tools.codeExecute('monty', 'await mcp__fruit__add_item(name="pear")')
      const aborted = expect(running).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => {
        expect(entered).toBe(true)
      })
      await ws.cancel('agent')
      await aborted
      expect(cleaned).toBe(false)
      const labels = { operation: 'tool.call', outcome: 'error' }
      expect(meter.add).toHaveBeenCalledWith(1, labels)
      expect(meter.record).toHaveBeenCalledWith(expect.any(Number), labels)
      release()
      await vi.waitFor(() => {
        expect(cleaned).toBe(true)
      })
    } finally {
      release()
      await ws.close()
      await mcp.close()
    }
    expect(meter.add).toHaveBeenCalledTimes(2)
    expect(meter.record).toHaveBeenCalledTimes(2)
  })

  it('does not let a broken meter replace a result or exception', async () => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', 'true')
    const meter = capture()
    const clock = new ManualClock()
    meter.add.mockImplementation(() => {
      throw new Error('private-provider')
    })
    await expect(toolSpan(clock, 'tool.call', {}, () => Promise.resolve(42))).resolves.toBe(42)
    const reason = new Error('private-error')
    await expect(toolSpan(clock, 'tool.call', {}, () => Promise.reject(reason))).rejects.toBe(
      reason,
    )
    expect(meter.add).toHaveBeenCalledTimes(2)
  })
})
