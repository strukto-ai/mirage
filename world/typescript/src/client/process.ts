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

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { join, resolve } from 'node:path'
import { ANNOUNCE_RE } from '../engine/announce.ts'
import { rstripSlash } from '../engine/slash.ts'
import type { Socket } from 'node:net'
import { BUILT, CLI, PACKAGE, SRC, TSX } from '../paths.ts'
import { Run } from './run.ts'

/** The environment variable a sim reads a bearer-token pattern from. */
export const RUN_TOKEN_ENV = 'SIMWORLD_RUN_TOKEN_PATTERN'
/** A bearer token that names its run and tenant (`runToken`). */
export const RUN_TOKENS = '^run:(?<run>[^:]+):(?<tenant>[^:]+)$'
// What tells a sim to stop once its standard input closes (`stopWithStdin`).
const STOP_WITH_STDIN_ENV = 'SIMWORLD_STOP_WITH_STDIN'
// The seconds a sim has to announce its origin, and to end once it is asked.
const START_SECONDS = 20
const STOP_SECONDS = 5
// The sims this process runs, by service, in the order they started: the
// first of a service still running is the one a world runs on (`simFor`).
const RUNNING = new Map<string, Sim[]>()
// A start a world waits on, by service, so worlds that need a service at once
// start one sim between them.
const STARTING = new Map<string, Promise<Sim>>()
// Every sim's process still running, each ended when this process exits.
const CHILDREN = new Set<ChildProcess>()
let endsWithProcess = false

/** What `command` takes beyond the service and its fixture root. */
export interface CommandOptions {
  /** The port the sim listens on; 0, the default, picks a free one. */
  port?: number
  /** The fixture it starts with; `v1` when left out. */
  fixture?: string
  /** The service's own flags and their values, such as `['--mcp-port', '0']`. */
  flags?: string[]
}

/**
 * The command line that serves one sim: the program, then its arguments.
 * The first line it prints is `<SERVICE>_URL=<origin>`. An installed package
 * runs its built command on this process's Node; a checkout runs its source,
 * from `PACKAGE`.
 *
 * @param service the service, as `simworld list` names it.
 * @param fixtureRoot the folder the sim reads its fixtures from,
 *   `<root>/<service>/<name>/`; with none it starts on an empty world. A
 *   relative one is the caller's, so it is resolved before `PACKAGE` becomes
 *   the working directory.
 */
export function command(
  service: string,
  fixtureRoot?: string,
  options: CommandOptions = {},
): [string, string[]] {
  return [
    BUILT ? process.execPath : TSX,
    [
      BUILT ? join(SRC, 'cli.mjs') : CLI,
      'serve',
      service,
      '--port',
      String(options.port ?? 0),
      ...(fixtureRoot === undefined ? [] : ['--fixture-root', resolve(fixtureRoot)]),
      ...(options.fixture === undefined ? [] : ['--fixture', options.fixture]),
      ...(options.flags ?? []),
    ],
  ]
}

/** What `start` takes beyond the service. */
export interface StartOptions {
  /** The port the sim listens on; 0, the default, picks a free one. */
  port?: number
  /** The service's own flags and their values, such as `['--mcp-port', '0']`. */
  flags?: string[]
  /** Variables added to this process's own for the sim. */
  env?: Record<string, string>
}

// The origin an announce line names, null for any other line.
function originOf(line: string): string | null {
  const said = line.trim()
  return ANNOUNCE_RE.test(said) ? rstripSlash(said.replace(ANNOUNCE_RE, '')) : null
}

// End a sim's process: ask it, and kill one still running `STOP_SECONDS`
// later. One that never ran has nothing to wait for.
async function end(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const gone = new Promise<void>((done) => {
    child.once('exit', () => {
      done()
    })
  })
  child.kill()
  const limit = setTimeout(() => child.kill('SIGKILL'), STOP_SECONDS * 1000)
  await gone
  clearTimeout(limit)
}

/**
 * A sim this process started. It is one server: it serves its service's runs,
 * and knows nothing of worlds.
 */
export class Sim {
  /**
   * @param service the service it stands in for, as `simworld list` names it.
   * @param url the sim's origin, as it announced it.
   * @param child the running sim.
   */
  constructor(
    readonly service: string,
    readonly url: string,
    private readonly child: ChildProcess,
  ) {}

  /** Whether the sim's process still runs. */
  get running(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null
  }

  /**
   * A run of this sim: a world of its own.
   *
   * @param headers what selects the tenant, as the client under test sends it.
   * @param name the run's name, for a token that must carry it (`runToken`);
   *   a fresh one when left out.
   */
  run(headers: Record<string, string>, name?: string): Run {
    return new Run(this.url, headers, name)
  }

  /** End the sim; one still running 5 s after it is asked is killed. */
  stop(): Promise<void> {
    forget(this)
    return end(this.child)
  }
}

// Take `sim` out of the sims this process runs.
function forget(sim: Sim): void {
  const sims = RUNNING.get(sim.service) ?? []
  if (sims.includes(sim)) sims.splice(sims.indexOf(sim), 1)
}

// Make `sim` one this process runs, until it stops or exits, and end its
// process when this one exits.
function keep(sim: Sim, child: ChildProcess): void {
  RUNNING.set(sim.service, [...(RUNNING.get(sim.service) ?? []), sim])
  if (!endsWithProcess) process.once('exit', endAll)
  endsWithProcess = true
  CHILDREN.add(child)
  child.once('exit', () => {
    forget(sim)
    CHILDREN.delete(child)
  })
}

// Ask every sim still running to end, as this process exits. A listener on
// `exit` runs no further turn of the loop, so it signals and goes.
function endAll(): void {
  for (const child of CHILDREN) child.kill()
}

/**
 * The sim a world runs on for `service`: the one this process runs, the first
 * started of those still running, else one started now. One started here does
 * not keep this process open, and ends when it exits. Worlds that need a
 * service at once start one sim between them.
 *
 * @param service the service, as `simworld list` names it.
 */
export function simFor(service: string): Promise<Sim> {
  const live = RUNNING.get(service)?.find((sim) => sim.running)
  if (live !== undefined) return Promise.resolve(live)
  const starting =
    STARTING.get(service) ??
    begin(service, command(service), {}, START_SECONDS, false).finally(() => {
      STARTING.delete(service)
    })
  STARTING.set(service, starting)
  return starting
}

/**
 * The sim a command line serves, once it has announced its origin. From then
 * on it is one of the sims this process runs (`simFor`) until it stops.
 *
 * @param service the service, for what a failure says.
 * @param line the program and its arguments, as `command` answers them.
 * @param env variables added to this process's own for the sim.
 * @param seconds how long it has to announce.
 * @param holds whether the sim keeps this process open until it stops; one
 *   that does not still ends when this process exits.
 */
export async function begin(
  service: string,
  [program, args]: [string, string[]],
  env: Record<string, string> = {},
  seconds = START_SECONDS,
  holds = true,
): Promise<Sim> {
  // This process holds the sim's standard input, and the sim stops when it
  // closes, which the system does however this process ends.
  const child = spawn(program, args, {
    cwd: BUILT ? undefined : PACKAGE,
    env: { ...process.env, ...env, [STOP_WITH_STDIN_ENV]: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  let limit: NodeJS.Timeout | undefined
  try {
    const line = await new Promise<string>((ok, bad) => {
      let said = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        said += chunk
        if (said.includes('\n')) ok(said.slice(0, said.indexOf('\n')))
      })
      child.once('error', bad)
      child.once('exit', (code, signal) => {
        const how = code === null ? `signal ${String(signal)}` : `status ${String(code)}`
        bad(
          new Error(
            `${service} sim exited (${how}) before it announced its origin; ` +
              `it was started as ${[program, ...args.slice(0, 1)].join(' ')}`,
          ),
        )
      })
      limit = setTimeout(() => {
        bad(new Error(`${service} sim did not announce its origin within ${String(seconds)} s`))
      }, seconds * 1000)
    })
    const origin = originOf(line)
    if (origin === null) {
      throw new Error(`${service} sim said ${JSON.stringify(line.trim())} before its origin`)
    }
    child.stdout.removeAllListeners('data')
    child.stdout.resume()
    if (!holds) {
      child.unref()
      ;(child.stdin as Socket).unref()
      ;(child.stdout as Socket).unref()
    }
    const sim = new Sim(service, origin, child)
    keep(sim, child)
    return sim
  } catch (err) {
    await end(child)
    throw err
  } finally {
    clearTimeout(limit)
  }
}

/**
 * Start one sim, empty, and answer it once it has announced its origin; its
 * `stop` ends it. A world reaches it with a run's reset, or a world's
 * (`World.start`), which runs on this sim while it runs. A world starts the sims
 * it needs on its own, so a caller starts one here to choose its port or flags.
 *
 * A sim that exits before it announces fails at once, with its status; one
 * still starting after 20 s fails as slow, not as missing.
 *
 * @param service the service, as `simworld list` names it.
 */
export function start(service: string, options: StartOptions = {}): Promise<Sim> {
  const { env, ...line } = options
  return begin(service, command(service, undefined, line), env)
}
