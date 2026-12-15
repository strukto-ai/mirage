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
import type { ExecutionStore } from '@struktoai/mirage-core/execution/base'
import { HISTORY_MAX_RECORDS, HISTORY_SECONDS } from '../../src/execution/constants.ts'
import type { Line } from '../../src/execution/line/types.ts'
import type { Process } from '@struktoai/mirage-core/execution/process/types'
import { LineId, MachineName, ProcessId } from '../../src/execution/types.ts'

export function lineOf(n: number, endedAt: number | null = null): Line {
  return {
    id: new LineId(`line_${String(n)}`),
    sessionId: 's',
    command: `echo ${String(n)}`,
    startedAt: n,
    state: endedAt === null ? 'running' : 'exited',
    endedAt,
    exit: endedAt === null ? null : 0,
    signal: null,
    error: null,
  }
}

export function processOf(
  cwd: Process['cwd'],
  pid: number,
  endedAt: number | null = null,
): Process {
  return {
    id: new ProcessId('w', pid),
    sessionId: 's',
    line: new LineId('line_1'),
    parent: 3,
    group: 3,
    command: 'sleep 30',
    cwd,
    machine: new MachineName('docker', 'tools'),
    startedAt: 1.5,
    program: true,
    machinePid: { pid: 4242, started: 1.25, exited: null },
    state: endedAt === null ? 'stopping' : 'exited',
    endedAt,
    exit: endedAt === null ? null : 0,
    signal: null,
    error: null,
    ancestors: [1, 3],
    machineInstance: 'tools-1',
    stdin: 2,
    fd: { 63: 4 },
    argv: [5],
  }
}

/** Shared behavior across independent stores on the same database. */
export function persistentStoreCases(open: () => ExecutionStore, cwd: Process['cwd']): void {
  it('writes a list under its generation', async () => {
    const store = open()
    expect(await store.load('s')).toBeNull()
    expect(await store.casSet('s', { next: 2, generation: 1 }, 0)).toBe(true)
    expect(await store.casSet('s', { next: 3, generation: 1 }, 0)).toBe(false)
    expect(await store.load('s')).toEqual({ next: 2, generation: 1 })
    expect(await store.sessions()).toEqual(['s'])
    expect(await store.casSet('s', { next: 3, generation: 2 }, 1)).toBe(true)
    expect(await store.casSet('s', { next: 4, generation: 3 }, 1)).toBe(false)
    expect(await store.delete('s', 0)).toBe(false)
    expect(await store.delete('s', 2)).toBe(true)
    expect(await store.load('s')).toBeNull()
    expect(await store.delete('s', 0)).toBe(true)
  })

  it('only raises the highest pid, on every store', async () => {
    const [a, b] = [open(), open()]
    expect(await b.highestPid()).toBe(0)
    await a.publish('a', {}, 7)
    await b.publish('b', {}, 3)
    expect(await a.highestPid()).toBe(7)
    expect(await b.highestPid()).toBe(7)
  })

  it('brings a noted record to every store', async () => {
    const a = open()
    const b = open()
    const process = processOf(cwd, 7)
    a.note(lineOf(1))
    const listing = a.findLines()
    const decorated = { ...lineOf(1, 2), group: 1 }
    a.note(decorated)
    a.note(process)
    expect(await a.getLine(decorated.id)).toBe(decorated)
    expect(await listing).toMatchObject([lineOf(1, 2)])
    expect(await a.findProcesses()).toEqual([process])
    expect(await a.getProcess(process.id)).toEqual(process)
    await vi.waitFor(async () => {
      expect(await b.getProcess(process.id)).toEqual(process)
    })
    expect(await b.findProcesses()).toEqual([process])
    expect(await b.findProcesses('other')).toEqual([])
    expect(await b.getLine(decorated.id)).toEqual(lineOf(1, 2))
    expect(await b.findLines()).toEqual([lineOf(1, 2)])
    expect(await b.findLines('other')).toEqual([])
  })

  it('keeps ended records to the history', async () => {
    const a = open()
    const b = open()
    a.note(lineOf(0))
    for (let n = 1; n < HISTORY_MAX_RECORDS + 3; n++) a.note(lineOf(n, n))
    await a.close()
    let kept = (await b.findLines()).map((r) => r.id.value)
    expect(kept).toHaveLength(HISTORY_MAX_RECORDS + 1)
    expect(kept.slice(0, 2)).toEqual(['line_0', 'line_3'])
    const c = open()
    c.note(lineOf(5000, HISTORY_SECONDS + 1000.5))
    await c.close()
    kept = (await b.findLines()).map((r) => r.id.value)
    expect(kept.slice(0, 3)).toEqual(['line_0', 'line_1001', 'line_1002'])
    expect(kept).toHaveLength(28)
  })
}
