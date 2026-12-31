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

import { existsSync, readFileSync } from 'node:fs'
import { pidFilePath } from '@struktoai/mirage-server/paths'
import type { Command } from 'commander'
import { app as registerConfigCommands } from './config.ts'
import { type DaemonClient, makeClient } from './client.ts'
import { emit, fail, formatAge } from './output.ts'
import { isLocalUrl } from './settings.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.cli.daemon')

function formatStatus(d: {
  running: boolean
  pid: number | null
  url: string
  uptime_ms?: number
  workspaces?: number
}): string {
  if (!d.running) return `Daemon not running. URL: ${d.url}`
  const parts: string[] = [`Running. PID ${d.pid !== null ? String(d.pid) : '?'}`]
  if (d.uptime_ms !== undefined) {
    parts.push(`uptime ${formatAge((Date.now() - d.uptime_ms) / 1000)}`)
  }
  if (d.workspaces !== undefined) {
    parts.push(`${String(d.workspaces)} workspace${d.workspaces === 1 ? '' : 's'}`)
  }
  return parts.join(', ') + `. URL: ${d.url}`
}

function formatStop(d: { via?: string; pid?: number }): string {
  const via = d.via ?? '?'
  return `Stopped (via ${via}${d.pid !== undefined ? `, PID ${String(d.pid)}` : ''}).`
}

function formatRestart(d: { spawned_fresh?: boolean }): string {
  if (d.spawned_fresh === true) return 'Restarted (eager spawn).'
  return 'Restarted; next CLI command will auto-spawn.'
}

function formatKill(d: { killed: boolean; pid?: number | null }): string {
  if (d.killed) return `Killed PID ${String(d.pid ?? '?')}.`
  if (d.pid === null || d.pid === undefined) return 'Daemon not running.'
  return `Already gone (PID ${String(d.pid)}).`
}

function readPid(): number | null {
  const p = pidFilePath()
  if (!existsSync(p)) return null
  const text = readFileSync(p, 'utf-8').trim()
  const pid = Number(text)
  return Number.isFinite(pid) && pid > 0 ? pid : null
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    return false
  }
}

async function waitForUnreachable(c: DaemonClient, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await c.isReachable(300))) return true
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

export function app(program: Command): Command {
  const d = program.command('daemon').description('Manage the daemon process lifecycle.')
  registerConfigCommands(d)

  d.command('status')
    .description('Show daemon health, PID, uptime, workspace count.')
    .action(statusCmd)

  d.command('stop')
    .description('Gracefully stop the daemon.')
    .option('--timeout <s>', 'Seconds to wait for graceful exit', '5')
    .action(stopCmd)

  d.command('restart')
    .description('Stop the daemon. Next CLI command auto-spawns a fresh one.')
    .option('--timeout <s>', 'Seconds to wait for graceful exit', '5')
    .option('--eager', 'Spawn a fresh daemon immediately')
    .action(restartCmd)

  d.command('kill')
    .description('SIGKILL the daemon. Last resort -- skips graceful shutdown.')
    .action(killCmd)
  return d
}

async function statusCmd(): Promise<void> {
  const pid = readPid()
  const c = makeClient()
  const url = c.settings.url
  const health = await c
    .request('GET', '/v1/health')
    .then(async (r) =>
      r.status === 200 ? ((await r.json()) as { uptime_ms?: number; workspaces?: number }) : null,
    )
    .catch((err: unknown) => {
      logger.debug?.('the daemon did not answer its health check', err)
      return null
    })
  if (health === null) {
    emit({ running: false, pid, url }, formatStatus)
    process.exit(1)
  }
  emit({ running: true, pid, url, ...health }, formatStatus)
}

async function stopCmd(opts: { timeout: string }): Promise<void> {
  const timeoutMs = Number(opts.timeout) * 1000
  const c = makeClient()
  let r: Response
  try {
    r = await c.request('POST', '/v1/daemon/shutdown')
  } catch (err: unknown) {
    fail(`daemon not reachable: ${String(err)}`)
  }
  if (r.status >= 400) fail(`shutdown failed: ${await r.text()}`, 2)
  if (await waitForUnreachable(c, timeoutMs)) {
    emit({ stopped: true, via: 'graceful' }, formatStop)
    return
  }
  const pid = readPid()
  if (pid !== null && processAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM')
      emit({ stopped: true, via: 'sigterm', pid }, formatStop)
      return
    } catch (err: unknown) {
      logger.debug?.('the daemon exited before the signal', err)
    }
  }
  fail(`daemon did not exit within ${opts.timeout}s and no live PID found`, 2)
}

async function restartCmd(opts: { timeout: string; eager?: boolean }): Promise<void> {
  const c = makeClient()
  if (!isLocalUrl(c.settings.url)) fail('Switch to a local context before restarting the daemon.')
  const timeoutMs = Number(opts.timeout) * 1000
  try {
    await c.request('POST', '/v1/daemon/shutdown')
  } catch (err: unknown) {
    logger.debug?.('the daemon did not answer the shutdown', err)
  }
  if (!(await waitForUnreachable(c, timeoutMs))) {
    const pid = readPid()
    if (pid !== null && processAlive(pid)) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch (err: unknown) {
        logger.debug?.('the daemon exited before the signal', err)
      }
    }
  }
  if (opts.eager === true) {
    await c.ensureRunning({ allowSpawn: true })
    emit({ restarted: true, spawned_fresh: true }, formatRestart)
    return
  }
  emit(
    {
      restarted: true,
      spawned_fresh: false,
      note: 'next workspace create will auto-spawn',
    },
    formatRestart,
  )
}

function killCmd(): void {
  const pid = readPid()
  if (pid === null) {
    emit({ killed: false, reason: 'no daemon running', pid: null }, formatKill)
    return
  }
  if (!processAlive(pid)) {
    emit({ killed: false, reason: 'process already gone', pid }, formatKill)
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    emit({ killed: false, reason: 'process gone', pid }, formatKill)
    return
  }
  emit({ killed: true, pid }, formatKill)
}
