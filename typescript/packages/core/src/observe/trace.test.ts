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
import { ManualClock } from '../utils/clock.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'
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
