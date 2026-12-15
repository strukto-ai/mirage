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

import { rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { resolve } from 'node:path'
import { announceFor, emit } from './announce.ts'
import type { Announce } from './types.ts'
import type { Arm, Sim, Runtime } from './base.ts'
import { bindHost } from './bind.ts'
import { emptyRoot } from './fixture.ts'
import { createHttpServer, makeRuntime } from './http.ts'
import { checkArgv, parseFixture, parseFixtureRoot, parseFlagPort, parsePort } from './port.ts'

export interface StartOptions {
  // The folder the sim reads its fixtures from: <root>/<service>/<name>/.
  // With none the sim starts on an empty world.
  fixtureRoot?: string | undefined
  // 0 picks an ephemeral port.
  port?: number | undefined
  // The fixture the default run is seeded with before the socket opens.
  fixture?: string | undefined
  // The port of each listener the sim serves beside HTTP, by the name its
  // `arms.ports` declares; one not named here takes an ephemeral port.
  arms?: Record<string, number> | undefined
}

export interface Started {
  endpoint: string
  port: number
  server: Server
  runtime: Runtime
  // One line per listener, the HTTP endpoint first: it is the line the runners
  // parse and where /reset lives.
  announces: Announce[]
  close: () => Promise<void>
}

// The flag a command line names an arm's port with.
function armFlag(name: string): string {
  return `--${name}-port`
}

// In-process: a host that already has an event loop starts the sim on an
// ephemeral port and gets a real teardown back. `close` disposes the pool as
// well as the sockets, so a run leaves no SQLite files behind.
export async function start(sim: Sim, opts: StartOptions): Promise<Started> {
  const empty = opts.fixtureRoot === undefined ? emptyRoot(sim.config.service) : undefined
  const dropEmpty = (): void => {
    if (empty !== undefined) rmSync(empty, { recursive: true, force: true })
  }
  const runtime = makeRuntime(sim, empty ?? resolve(opts.fixtureRoot ?? ''), opts.fixture)
  // Seed the default run BEFORE listening. Every sim this engine replaces called
  // seed() inside its own startServer, so it answered the fixture the instant
  // the socket opened; a sim that served nothing until the first /reset
  // would be empty for any caller that does not reset first, which is a
  // behaviour change no test asks for. Seeding before listen also means there
  // is no window where the port is open and the data is not there.
  try {
    await runtime.reset(opts.fixture === undefined ? {} : { fixture: opts.fixture })
  } catch (err) {
    dropEmpty()
    throw err
  }
  const server = createHttpServer(runtime)
  await new Promise<void>((done) => {
    server.listen(opts.port ?? 0, bindHost(), () => {
      done()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error(`${sim.config.service} sim: no port`)
  }
  const closeHttp = async (): Promise<void> => {
    // `server.close()` stops new connections and then WAITS for the open
    // ones, and node's own fetch keeps its sockets alive: any client that
    // made a single request holds the server open forever, so the callback
    // never fires and `close()` never resolves. Nothing noticed while the
    // only caller was a signal handler on a process CI was about to kill
    // anyway; the moment something awaits a teardown it hangs instead.
    // This is http.Server's method, not net.Server's, which is the same
    // distinction the mail sim's two sockets get wrong in the other
    // direction.
    await new Promise<void>((done) => {
      server.close(() => {
        done()
      })
      server.closeAllConnections()
    })
    await runtime.dispose()
    dropEmpty()
  }
  // The HTTP listener is already up by the time the arms are asked for, so
  // arms that refuse their ports have to take the listener down with them.
  // Leaving it up leaks a socket and a SQLite pool nothing holds a handle to.
  let arm: Arm | undefined
  if (sim.arms !== undefined) {
    const ports: Record<string, number> = {}
    for (const name of Object.keys(sim.arms.ports)) ports[name] = opts.arms?.[name] ?? 0
    try {
      arm = await sim.arms.start(runtime, ports)
    } catch (err) {
      await closeHttp()
      throw err
    }
  }
  const http = announceFor(sim.config.service, address.port)
  return {
    endpoint: http.url,
    port: address.port,
    server,
    runtime,
    announces: [http, ...(arm?.announces ?? [])],
    close: async () => {
      await arm?.close()
      await closeHttp()
    },
  }
}

// From a command line: parse the flags, listen, announce on stdout, and tear
// down on the signals a supervisor sends. The announce lines are the only
// thing a runner parses, so they are written after every listener is up and
// never before. An argument outside the engine's flags, the sim's arms' and the
// sim's own is refused before any port is taken, so a bad launch fails
// without ever announcing.
export async function serve(sim: Sim, argv: string[] = process.argv.slice(2)): Promise<Started> {
  const arms = sim.arms?.ports ?? {}
  checkArgv(argv, [...Object.keys(arms).map(armFlag), ...(sim.flags ?? [])])
  const ports: Record<string, number> = {}
  for (const [name, fallback] of Object.entries(arms)) {
    ports[name] = parseFlagPort(armFlag(name), argv, fallback)
  }
  const started = await start(sim, {
    port: parsePort(argv, sim.config.defaultPort),
    fixture: parseFixture(argv),
    fixtureRoot: parseFixtureRoot(argv),
    arms: ports,
  })
  for (const a of started.announces) emit(a)
  let ending = false
  const bye = (): void => {
    if (ending) return
    ending = true
    void started.close().then(() => {
      process.exit(0)
    })
  }
  process.on('SIGINT', bye)
  process.on('SIGTERM', bye)
  stopWithStdin(bye)
  return started
}

/**
 * Call `stop` once this process's standard input closes, when the process that
 * started it set `SIMWORLD_STOP_WITH_STDIN=1` and holds that input open. The
 * system closes it however the holder ends, a signal it does not handle or a
 * SIGKILL included, so a sim never outlives the process that owns it. Opt-in,
 * since a sim started in the background by a shell reads an input that is
 * already closed.
 */
export function stopWithStdin(stop: () => void): void {
  if (process.env.SIMWORLD_STOP_WITH_STDIN !== '1') return
  process.stdin.on('end', stop)
  process.stdin.on('error', stop)
  process.stdin.resume()
}
