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

import { fork } from 'node:child_process'
import { mkdtempSync, rmSync, writeSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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
    env: { ...process.env, [RUN_TOKEN_ENV]: RUN_TOKENS },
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
      let reported = false
      const failed = (error: Error): void => {
        if (reported) return
        reported = true
        if (!listening) reject(error)
        else project.vitest.state.catchError(error, 'Unit test fakes')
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
        if (!stopping || code !== 0) {
          failed(new Error(`Unit test fake broker exited with ${signal ?? String(code)}`))
        }
      })
    })
    project.provide('simworldBroker', `http://127.0.0.1:${String(port)}`)
    return stop
  } catch (error) {
    await stop()
    throw error
  }
}

interface LaunchedInstance {
  announces: readonly { url: string }[]
  close: () => Promise<void>
}

interface FakeRegistry {
  loadService: (name: string) => Promise<{
    launch: (options: {
      port: number
      fixture: undefined
      fixtureRoot: string
      token: undefined
      extras: Record<string, never>
    }) => Promise<LaunchedInstance>
  }>
}

function serviceFromPath(path: string): string | undefined {
  try {
    return decodeURIComponent(path.slice(1))
  } catch (error) {
    if (!(error instanceof URIError)) throw error
    return undefined
  }
}

function startBroker(): void {
  if (!process.connected) return

  const origins = new Map<string, Promise<string>>()
  const pending = new Set<Promise<string>>()
  const instances: LaunchedInstance[] = []
  let registry: Promise<FakeRegistry> | undefined
  let dir: string | undefined
  let stopping = false
  const unavailable = 'Unit test fake broker is stopping'

  const loadRegistry = (): Promise<FakeRegistry> => {
    if (registry !== undefined) return registry
    dir = mkdtempSync(join(tmpdir(), 'simworld-server-'))
    process.env.TMPDIR = dir
    process.env[RUN_TOKEN_ENV] = RUN_TOKENS
    const url = pathToFileURL(join(PACKAGE, 'src/launcher/registry.ts')).href
    registry = import(url) as Promise<FakeRegistry>
    return registry
  }

  const launch = async (name: string, interrupted: () => boolean): Promise<string> => {
    const { loadService } = await loadRegistry()
    if (interrupted()) throw new Error(`Unit test fake ${name} startup interrupted`)
    const service = await loadService(name)
    if (interrupted()) throw new Error(`Unit test fake ${name} startup interrupted`)
    const instance = await service.launch({
      port: 0,
      fixture: undefined,
      fixtureRoot: FIXTURES,
      token: undefined,
      extras: {},
    })
    const origin = instance.announces[0]?.url.replace(/\/+$/, '')
    if (interrupted() || !origin) {
      try {
        await instance.close()
      } catch (error) {
        fatal(error)
      }
      throw new Error(`Unit test fake ${name} did not announce`)
    }
    instances.push(instance)
    return origin
  }

  const start = (name: string): Promise<string> => {
    let expired = false
    let limit: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      limit = setTimeout(() => {
        expired = true
        reject(new Error(`Unit test fake ${name} did not announce`))
      }, START_MS)
    })
    const launched = launch(name, () => stopping || expired).finally(() => {
      pending.delete(launched)
    })
    pending.add(launched)
    return Promise.race([launched, deadline])
      .catch((error: unknown) => {
        origins.delete(name)
        throw error
      })
      .finally(() => {
        clearTimeout(limit)
      })
  }

  const server = createServer((request, response) => {
    const service = serviceFromPath(request.url ?? '')
    if (request.method !== 'GET' || service === undefined || !SERVICES.includes(service)) {
      response
        .writeHead(404)
        .end(
          `No unit test fake for ${service ?? request.url?.slice(1) ?? ''}. Add it to simworld_server_setup.ts.`,
        )
      return
    }
    if (stopping) {
      response.writeHead(503).end(unavailable)
      return
    }
    let origin = origins.get(service)
    if (origin === undefined) {
      origin = start(service)
      origins.set(service, origin)
    }
    void origin.then(
      (url) => response.end(url),
      (error: unknown) => response.writeHead(stopping ? 503 : 500).end(String(error)),
    )
  })

  const report = (message: string | number): void => {
    if (stopping || !process.connected) {
      // Shutdown can force an exit before an asynchronous write completes.
      if (typeof message === 'string') writeSync(process.stderr.fd, `${message}\n`)
      return
    }
    process.send?.(message, (error) => {
      if (error) {
        if (typeof message === 'string') writeSync(process.stderr.fd, `${message}\n`)
        shutdown()
      }
    })
  }
  function fatal(error: unknown): void {
    process.exitCode = 1
    report(String(error))
    shutdown()
  }
  const removeDir = (): void => {
    if (dir === undefined) return
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      process.exitCode = 1
      report(`Unit test fake broker could not remove its temp directory: ${String(error)}`)
    }
    dir = undefined
  }
  function shutdown(): void {
    if (stopping) return
    stopping = true
    server.close()
    server.closeAllConnections()
    const finish = (): void => {
      clearTimeout(limit)
      removeDir()
      if (process.connected) process.disconnect()
      process.exit()
    }
    const limit = setTimeout(() => {
      fatal(new Error('Unit test fake broker cleanup timed out'))
      finish()
    }, STOP_MS).unref()
    void Promise.all([
      Promise.allSettled(pending),
      Promise.allSettled(instances.map(async (instance) => instance.close())),
    ]).then(([, closed]) => {
      for (const result of closed) {
        if (result.status === 'rejected') fatal(result.reason)
      }
      finish()
    })
  }

  process.once('exit', removeDir)
  process.once('disconnect', shutdown)
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  process.once('uncaughtException', fatal)
  process.once('unhandledRejection', fatal)
  server.on('error', fatal)
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    if (address && typeof address !== 'string') report(address.port)
  })
}

if (process.argv[2] === BROKER && process.send) startBroker()
