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

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { onLog } from '../test-utils.ts'
import { PathSpec } from '../types.ts'
import { Channel } from '../shell/console/index.ts'
import { type Clock, ManualClock } from '../utils/clock.ts'
import type { SqlDriver } from '../vfs/sql/types.ts'
import { fileDriver } from '../../tests/workspace/fixtures/sqlite_driver.ts'
import { lineOf, persistentStoreCases, processOf } from '../../tests/fixtures/execution_store.ts'
import { HISTORY_SECONDS } from './constants.ts'
import type { JobHandle, JobRunner } from './job/handle.ts'
import { JobTable } from './job/table.ts'
import { SqlExecutionStore } from './sql.ts'

const enc = new TextEncoder()

/** A runner that ends only through its abort. */
function pending(abort: AbortController): JobRunner {
  return () =>
    new Promise((_resolve, reject) => {
      abort.signal.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'))
      })
    })
}

describe('SqlExecutionStore', () => {
  let dir = ''
  const drivers: SqlDriver[] = []
  const opened: SqlExecutionStore[] = []

  function open(leaseSeconds: number | null = 30, clock?: Clock): SqlExecutionStore {
    if (dir === '') dir = mkdtempSync(join(tmpdir(), 'mirage-execution-'))
    const driver = fileDriver(join(dir, 'execution.db'))
    drivers.push(driver)
    const store = new SqlExecutionStore(driver, 'test/', leaseSeconds, clock)
    opened.push(store)
    return store
  }

  async function openPair() {
    const writer = open()
    const reader = open()
    const driver = drivers[0]
    if (driver === undefined) throw new Error('missing writer driver')
    await writer.load('s')
    return { writer, reader, driver }
  }

  afterEach(async () => {
    for (const store of opened.splice(0)) await store.close()
    for (const driver of drivers.splice(0)) await driver.close()
    if (dir !== '') rmSync(dir, { recursive: true, force: true })
    dir = ''
  })

  persistentStoreCases(open, PathSpec.fromStrPath('/m'))

  // A console is one stream every store on the database reaches by name; a
  // reader waiting on another store wakes once a chunk or the ending lands,
  // and nothing is appended past the ending.
  it('brings a console to every store and ends it once', async () => {
    const writer = open().console('c')
    const reader = open().console('c')
    const waiting = reader.wait(1)
    expect((await writer.append(Channel.STDOUT, enc.encode('hi'))).seq).toBe(0)
    expect((await writer.append(Channel.STDERR, enc.encode('oops'))).seq).toBe(1)
    await waiting
    const [chunks, cursor, dropped] = await reader.readFrom(0)
    expect(chunks.map((c) => [c.channel, new TextDecoder().decode(c.data)])).toEqual([
      [Channel.STDOUT, 'hi'],
      [Channel.STDERR, 'oops'],
    ])
    expect([cursor, dropped]).toEqual([2, false])
    const ended = writer.waitEnded()
    await reader.append(Channel.CONTROL, enc.encode('exit:0'))
    await ended
    const late = await writer.append(Channel.STDOUT, enc.encode('late'))
    expect([late.seq, late.channel]).toEqual([2, Channel.CONTROL])
    expect((await reader.readFrom(0))[0]).toHaveLength(3)
  })

  it('drops a console once no list names it', async () => {
    const store = open()
    await store.console('c').append(Channel.STDOUT, enc.encode('x'))
    expect(await store.casSet('s', { jobs: { 1: { console: 'c' } }, generation: 1 }, 0)).toBe(true)
    expect(await store.casSet('s', { jobs: {}, generation: 2 }, 1)).toBe(true)
    expect((await open().console('c').readFrom(0))[0]).toEqual([])
  })

  it('lets one daemon hold the lease while it renews', async () => {
    // Both stores read one manual clock, so the lease lapses when the test
    // moves it. On real time a runner that took 0.2 s between two calls
    // lapsed it early, and the next daemon took the lease it was refused.
    const clock = new ManualClock()
    const a = open(0.2, clock)
    const b = open(0.2, clock)
    expect(await a.holder()).toBeNull()
    expect(await a.lease('a')).toBeNull()
    expect(await b.lease('b')).toBe('a')
    await b.release('b')
    expect(await a.lease('a')).toBeNull()
    clock.advance(0.3)
    expect(await b.holder()).toBeNull()
    expect(await b.lease('b')).toBeNull()
    expect(await a.lease('a')).toBe('b')
  })

  it('brings a daemon’s processes and stops to every store', async () => {
    const a = open()
    const b = open()
    await a.publish('a', { 2: { pid: 2 } }, 7)
    await b.publish('b', {}, 3)
    expect(await b.processes()).toEqual({ a: { 2: { pid: 2 } } })
    expect(await b.highestPid()).toBe(7)
    await b.requestStop('a', 2, 15)
    await b.requestStop('a', 3, 9)
    expect(await a.takeStops('a')).toEqual([
      [2, 15],
      [3, 9],
    ])
    expect(await a.takeStops('a')).toEqual([])
    await a.publish('a', {})
    expect(await b.processes()).toEqual({})
  })

  it('lets a table on another store kill and wait on a job', async () => {
    const a = new JobTable(open())
    const b = new JobTable(open())
    const abort = new AbortController()
    const job: JobHandle = await a.submit({
      command: 'sleep 30',
      run: pending(abort),
      abort,
      cwd: '/',
      sessionId: 's',
    })
    await b.sync('s')
    expect(b.listJobs('s').map((j) => j.state)).toEqual(['running'])
    expect(await b.kill(1, 's', 15)).toBe(true)
    expect((await b.wait(1, 's')).exitCode).toBe(143)
    await job.process?.join()
    expect([job.signal, job.exitCode]).toEqual([15, 143])
    await a.close()
  })

  it('lists updates that commit on either side of the database read', async () => {
    const { writer, reader, driver } = await openPair()
    const query = driver.query.bind(driver)
    const first = lineOf(1, 3)
    const second = lineOf(2, 4)
    vi.spyOn(driver, 'query').mockImplementationOnce(async (sql, params) => {
      writer.note(first)
      await vi.waitFor(async () => {
        expect(await reader.getLine(first.id)).toEqual(first)
      })
      const rows = await query(sql, params)
      writer.note(second)
      await vi.waitFor(async () => {
        expect(await reader.getLine(second.id)).toEqual(second)
      })
      return rows
    })
    writer.note(lineOf(1))
    writer.note(lineOf(2))
    expect(await writer.findLines()).toEqual([first, second])
  })

  it.each(['line', 'process'])('drops %s records pruned during a listing', async (kind) => {
    const { writer, reader, driver } = await openPair()
    const query = driver.query.bind(driver)
    const make = kind === 'line' ? lineOf : processOf.bind(null, PathSpec.fromStrPath('/m'))
    const find = (store: SqlExecutionStore) =>
      kind === 'line' ? store.findLines() : store.findProcesses()
    const expired = make(1, 1)
    writer.note(expired)
    await vi.waitFor(async () => {
      expect(await find(reader)).toEqual([expired])
    })
    const late = make(2, 2)
    const retained = make(3, HISTORY_SECONDS + 3)
    const pending = make(4)
    vi.spyOn(driver, 'query').mockImplementationOnce(async (sql, params) => {
      const rows = await query(sql, params)
      writer.note(late)
      await vi.waitFor(async () => {
        expect(await find(reader)).toEqual([expired, late])
      })
      writer.note(retained)
      await vi.waitFor(async () => {
        expect(await find(reader)).toEqual([retained])
      })
      writer.note(pending)
      return rows
    })
    expect(await find(writer)).toEqual([retained, pending])
  })

  it('keeps the newest local update when the preceding batch fails', async () => {
    const { writer, reader, driver } = await openPair()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const writes = vi.spyOn(driver, 'batch').mockImplementationOnce(async () => {
      await gate
      throw new Error('sensitive backend detail')
    })
    const first = lineOf(1)
    const last = lineOf(1, 3)
    const messages: [string, unknown][] = []
    const stop = onLog('mirage.execution.buffered', 'debug', (message, error) =>
      messages.push([message, error]),
    )
    try {
      writer.note(first)
      await vi.waitFor(() => {
        expect(writes).toHaveBeenCalledOnce()
      })
      expect(await writer.getLine(first.id)).toEqual(first)
      writer.note(lineOf(1, 2))
      writer.note(last)
      expect(await writer.findLines()).toEqual([last])
    } finally {
      release()
      await writer.close()
      stop()
    }
    expect(writes).toHaveBeenCalledTimes(2)
    expect(await reader.getLine(first.id)).toEqual(last)
    expect(messages).toEqual([['execution records not written', undefined]])
  })

  it('clears its lists, consoles, records and the lease', async () => {
    const store = open()
    await store.casSet('s', { generation: 1 }, 0)
    await store.console('c').append(Channel.STDOUT, enc.encode('x'))
    await store.lease('o')
    await store.publish('o', { 1: {} }, 4)
    store.note(lineOf(1))
    await store.clear()
    const other = open()
    expect(await other.load('s')).toBeNull()
    expect((await other.console('c').readFrom(0))[0]).toEqual([])
    expect(await other.holder()).toBeNull()
    expect(await other.processes()).toEqual({})
    expect(await other.highestPid()).toBe(0)
    expect(await other.findLines()).toEqual([])
  })
})
