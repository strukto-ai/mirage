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

import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type CliRun, runCli } from '../tests/fixtures/run_cli.ts'

let home = ''
const servers: Server[] = []
const children: ChildProcess[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mirage-daemon-'))
})

afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL')
  await Promise.all(servers.splice(0).map((s) => stop(s)))
  rmSync(home, { recursive: true, force: true })
})

function stop(server: Server): Promise<void> {
  server.closeAllConnections()
  return new Promise((resolve) =>
    server.close(() => {
      resolve()
    }),
  )
}

interface Daemon {
  url: string
  calls: string[]
}

/**
 * The daemon the commands reach: health answers `health`, a shutdown
 * answers `shutdown` and, unless the daemon `staysUp`, it then stops
 * listening.
 */
async function daemon(
  opts: { shutdown?: number; staysUp?: boolean; health?: Record<string, unknown> } = {},
): Promise<Daemon> {
  const calls: string[] = []
  const server = createServer((req, res) => {
    const call = `${req.method ?? ''} ${req.url ?? ''}`
    if (req.url !== '/v1/health' || req.method !== 'GET') calls.push(call)
    if (req.url === '/v1/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(opts.health ?? {}))
      return
    }
    const status = opts.shutdown ?? 200
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(status >= 400 ? '{"error":"busy"}' : '{}', () => {
      if (status < 400 && opts.staysUp !== true) void stop(server)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(port)}`, calls }
}

/**
 * A URL no daemon answers: its port stays held for the test, each
 * connection dropped unanswered, since a released port can go to the next
 * server another test file starts, which would then answer in its place.
 */
async function nobody(): Promise<string> {
  const server = createServer()
  server.on('connection', (socket) => {
    socket.destroy()
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${String(port)}`
}

/** A live process named in the pid file, for the signals to reach. */
function standIn(): ChildProcess & { exited: Promise<NodeJS.Signals | null> } {
  const child = spawn('sleep', ['30'])
  children.push(child)
  writeFileSync(join(home, 'daemon.pid'), `${String(child.pid)}\n`)
  const exited = new Promise<NodeJS.Signals | null>((resolve) =>
    child.on('exit', (_code, signal) => {
      resolve(signal)
    }),
  )
  return Object.assign(child, { exited })
}

function mirage(url: string, args: string[], tty = false): Promise<CliRun> {
  return runCli(
    ['daemon', ...args],
    { MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url, MIRAGE_CONTEXT: '', MIRAGE_TOKEN: 'tk' },
    { tty },
  )
}

describe('mirage daemon status', () => {
  it('reports the health answer and the pid', async () => {
    writeFileSync(join(home, 'daemon.pid'), '4242\n')
    const d = await daemon({ health: { workspaces: 3 } })
    const r = await mirage(d.url, ['status'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ running: true, pid: 4242, url: d.url, workspaces: 3 })
  })

  it('exits 1 for an unreachable daemon', async () => {
    writeFileSync(join(home, 'daemon.pid'), 'not a pid\n')
    const url = await nobody()
    const r = await mirage(url, ['status'])
    expect(r.code).toBe(1)
    expect(JSON.parse(r.stdout)).toEqual({ running: false, pid: null, url })
  })
})

describe('mirage daemon stop', () => {
  it('asks the daemon to shut down and waits it out', async () => {
    const d = await daemon()
    const r = await mirage(d.url, ['stop', '--timeout', '1'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ stopped: true, via: 'graceful' })
    expect(d.calls).toEqual(['POST /v1/daemon/shutdown'])
  })

  it('refuses an unreachable or refusing daemon', async () => {
    const gone = await mirage(await nobody(), ['stop'])
    expect(gone.code).toBe(1)
    expect(gone.stderr).toContain('daemon not reachable')
    const busy = await daemon({ shutdown: 500 })
    const refused = await mirage(busy.url, ['stop'])
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain('shutdown failed')
  })

  it('sends SIGTERM to a daemon that outlasts the wait', async () => {
    const child = standIn()
    const d = await daemon({ staysUp: true })
    const r = await mirage(d.url, ['stop', '--timeout', '0.3'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ stopped: true, via: 'sigterm', pid: child.pid })
    expect(await child.exited).toBe('SIGTERM')
  })

  it('fails when the daemon stays and no pid is alive', async () => {
    const d = await daemon({ staysUp: true })
    const r = await mirage(d.url, ['stop', '--timeout', '0.3'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('no live PID found')
  })
})

describe('mirage daemon restart', () => {
  it.each([false, true])('refuses a remote context (eager: %s)', async (eager) => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }))
    try {
      const result = await mirage(
        'https://mirage.invalid',
        eager ? ['restart', '--eager'] : ['restart'],
      )
      expect(result.code).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe('Switch to a local context before restarting the daemon.\n')
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      fetch.mockRestore()
    }
  })

  it('leaves the spawn to the next command', async () => {
    const d = await daemon()
    const r = await mirage(d.url, ['restart', '--timeout', '1'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toMatchObject({ restarted: true, spawned_fresh: false })
    expect(d.calls).toEqual(['POST /v1/daemon/shutdown'])
  })

  it('with --eager, signals a daemon that stays and makes sure one runs', async () => {
    const child = standIn()
    const d = await daemon({ staysUp: true })
    const r = await mirage(d.url, ['restart', '--timeout', '0.3', '--eager'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ restarted: true, spawned_fresh: true })
    expect(await child.exited).toBe('SIGTERM')
  })
})

describe('mirage daemon kill', () => {
  it('reports no daemon and a gone one', async () => {
    const url = await nobody()
    expect(JSON.parse((await mirage(url, ['kill'])).stdout)).toMatchObject({
      reason: 'no daemon running',
    })
    const gone = spawnSync('true')
    writeFileSync(join(home, 'daemon.pid'), `${String(gone.pid)}\n`)
    expect(JSON.parse((await mirage(url, ['kill'])).stdout)).toEqual({
      killed: false,
      reason: 'process already gone',
      pid: gone.pid,
    })
  })

  it('sends SIGKILL', async () => {
    const child = standIn()
    const r = await mirage(await nobody(), ['kill'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ killed: true, pid: child.pid })
    expect(await child.exited).toBe('SIGKILL')
  })
})

describe('a daemon that exits between the check and the signal', () => {
  // A pid nothing runs as: the signals sent to it are answered here, as a
  // process that is still there for the check and gone for the signal.
  const PID = 999_999

  function racing(check: 'alive' | 'EPERM' = 'alive'): void {
    writeFileSync(join(home, 'daemon.pid'), `${String(PID)}\n`)
    const real = process.kill.bind(process)
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid !== PID) return real(pid, signal)
      if (signal === 0 && check === 'alive') return true
      if (signal === 0) throw Object.assign(new Error('not permitted'), { code: 'EPERM' })
      if (check === 'EPERM') return true
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
    })
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('stop fails, restart goes on and kill says it is gone', async () => {
    racing()
    const d = await daemon({ staysUp: true })
    const stopped = await mirage(d.url, ['stop', '--timeout', '0.3'])
    expect(stopped.code).toBe(2)
    expect(stopped.stderr).toContain('no live PID found')
    const restarted = await mirage(d.url, ['restart', '--timeout', '0.3'])
    expect(JSON.parse(restarted.stdout)).toMatchObject({ restarted: true, spawned_fresh: false })
    expect(JSON.parse((await mirage(d.url, ['kill'])).stdout)).toEqual({
      killed: false,
      reason: 'process gone',
      pid: PID,
    })
  })

  it('counts a process it may not signal as alive', async () => {
    racing('EPERM')
    expect(JSON.parse((await mirage(await nobody(), ['kill'])).stdout)).toEqual({
      killed: true,
      pid: PID,
    })
  })

  it('reads a pid file that names no pid as no daemon', async () => {
    writeFileSync(join(home, 'daemon.pid'), 'not a pid\n')
    expect(JSON.parse((await mirage(await nobody(), ['kill'])).stdout)).toMatchObject({
      reason: 'no daemon running',
    })
  })
})

describe('the daemon commands on a terminal', () => {
  it('print a line naming what happened', async () => {
    const d = await daemon({ health: { workspaces: 2 } })
    expect((await mirage(d.url, ['status'], true)).stdout).toBe(
      `Running. PID ?, 2 workspaces. URL: ${d.url}\n`,
    )
    const url = await nobody()
    expect((await mirage(url, ['status'], true)).stdout).toBe(`Daemon not running. URL: ${url}\n`)
    expect((await mirage(url, ['kill'], true)).stdout).toBe('Daemon not running.\n')
    const child = standIn()
    expect((await mirage(url, ['kill'], true)).stdout).toBe(`Killed PID ${String(child.pid)}.\n`)
    const leaving = await daemon()
    expect((await mirage(leaving.url, ['stop', '--timeout', '1'], true)).stdout).toBe(
      'Stopped (via graceful).\n',
    )
    const again = await daemon()
    expect((await mirage(again.url, ['restart', '--timeout', '1'], true)).stdout).toBe(
      'Restarted; next CLI command will auto-spawn.\n',
    )
    rmSync(join(home, 'daemon.pid'))
    const up = await daemon({ health: { uptime_ms: 125_000, workspaces: 1 } })
    expect((await mirage(up.url, ['status'], true)).stdout).toBe(
      `Running. PID ?, uptime 2m, 1 workspace. URL: ${up.url}\n`,
    )
    const gone = spawnSync('true')
    writeFileSync(join(home, 'daemon.pid'), `${String(gone.pid)}\n`)
    expect((await mirage(url, ['kill'], true)).stdout).toBe(
      `Already gone (PID ${String(gone.pid)}).\n`,
    )
  })

  it('say an eager restart spawned the daemon', async () => {
    const d = await daemon({ staysUp: true })
    expect((await mirage(d.url, ['restart', '--timeout', '0.3', '--eager'], true)).stdout).toBe(
      'Restarted (eager spawn).\n',
    )
  })
})

describe('mirage daemon status of a daemon that answers its health check with an error', () => {
  it.each([
    ['503', 503, ''],
    ['garbled body', 200, '{not json'],
  ])('reports not running and exits 1 (%s)', async (_name, status, body) => {
    const server = createServer((_req, res) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(body),
    )
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    const r = await mirage(url, ['status'])
    expect(r.code).toBe(1)
    expect(JSON.parse(r.stdout)).toEqual({ running: false, pid: null, url })
  })
})
