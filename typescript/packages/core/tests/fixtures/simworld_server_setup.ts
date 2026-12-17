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

import { fork, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { PACKAGE, RUN_TOKENS, RUN_TOKEN_ENV } from '@struktoai/simworld/client'
import type { TestProject } from 'vitest/node'

const FIXTURES = fileURLToPath(new URL('../../../../../integ/fixtures', import.meta.url))
const BROKER = '--simworld-broker'
const START_MS = 60_000
const STOP_MS = 5_000
const SERVICES = [
  'airtable',
  'box',
  'databricks',
  'dify',
  'discord',
  'dropbox',
  'github',
  'gws',
  'hf',
  'hf-hub',
  'hubspot',
  'linear',
  'notion',
  'onedrive',
  'onenote',
  'outlook',
  'slack',
  'trello',
]

/** The root owns one broker for all projects, including those inheriting this setup. */
export default async function setup(
  project: TestProject,
): Promise<(() => Promise<void>) | undefined> {
  if (!project.isRootProject()) return

  // Vitest can exit on SIGINT or SIGTERM without running global teardown.
  // The broker outlives that exit and reaps Simworld when the IPC pipe closes.
  const child = fork(fileURLToPath(import.meta.url), [BROKER], {
    detached: true,
    cwd: PACKAGE,
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      resolve()
    })
    child.once('error', () => {
      if (child.pid === undefined) resolve()
    })
  })
  let stopping = false
  const stop = async (): Promise<void> => {
    stopping = true
    if (child.connected) child.disconnect()
    await exited
  }
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let listening = false
      const failed = (error: Error): void => {
        if (!listening) reject(error)
        else if (!stopping) project.vitest.state.catchError(error, 'Unit test fakes')
      }
      child.on('message', (message: unknown) => {
        if (typeof message === 'number') {
          listening = true
          resolve(message)
        }
        if (typeof message === 'string') failed(new Error(message))
      })
      child.on('error', failed)
      child.once('exit', (code, signal) => {
        failed(new Error(`Unit test fake broker exited with ${signal ?? String(code)}`))
      })
    })
    project.provide('simworldBroker', `http://127.0.0.1:${String(port)}`)
    return stop
  } catch (error) {
    await stop()
    throw error
  }
}

function writeLaunchConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), 'simworld-server-'))
  try {
    const services = Object.fromEntries(SERVICES.map((name) => [name, {}]))
    writeFileSync(join(dir, 'launch.json'), JSON.stringify(services))
    return dir
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

function startBroker(): void {
  let origins: Promise<Map<string, string>> | undefined
  const server = createServer((request, response) => {
    const service = request.url?.slice(1) ?? ''
    if (request.method !== 'GET' || !SERVICES.includes(service)) {
      response
        .writeHead(404)
        .end(`No unit test fake for ${service}. Add it to simworld_server_setup.ts.`)
      return
    }
    origins ??= launch(report)
    void origins.then(
      (ready) => response.end(ready.get(service)),
      (error: unknown) => response.writeHead(500).end(String(error)),
    )
  })
  const stop = (): void => {
    server.close()
    server.closeAllConnections()
    if (process.connected) process.disconnect()
  }
  const report = (message: string | number): void => {
    if (!process.connected) return
    process.send?.(message, (error) => {
      if (error) stop()
    })
  }
  if (!process.connected) return
  process.once('disconnect', stop)
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    if (address && typeof address !== 'string') report(address.port)
  })
}

async function launch(report: (message: string) => void): Promise<Map<string, string>> {
  const dir = writeLaunchConfig()
  const config = join(dir, 'launch.json')
  const removeDir = (): void => {
    rmSync(dir, { recursive: true, force: true })
  }
  process.once('exit', removeDir)
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/cli.ts', 'launch', '--config', config, '--fixture-root', FIXTURES],
    {
      cwd: PACKAGE,
      env: { ...process.env, TMPDIR: dir, [RUN_TOKEN_ENV]: RUN_TOKENS },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )

  // The child keeps this broker alive until it exits, even after Vitest disconnects.
  const stop = (): void => {
    if (child.killed || child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    setTimeout(() => child.kill('SIGKILL'), STOP_MS).unref()
  }
  process.once('disconnect', stop)
  child.once('close', () => {
    process.off('disconnect', stop)
    process.off('exit', removeDir)
    removeDir()
  })

  const origins = new Map<string, string>()
  const pending = new Map(
    SERVICES.map((name) => [name.toUpperCase().replaceAll('-', '_') + '_URL', name]),
  )
  const lines = createInterface({ input: child.stdout })
  let limit: NodeJS.Timeout | undefined
  try {
    await new Promise<void>((ready, reject) => {
      child.once('error', reject)
      child.once('exit', (code, exitSignal) => {
        const status = code === null ? `signal ${String(exitSignal)}` : `status ${String(code)}`
        const error = new Error(`Unit test fakes exited with ${status}`)
        if (pending.size) reject(error)
        else if (!child.killed) report(error.message)
      })
      limit = setTimeout(() => {
        reject(new Error(`Unit test fakes did not announce: ${[...pending.values()].join(', ')}`))
      }, START_MS)
      lines.on('line', (line) => {
        const separator = line.indexOf('=')
        const token = line.slice(0, separator)
        const service = pending.get(token)
        if (service === undefined || separator === -1) return
        const origin = line.slice(separator + 1).replace(/\/+$/, '')
        if (!origin) return
        origins.set(service, origin)
        pending.delete(token)
        if (!pending.size) ready()
      })
    })
    return origins
  } catch (error) {
    stop()
    throw error
  } finally {
    clearTimeout(limit)
    lines.close()
    child.stdout.resume()
  }
}

if (process.argv[2] === BROKER && process.send) startBroker()
