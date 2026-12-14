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

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { JsonValue, RunSnapshot } from '../engine/types.ts'
import { simFor } from './process.ts'
import { Run } from './run.ts'
import type { ResetOptions } from './run.ts'

const TASK_KEYS = ['name', 'worlds', 'epoch', 'tenants', 'extras']

// A service's world: the path of a folder, whose files go with it, or each
// table's rows as a world file spells them.
type World = string | Record<string, JsonValue[]>

/** What a task takes beside its worlds. */
export interface TaskOptions {
  /** The name of the task's runs; a fresh one when left out. */
  name?: string
  /** The ISO time every service's clock starts from; each sim's own when left out. */
  epoch?: string
  /** By service, the tenants its world is loaded into; the service's default for one left out. */
  tenants?: Record<string, string[]>
  /** By service, the service's own settings. */
  extras?: Record<string, Record<string, JsonValue>>
}

function isObject(v: JsonValue | undefined): v is Record<string, JsonValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// What each of `calls` answers, in order; every call settles before the first
// failure is thrown.
async function settle<T>(calls: Promise<T>[]): Promise<T[]> {
  const done = await Promise.allSettled(calls)
  for (const each of done) if (each.status === 'rejected') throw each.reason
  return done.flatMap((each) => (each.status === 'fulfilled' ? [each.value] : []))
}

/**
 * One unit of work: the services it uses, each with the world it starts from.
 *
 * `start` loads each world into a run of the task's own on its service's sim,
 * starting the sim if this process runs none. The runs are named `name` on
 * every sim, so tasks share the sims and never each other's worlds. `snapshot`
 * takes the runs as one document, which `load` puts back. The calls that
 * change or read the runs take turns: one called while another runs waits for
 * it, so a stop made while the task starts drops what the start loaded.
 */
export class Task {
  readonly name: string
  private runs = new Map<string, Run>()
  // By service, the tenants the snapshot its run loaded seeded, which a reset
  // seeds in place of the task's own.
  private loadedTenants = new Map<string, string[]>()
  // The last call to take its turn, settled or not.
  private turn: Promise<void> = Promise.resolve()

  /**
   * @param worlds each service's world: the path of a folder, whose files go
   *   with it, or each table's rows as a world file spells them.
   * @param options the task's name, and what each service's reset takes
   *   beside its world.
   */
  constructor(
    readonly worlds: Record<string, World>,
    private readonly options: TaskOptions = {},
  ) {
    if (Object.keys(worlds).length === 0) {
      throw new Error('a task needs a world for at least one service')
    }
    for (const label of ['tenants', 'extras'] as const) {
      const stray = Object.keys(options[label] ?? {}).filter((s) => !Object.hasOwn(worlds, s))
      if (stray.length > 0) {
        throw new Error(`task ${label} names ${stray.sort().join(', ')}, which it has no world for`)
      }
    }
    this.name = options.name ?? randomUUID().replaceAll('-', '')
  }

  /**
   * The task a JSON file states: `worlds`, and optionally `name`, `epoch`,
   * `tenants` and `extras`, as the constructor takes them. A folder it names
   * is found from the file's own folder.
   *
   * @param path the file.
   */
  static async read(path: string): Promise<Task> {
    const raw = JSON.parse(await readFile(path, 'utf8')) as JsonValue
    if (!isObject(raw) || !isObject(raw.worlds)) {
      throw new Error(`task file ${path} must be an object with worlds`)
    }
    const unknown = Object.keys(raw).filter((key) => !TASK_KEYS.includes(key))
    if (unknown.length > 0) {
      throw new Error(
        `task file ${path} takes ${TASK_KEYS.join(', ')}, not ${unknown.sort().join(', ')}`,
      )
    }
    const { name, epoch, tenants, extras } = raw
    for (const [key, value] of Object.entries({ name, epoch })) {
      if (value !== undefined && typeof value !== 'string') {
        throw new Error(`task file ${path} ${key} must be a string`)
      }
    }
    for (const [key, value] of Object.entries({ tenants, extras })) {
      if (value !== undefined && !isObject(value)) {
        throw new Error(`task file ${path} ${key} must be an object`)
      }
    }
    const here = dirname(resolve(path))
    const worlds = Object.entries(raw.worlds).map(([service, world]): [string, World] => {
      if (typeof world === 'string') return [service, resolve(here, world)]
      if (isObject(world)) return [service, world as Record<string, JsonValue[]>]
      throw new Error(`task file ${path} world ${service} must be a folder or rows`)
    })
    return new Task(Object.fromEntries(worlds), {
      ...(typeof name === 'string' ? { name } : {}),
      ...(typeof epoch === 'string' ? { epoch } : {}),
      ...(isObject(tenants) ? { tenants: tenants as Record<string, string[]> } : {}),
      ...(isObject(extras) ? { extras: extras as Record<string, Record<string, JsonValue>> } : {}),
    })
  }

  // What a reset of `service`'s run takes beside its world: for a run loaded
  // from a snapshot, the tenants the snapshot seeded.
  private settings(service: string): ResetOptions {
    const { epoch, tenants, extras } = this.options
    const named = this.loadedTenants.get(service) ?? tenants?.[service]
    const own = extras?.[service]
    return {
      ...(epoch === undefined ? {} : { epoch }),
      ...(named === undefined ? {} : { tenants: named }),
      ...(own === undefined ? {} : { extras: own }),
    }
  }

  // Keep the tenants `snapshot` seeded as the ones a reset of `service`'s run
  // seeds, the run having loaded it. A snapshot that seeded none, of a run
  // never given a world, leaves the task's own, as a bare reset of that run
  // would have seeded the service's.
  private remember(service: string, snapshot: RunSnapshot): void {
    const seeded = Object.entries(snapshot.tenants)
      .flatMap(([name, tenant]) => (tenant.seeded ? [name] : []))
      .sort()
    if (seeded.length > 0) this.loadedTenants.set(service, seeded)
    else this.loadedTenants.delete(service)
  }

  // The task's run on `service`'s sim, loaded with `world`, or made the
  // service's run in `snapshot`; a run that fails to load is dropped, a
  // snapshot holding no run for the service included.
  private async openRun(
    service: string,
    world: World,
    snapshot: Map<string, RunSnapshot> | undefined,
  ): Promise<[string, Run]> {
    const sim = await simFor(service)
    const run = new Run(sim.url, {}, this.name)
    try {
      if (snapshot === undefined) {
        await run.reset({ world, ...this.settings(service) })
      } else {
        const taken = snapshot.get(service)
        if (taken === undefined) throw new Error(`task snapshot holds no ${service} run`)
        await run.load(taken)
      }
    } catch (err) {
      await run.close()
      throw err
    }
    return [service, run]
  }

  // Open the task's run on each service's sim, the services at once: each
  // loaded with its world, or made the service's run in `snapshot`. A service
  // this process runs no sim for gets one, started now, which ends when this
  // process does. A task that fails to open leaves no run behind: every
  // service settles first, then each run that loaded is dropped.
  private async open(snapshot?: Map<string, RunSnapshot>): Promise<void> {
    const done = await Promise.allSettled(
      Object.entries(this.worlds).map(([service, world]) => this.openRun(service, world, snapshot)),
    )
    const loaded = done.flatMap((each) => (each.status === 'fulfilled' ? [each.value] : []))
    const failed = done.find((each) => each.status === 'rejected')
    if (failed === undefined) {
      this.runs = new Map(loaded)
      return
    }
    const closing = await Promise.allSettled(loaded.map(([, run]) => run.close()))
    const unclosed = closing.flatMap((each) => (each.status === 'rejected' ? [each.reason] : []))
    if (unclosed.length > 0) {
      throw new AggregateError(
        [failed.reason, ...unclosed],
        `task ${this.name} did not start, and a run it loaded was not dropped`,
      )
    }
    throw failed.reason
  }

  // Run `call` once every call made before it has settled.
  private inTurn<T>(call: () => Promise<T>): Promise<T> {
    const mine = this.turn.then(call)
    this.turn = mine.then(
      () => undefined,
      () => undefined,
    )
    return mine
  }

  /**
   * Load each service's world into the task's run on its sim, the services at
   * once. A service this process runs no sim for gets one, started now, which
   * ends when this process does. A task that fails to start leaves no run
   * behind: every load settles first, then each run that loaded is dropped.
   */
  start(): Promise<void> {
    return this.inTurn(async () => {
      if (this.runs.size > 0) throw new Error(`task ${this.name} is started already`)
      await this.open()
    })
  }

  /**
   * Each service's run as one document, by service, which `load` takes back,
   * into this task or another with the same services. A run's snapshot holds
   * its world, so a task loaded from it resets to that world. Every service's
   * snapshot settles before a failure is thrown.
   */
  snapshot(): Promise<Record<string, RunSnapshot>> {
    return this.inTurn(async () => {
      if (this.runs.size === 0) throw new Error(`task ${this.name} is not started`)
      const taken = await settle(
        [...this.runs].map(async ([service, run]): Promise<[string, RunSnapshot]> => [
          service,
          await run.snapshot(),
        ]),
      )
      return Object.fromEntries(taken)
    })
  }

  /**
   * Make each service's run the one `snapshot` holds for it. A task not
   * started yet starts from the snapshot as `start` does from the worlds,
   * starting any sim this process runs none for. A started task's runs are
   * each replaced, every service settling before a failure is thrown; a run
   * whose sim refuses its snapshot keeps what it held. A snapshot of other
   * services than the task's is refused before anything changes. The snapshot
   * is copied when the call is made, so a change to it while the load waits
   * its turn changes nothing. A run that loads is reset from then on with the
   * tenants its snapshot seeded, or the task's own if it seeded none, until
   * `stop`.
   *
   * @param snapshot what `snapshot` answered, of this task or another with the
   *   same services.
   */
  async load(snapshot: Record<string, RunSnapshot>): Promise<void> {
    const taken = new Map(
      Object.entries(snapshot).map(([service, one]) => [service, structuredClone(one)]),
    )
    const own = Object.keys(this.worlds).sort()
    const theirs = [...taken.keys()].sort()
    if (own.length !== theirs.length || own.some((service, i) => service !== theirs[i])) {
      throw new Error(
        `task ${this.name} has worlds for ${own.join(', ')}; the snapshot is of ${theirs.join(', ') || 'no service'}`,
      )
    }
    for (const [service, one] of taken) {
      if (typeof one !== 'object' || one === null || Array.isArray(one)) {
        throw new Error(`task snapshot ${service} must be an object`)
      }
    }
    await this.inTurn(async () => {
      if (this.runs.size === 0) {
        await this.open(taken)
        for (const [service, one] of taken) this.remember(service, one)
        return
      }
      await settle(
        [...taken].map(async ([service, one]) => {
          await this.run(service).load(one)
          this.remember(service, one)
        }),
      )
    })
  }

  /**
   * The task's run on `service`'s sim: its `url` is where the service's client
   * points, and its calls set up and check the world there.
   *
   * @param service the service.
   */
  run(service: string): Run {
    if (!Object.hasOwn(this.worlds, service)) {
      throw new Error(`task ${this.name} has no world for ${service}`)
    }
    const run = this.runs.get(service)
    if (run === undefined) throw new Error(`task ${this.name} is not started`)
    return run
  }

  /**
   * Put each service's run back to the task's world, or to the world and
   * tenants of the snapshot it loaded. Each sim kept the world it was given, so
   * nothing is read again. Every service's reset settles before a failure is
   * thrown.
   */
  reset(): Promise<void> {
    return this.inTurn(async () => {
      if (this.runs.size === 0) throw new Error(`task ${this.name} is not started`)
      await settle([...this.runs].map(([service, run]) => run.reset(this.settings(service))))
    })
  }

  /** Drop the task's runs. The sims go on serving other tasks. */
  stop(): Promise<void> {
    return this.inTurn(async () => {
      const runs = [...this.runs.values()]
      this.runs = new Map()
      this.loadedTenants = new Map()
      await settle(runs.map((run) => run.close()))
    })
  }
}
