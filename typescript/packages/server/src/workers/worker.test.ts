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

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureLogs } from '@struktoai/mirage-core/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProcessWorker, Worker } from './worker.ts'

const seconds = vi.hoisted(() => ({ ready: 60, exit: 10 }))

vi.mock('./constants.ts', () => ({
  get READY_SECONDS() {
    return seconds.ready
  },
  get EXIT_SECONDS() {
    return seconds.exit
  },
}))

/**
 * A worker this process serves: its health checks get `statuses`, in
 * order; with none, nothing serves its socket.
 */
class Served extends Worker {
  readonly stops: number[] = []
  private server: Server | null = null

  constructor(
    socket: string,
    readonly statuses: number[] = [],
  ) {
    super({ index: 3, socket, entry: '', env: {}, host: 'localhost' })
  }

  exits(code: number | null): void {
    this.exited(code)
  }

  close(): void {
    this.server?.close()
  }

  stop(gracefulTimeout: number): Promise<void> {
    this.stops.push(gracefulTimeout)
    return Promise.resolve()
  }

  protected launch(): void {
    if (this.statuses.length === 0) return
    this.server = createServer((_request, response) => {
      response.writeHead(this.statuses.shift() ?? 500).end()
    }).listen(this.socket)
  }
}

/** A worker that exits with status 7 as it starts. */
class Exits extends Served {
  protected override launch(): void {
    this.exits(7)
  }
}

describe('Worker', () => {
  let folder: string
  let socket: string
  let logs: ReturnType<typeof captureLogs>

  const logged = (): [string, string][] =>
    logs.records
      .filter((record) => record.name === 'mirage.server.workers.worker')
      .map((record) => [record.level, record.message])

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'mir-worker-'))
    socket = join(folder, 'w.sock')
    logs = captureLogs()
  })

  afterEach(async () => {
    logs.restore()
    Object.assign(seconds, { ready: 60, exit: 10 })
    await rm(folder, { recursive: true, force: true })
  })

  it('waits for a healthy answer as it starts', async () => {
    const worker = new Served(socket, [503, 200])
    await worker.start()
    worker.close()
    expect(worker.statuses).toEqual([])
    expect(worker.stops).toEqual([])
  })

  it('fails its start when it exits as it starts', async () => {
    await expect(new Exits(socket).start()).rejects.toThrow('mirage: worker 3 exited as it started')
    expect(logged()).toEqual([['error', 'mirage: worker 3 exited (7)']])
  })

  it('is stopped when it never answers', async () => {
    seconds.ready = 0
    const worker = new Served(socket)
    await expect(worker.start()).rejects.toThrow('mirage: worker 3 did not answer')
    expect(worker.stops).toEqual([0])
    expect(new Set(logged().map(([level]) => level))).toEqual(new Set(['debug']))
  })

  it('counts an exit once, and a clean one as no error', () => {
    const worker = new Served(socket)
    const exits: boolean[] = []
    worker.onExit = () => exits.push(worker.dead)
    worker.exits(0)
    worker.exits(1)
    expect(exits).toEqual([true])
    expect(logged()).toEqual([])
  })

  it('kills a process that ignores its stop', async () => {
    const entry = join(folder, 'entry.cjs')
    await writeFile(
      entry,
      `process.on('SIGTERM', () => {})
      require('node:http')
        .createServer((_request, response) => response.end())
        .listen(process.env.MIRAGE_WORKER_SOCKET)`,
    )
    seconds.exit = 0
    const worker = new ProcessWorker({
      index: 3,
      socket,
      entry,
      execArgv: [],
      env: process.env,
      host: 'localhost',
    })
    await worker.stop(0)
    expect(worker.dead).toBe(false)
    await worker.start()
    await worker.stop(0)
    expect(worker.dead).toBe(true)
    expect(logged().at(-1)).toEqual(['error', 'mirage: worker 3 exited (null)'])
  })
})
