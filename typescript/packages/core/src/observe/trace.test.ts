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
import { MountMode } from '../types.ts'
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
    const now = vi.spyOn(performance, 'now')
    await toolSpan('tool.call', {}, (_, fail) => {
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

  it('excludes built-in discovery and polling while allowing registrations of the same name', async () => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', '1')
    const meter = capture()
    const now = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(225)
    for (const name of ['code_wait', 'tool_search', 'tools_list', 'tools_search']) {
      await toolSpan('tool.call', { 'mirage.tool.name': name, 'mirage.tool.kind': 'builtin' }, () =>
        Promise.resolve(),
      )
    }
    await toolSpan('private-operation' as 'tool.call', {}, () => Promise.resolve())
    expect(now).not.toHaveBeenCalled()
    await toolSpan(
      'tool.call',
      { 'mirage.tool.name': 'code_wait', 'mirage.tool.kind': 'mcp' },
      () => Promise.resolve(),
    )
    const labels = { operation: 'tool.call', outcome: 'success' }
    expect(meter.add).toHaveBeenCalledExactlyOnceWith(1, labels)
    expect(meter.record).toHaveBeenCalledExactlyOnceWith(0.125, labels)
  })

  it('picks up a late provider, preserves thrown errors and isolates concurrent outcomes', async () => {
    vi.stubEnv('MIRAGE_TOOL_METRICS', 'true')
    await toolSpan('tool.call', {}, () => Promise.resolve())
    const meter = capture()
    const reason = new Error('private-error')
    const calls = await Promise.allSettled([
      toolSpan('tool.call', {}, () => Promise.reject(reason)),
      toolSpan('tool.call', {}, () => Promise.resolve(42)),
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
    meter.add.mockImplementation(() => {
      throw new Error('private-provider')
    })
    await expect(toolSpan('tool.call', {}, () => Promise.resolve(42))).resolves.toBe(42)
    const reason = new Error('private-error')
    await expect(toolSpan('tool.call', {}, () => Promise.reject(reason))).rejects.toBe(reason)
    expect(meter.add).toHaveBeenCalledTimes(2)
  })
})
