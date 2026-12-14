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
import { BUILT, CLI, PACKAGE, SRC, TSX } from '../paths.ts'
import { Run } from './run.ts'
import type { Task } from './task.ts'

/** The environment variable a sim reads a bearer-token pattern from. */
export const RUN_TOKEN_ENV = 'SIMWORLD_RUN_TOKEN_PATTERN'
/** A bearer token that names its run and tenant (`runToken`). */
export const RUN_TOKENS = '^run:(?<run>[^:]+):(?<tenant>[^:]+)$'
// The seconds a sim has to announce its origin, and to end once it is asked.
const START_SECONDS = 20
const STOP_SECONDS = 5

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

/** A sim this process started. */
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

  /**
   * Give `task` a run of this sim, named after the task, loaded with the
   * task's world for this sim's service; a service the task names no world
   * for gets one reset with none, an empty world.
   *
   * @param task the task.
   * @param headers what selects the tenant, as the client under test sends it.
   */
  async attach(task: Task, headers: Record<string, string> = {}): Promise<Run> {
    const run = new Run(this.url, headers, task.name)
    await run.reset(task.worlds[this.service] ?? {})
    return run
  }

  /** End the sim; one still running 5 s after it is asked is killed. */
  stop(): Promise<void> {
    return end(this.child)
  }
}

/**
 * The sim a command line serves, once it has announced its origin.
 *
 * @param service the service, for what a failure says.
 * @param line the program and its arguments, as `command` answers them.
 * @param env variables added to this process's own for the sim.
 * @param seconds how long it has to announce.
 */
export async function begin(
  service: string,
  [program, args]: [string, string[]],
  env: Record<string, string> = {},
  seconds = START_SECONDS,
): Promise<Sim> {
  const child = spawn(program, args, {
    cwd: BUILT ? undefined : PACKAGE,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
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
    return new Sim(service, origin, child)
  } catch (err) {
    await end(child)
    throw err
  } finally {
    clearTimeout(limit)
  }
}

/**
 * Start one sim, empty, and answer it once it has announced its origin; its
 * `stop` ends it. A world reaches it with a task (`Sim.attach`) or a run's
 * reset.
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
