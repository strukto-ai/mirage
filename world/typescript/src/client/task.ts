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
import { Run, seededTenants } from './run.ts'
import type { ResetOptions } from './run.ts'
import { Service } from './service.ts'
import { serviceData } from './services.ts'
import type { ServiceInput } from './services.ts'
import { hasAccounts } from './world.ts'
import type { ServiceData, Seed } from './world.ts'

const WORLD_KEYS = ['name', 'services', 'epoch', 'accounts', 'extras']

/** Settings shared by the services in a world. */
export interface WorldOptions {
  /** Run name, fresh by default. */
  name?: string
  /** ISO timestamp for each simulated clock. */
  epoch?: string
  /** Accounts to seed with identical data, by service. */
  accounts?: Record<string, string[]>
  /** Per-service settings. */
  extras?: Record<string, Record<string, JsonValue>>
}

function seed(data: JsonValue, here: string): Seed {
  if (typeof data === 'string') return resolve(here, data)
  if (isObject(data)) return data as Record<string, JsonValue[]>
  throw new Error('service data must be a folder or rows')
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

/** A set of services with isolated state for one evaluation. */
export class World {
  readonly name: string
  readonly services: Record<string, ServiceData>
  private runs = new Map<string, Run>()
  private loadedAccounts = new Map<string, string[]>()
  private turn: Promise<void> = Promise.resolve()

  constructor(
    services: Record<string, ServiceInput>,
    private readonly options: WorldOptions = {},
  ) {
    if (!Object.keys(services).length) throw new Error('a world needs at least one service')
    this.services = Object.fromEntries(
      Object.entries(services).map(([name, value]) => [name, serviceData(name, value)] as const),
    )
    for (const label of ['accounts', 'extras'] as const) {
      const stray = Object.keys(options[label] ?? {}).filter((s) => !Object.hasOwn(services, s))
      if (stray.length)
        throw new Error(`world ${label} names unknown services: ${stray.sort().join(', ')}`)
    }
    for (const [service, data] of Object.entries(this.services)) {
      if (hasAccounts(data) && Object.hasOwn(options.accounts ?? {}, service)) {
        throw new Error(`accounts for ${service} specified twice`)
      }
    }
    this.name = options.name ?? randomUUID().replaceAll('-', '')
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop()
  }

  /** Read a JSON world and resolve service and account folders relative to it. */
  static async read(path: string): Promise<World> {
    const raw = JSON.parse(await readFile(path, 'utf8')) as JsonValue
    if (!isObject(raw) || !isObject(raw.services)) {
      throw new Error(`world file ${path} must be an object with services`)
    }
    const unknown = Object.keys(raw).filter((key) => !WORLD_KEYS.includes(key))
    if (unknown.length > 0) {
      throw new Error(
        `world file ${path} takes ${WORLD_KEYS.join(', ')}, not ${unknown.sort().join(', ')}`,
      )
    }
    const { name, epoch, accounts, extras } = raw
    for (const [key, value] of Object.entries({ name, epoch })) {
      if (value !== undefined && typeof value !== 'string') {
        throw new Error(`world file ${path} ${key} must be a string`)
      }
    }
    for (const [key, value] of Object.entries({ accounts, extras })) {
      if (value !== undefined && !isObject(value)) {
        throw new Error(`world file ${path} ${key} must be an object`)
      }
    }
    const here = dirname(resolve(path))
    const data = Object.entries(raw.services).map(([service, item]): [string, ServiceData] => {
      if (!isObject(item) || !isObject(item.accounts)) return [service, seed(item, here)]
      if (Object.keys(item).length !== 1)
        throw new Error(`service ${service} mixes accounts and tables`)
      const entries = Object.entries(item.accounts).map(
        ([key, value]) => [key, seed(value, here)] as const,
      )
      return [service, { accounts: Object.fromEntries(entries) }]
    })
    return new World(Object.fromEntries(data), {
      ...(typeof name === 'string' ? { name } : {}),
      ...(typeof epoch === 'string' ? { epoch } : {}),
      ...(isObject(accounts) ? { accounts: accounts as Record<string, string[]> } : {}),
      ...(isObject(extras) ? { extras: extras as Record<string, Record<string, JsonValue>> } : {}),
    })
  }

  // What a reset of `service`'s run takes beside its world: for a run loaded
  // from a snapshot, the accounts the snapshot seeded.
  private settings(service: string): ResetOptions {
    const { epoch, accounts, extras } = this.options
    const named = this.loadedAccounts.get(service) ?? accounts?.[service]
    const own = extras?.[service]
    return {
      ...(epoch === undefined ? {} : { epoch }),
      ...(named === undefined ? {} : { tenants: named }),
      ...(own === undefined ? {} : { extras: own }),
    }
  }

  // Keep the accounts `snapshot` seeded as the ones a reset of `service`'s run
  // seeds, the run having loaded it. A snapshot that seeded none, of a run
  // never given a world, leaves the world's own, as a bare reset of that run
  // would have seeded the service's.
  private remember(service: string, snapshot: RunSnapshot): void {
    const seeded = seededTenants(snapshot)
    if (seeded.length > 0) this.loadedAccounts.set(service, seeded)
    else this.loadedAccounts.delete(service)
  }

  // The world's run on `service`'s sim, loaded with `world`, or made the
  // service's run in `snapshot`; a run that fails to load is dropped, a
  // snapshot holding no run for the service included.
  private async openRun(
    service: string,
    world: ServiceData,
    snapshot: Map<string, RunSnapshot> | undefined,
  ): Promise<[string, Run]> {
    const sim = await simFor(service)
    const run = new Run(sim.url, {}, this.name)
    try {
      if (snapshot === undefined) {
        await run.reset({ world, ...this.settings(service) })
      } else {
        const taken = snapshot.get(service)
        if (taken === undefined) throw new Error(`world snapshot holds no ${service} run`)
        await run.load(taken)
      }
    } catch (err) {
      await run.close()
      throw err
    }
    return [service, run]
  }

  // Open the world's run on each service's sim, the services at once: each
  // loaded with its world, or made the service's run in `snapshot`. A service
  // this process runs no sim for gets one, started now, which ends when this
  // process does. A world that fails to open leaves no run behind: every
  // service settles first, then each run that loaded is dropped.
  private async open(snapshot?: Map<string, RunSnapshot>): Promise<void> {
    const done = await Promise.allSettled(
      Object.entries(this.services).map(([service, world]) =>
        this.openRun(service, world, snapshot),
      ),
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
        `world ${this.name} did not start, and a run it loaded was not dropped`,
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
   * Start all services concurrently and seed their accounts.
   * If any service fails, wait for the others and drop each successful run.
   * Use `await using world = await new World(services).start()` for cleanup.
   */
  start(): Promise<this> {
    return this.inTurn(async () => {
      if (this.runs.size > 0) throw new Error(`world ${this.name} is started already`)
      await this.open()
      return this
    })
  }

  /**
   * Each service's run as one document, by service, which `load` takes back,
   * into this world or another with the same services. A run's snapshot holds
   * its world, so a world loaded from it resets to that world. Every service's
   * snapshot settles before a failure is thrown.
   */
  snapshot(): Promise<Record<string, RunSnapshot>> {
    return this.inTurn(async () => {
      if (this.runs.size === 0) throw new Error(`world ${this.name} is not started`)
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
   * Make each service's run the one `snapshot` holds for it. A world not
   * started yet starts from the snapshot as `start` does from the fixtures,
   * starting any sim this process runs none for. A started world's runs are
   * each replaced, every service settling before a failure is thrown; a run
   * whose sim refuses its snapshot keeps what it held. A snapshot of other
   * services than the world's is refused before anything changes. The snapshot
   * is copied when the call is made, so a change to it while the load waits
   * its turn changes nothing. A run that loads is reset from then on with the
   * accounts its snapshot seeded, or the world's own if it seeded none, until
   * `stop`.
   *
   * @param snapshot what `snapshot` answered, of this world or another with the
   *   same services.
   */
  async load(snapshot: Record<string, RunSnapshot>): Promise<void> {
    const taken = new Map(
      Object.entries(snapshot).map(([service, one]) => [service, structuredClone(one)]),
    )
    const own = Object.keys(this.services).sort()
    const theirs = [...taken.keys()].sort()
    if (own.length !== theirs.length || own.some((service, i) => service !== theirs[i])) {
      throw new Error(
        `world ${this.name} has services ${own.join(', ')}; the snapshot is of ${theirs.join(', ') || 'no service'}`,
      )
    }
    for (const [service, one] of taken) {
      if (typeof one !== 'object' || one === null || Array.isArray(one)) {
        throw new Error(`world snapshot ${service} must be an object`)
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

  /** Access a running service. The account is optional for a single account. */
  service(service: string, options: { account?: string } = {}): Service {
    return new Service(this.run(service), options.account)
  }

  private run(service: string): Run {
    if (!Object.hasOwn(this.services, service)) {
      throw new Error(`world ${this.name} has no service ${service}`)
    }
    const run = this.runs.get(service)
    if (run === undefined) throw new Error(`world ${this.name} is not started`)
    return run
  }

  /**
   * Put each service's run back to its initial data, or to the world and
   * accounts of the snapshot it loaded. Each sim kept the world it was given, so
   * nothing is read again. Every service's reset settles before a failure is
   * thrown.
   */
  reset(): Promise<void> {
    return this.inTurn(async () => {
      if (this.runs.size === 0) throw new Error(`world ${this.name} is not started`)
      await settle([...this.runs].map(([service, run]) => run.reset(this.settings(service))))
    })
  }

  /** Drop the world's runs. The sims go on serving other worlds. */
  stop(): Promise<void> {
    return this.inTurn(async () => {
      const runs = [...this.runs.values()]
      this.runs = new Map()
      this.loadedAccounts = new Map()
      await settle(runs.map((run) => run.close()))
    })
  }
}
