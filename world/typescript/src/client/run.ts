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
import type { ProfileDocument } from '../engine/profile.ts'
import type { RequestsResponse } from '../engine/request.ts'
import { checkName, TENANT_HEADER, TENANT_QUERY } from '../engine/tenant.ts'
import type { JsonValue, RunSnapshot } from '../engine/types.ts'
import { serviceDocument } from './world.ts'
import type { ServiceData } from './world.ts'

const SETUP_HEADER = 'X-Simworld-Setup'
// Taken when the module loads, so a test that stubs the global fetch to
// shape what the code under test receives never reshapes its own setup.
const FETCH = globalThis.fetch

/**
 * The bearer token that reaches `tenant` in `run` on a sim started with
 * `RUN_TOKENS` as its token pattern, for a client whose config takes a bare
 * origin and so cannot carry a run's path.
 */
export function runToken(run: string, tenant: string): string {
  return `run:${run}:${tenant}`
}

/**
 * The rows a call is kept to: each column equal to its value, or to any one
 * of a list of them.
 */
export type Where = Record<string, string | number | boolean | (string | number)[]>

// The query that keeps a rows call to the rows `where` matches, or null when
// a column may equal none of an empty list, which no row does.
function queryOf(where: Where): string | null {
  const query = new URLSearchParams()
  for (const [column, value] of Object.entries(where)) {
    const any = Array.isArray(value) ? value : [value]
    if (any.length === 0) return null
    for (const one of any) query.append(column, String(one))
  }
  const text = query.toString()
  return text === '' ? '' : `?${text}`
}

/** What a run's reset seeds its tenants from, and with what. */
export interface ResetOptions {
  /**
   * The world: the path of its folder, whose files go with it, or its rows,
   * each table's as a world file spells them. The caller reads it, so the sim
   * needs nothing on its own disk.
   */
  world?: ServiceData
  /** A world on the sim's own disk, by name, for a sim started on a fixture root. */
  fixture?: string
  /** The tenants, the service's default when left out. */
  tenants?: string[]
  /** The ISO time their clocks start from. */
  epoch?: string
  /** The service's own settings. */
  extras?: Record<string, JsonValue>
}

/** What one request to the sim sends beyond its method and path. */
interface RequestOptions {
  json?: JsonValue
  body?: FormData | Uint8Array
  headers?: Record<string, string>
}

/** The tenants whose worlds a snapshot restores. */
export function seededTenants(snapshot: RunSnapshot): string[] {
  return Object.entries(snapshot.tenants)
    .flatMap(([name, tenant]) => (tenant.seeded ? [name] : []))
    .sort()
}

export interface ResponseOptions {
  /** HTTP status, or null to disconnect. */
  status: number | null
  body?: JsonValue | Uint8Array
  /** Number of matching requests, one by default. */
  times?: number
  /** Restrict matches to an exact path. */
  path?: string
  /** Exact query string without a question mark. */
  query?: string
  delayMs?: number
  headers?: Record<string, string>
}

export async function armResponse(
  raw: Account,
  method: string,
  route: string,
  options: ResponseOptions,
  responseId?: string,
): Promise<void> {
  const { status, body, times = 1, path, query, delayMs = 0, headers } = options
  if (status === undefined) throw new Error('response requires a status or null to disconnect')
  const plan: Record<string, JsonValue> = { method, route, times, delay_ms: delayMs }
  if (responseId !== undefined) plan.id = responseId
  if (status !== null) plan.status = status
  if (headers !== undefined) plan.headers = headers
  if (path !== undefined) plan.path = path
  if (query !== undefined) plan.query = query
  if (body instanceof Uint8Array) plan.text = new TextDecoder().decode(body)
  else if (body !== undefined) plan.body = body
  await raw.call('POST', '/_world/faults', { json: { plans: [plan] } })
}

interface RunState {
  headers: Record<string, string>
  changes: Promise<void>[]
  stop: AbortController
}

/** One account's controls. The run owns the connection and holds. */
export class Account {
  protected seeded: string[] = []

  constructor(
    readonly url: string,
    protected readonly state: RunState,
    readonly selected?: string,
  ) {}

  /** One request to the sim, answered as JSON; null for no body. */
  async call<T = JsonValue>(
    method: string,
    path: string,
    request: RequestOptions = {},
  ): Promise<T> {
    const res = await this.request(method, path, request)
    const text = await res.text()
    if (res.status >= 300) throw new Error(`${method} ${path} -> ${String(res.status)} ${text}`)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  /** One request to the sim, answered as bytes, redirects followed. */
  async read(path: string, method = 'GET', request: RequestOptions = {}): Promise<Uint8Array> {
    const res = await this.request(method, path, request)
    const body = new Uint8Array(await res.arrayBuffer())
    if (res.status >= 300) throw new Error(`${method} ${path} -> ${String(res.status)}`)
    return body
  }

  /** One request to the sim, its response whatever its status. */
  request(
    method: string,
    path: string,
    request: RequestOptions = {},
    signal?: AbortSignal,
  ): Promise<Response> {
    const json = request.json !== undefined
    // Header names have no case, so an override replaces the default
    // rather than joining it.
    const headers = new Headers(this.state.headers)
    headers.set(SETUP_HEADER, '1')
    if (json) headers.set('Content-Type', 'application/json')
    for (const [name, value] of Object.entries(request.headers ?? {})) headers.set(name, value)
    if (this.selected !== undefined) headers.set(TENANT_HEADER, this.selected)
    else if (
      this.seeded[0] !== undefined &&
      path.startsWith('/_world/') &&
      !path.startsWith('/_world/runs/') &&
      !path.startsWith('/_world/health') &&
      !headers.has(TENANT_HEADER) &&
      !headers.has('Authorization') &&
      !new URL(this.url + path).searchParams.has(TENANT_QUERY)
    ) {
      if (this.seeded.length > 1)
        throw new Error('multiple accounts, pass { account } to world.service()')
      headers.set(TENANT_HEADER, this.seeded[0])
    }
    return FETCH(this.url + path, {
      method,
      headers,
      ...(json ? { body: JSON.stringify(request.json) } : {}),
      ...(request.body !== undefined
        ? { body: request.body as NonNullable<RequestInit['body']> }
        : {}),
      ...(signal === undefined ? {} : { signal }),
    })
  }

  /** Start listing the tenant's requests, emptying an earlier list, keeping `headers`. */
  async recordRequests(...headers: string[]): Promise<void> {
    await this.call('POST', '/_world/requests', { json: { headers } })
  }

  /** Full accounting report for recorded requests since the last `recordRequests`. */
  async requestReport(): Promise<RequestsResponse> {
    return await this.call<RequestsResponse>('GET', '/_world/requests')
  }

  /** Stop recording, clear the buffer, and return the current accounting snapshot. */
  async stopRequests(): Promise<RequestsResponse> {
    return await this.call<RequestsResponse>('DELETE', '/_world/requests')
  }

  /** Replace the tenant's pass-through delivery profile. */
  async setProfile(profile: ProfileDocument): Promise<ProfileDocument> {
    const res = await this.call<{ profile: ProfileDocument }>('POST', '/_world/profile', {
      json: profile,
    })
    return res.profile
  }

  /** The tenant's active pass-through delivery profile, or null when unset. */
  async profile(): Promise<ProfileDocument | null> {
    const res = await this.call<{ profile: ProfileDocument | null }>('GET', '/_world/profile')
    return res.profile
  }

  /** Clear the tenant's pass-through delivery profile and return the previous one. */
  async clearProfile(): Promise<ProfileDocument | null> {
    const res = await this.call<{ profile: ProfileDocument | null }>('DELETE', '/_world/profile')
    return res.profile
  }

  /**
   * The requests made since the last `recordRequests`, as `METHOD path` and
   * then `name=value` for each kept header a request carried.
   */
  async requests(): Promise<string[]> {
    const listed = await this.call<{
      requests: { method: string; path: string; headers: Record<string, string> }[]
    }>('GET', '/_world/requests')
    return listed.requests.map((r) =>
      [r.method, r.path, ...Object.entries(r.headers).map(([k, v]) => `${k}=${v}`)].join(' '),
    )
  }

  /** The query of each listed request to `route`, in order. */
  async params(method: string, route: string): Promise<Record<string, string>[]> {
    const listed = await this.call<{
      requests: { method: string; route: string; query: string }[]
    }>('GET', '/_world/requests')
    return listed.requests
      .filter((r) => r.method === method && r.route === route)
      .map((r) => Object.fromEntries(new URLSearchParams(r.query)))
  }

  /** The kept headers of each listed request to `route`, in order. */
  async headers(method: string, route: string): Promise<Record<string, string>[]> {
    const listed = await this.call<{
      requests: { method: string; route: string; headers: Record<string, string> }[]
    }>('GET', '/_world/requests')
    return listed.requests
      .filter((r) => r.method === method && r.route === route)
      .map((r) => r.headers)
  }

  /** The JSON body of each listed request to `route`, in order. */
  async bodies(method: string, route: string): Promise<JsonValue[]> {
    const listed = await this.call<{
      requests: { method: string; route: string; body: JsonValue }[]
    }>('GET', '/_world/requests')
    return listed.requests
      .filter((r) => r.method === method && r.route === route)
      .map((r) => r.body)
  }

  /**
   * Answer the next `times` requests to `route` with `status`, and `body`
   * when given: bytes are sent as written. A null `status` closes the
   * connection instead. With `path`, only requests to that one path; with
   * `query`, only requests asked with exactly that query string, `''` for
   * none. Each request waits `delayMs` before it is answered, and the answer
   * carries `headers` when given.
   */
  async answerNext(
    method: string,
    route: string,
    status: number | null,
    body?: JsonValue | Uint8Array,
    times = 1,
    path?: string,
    query?: string,
    delayMs = 0,
    headers?: Record<string, string>,
  ): Promise<void> {
    await armResponse(this, method, route, {
      status,
      times,
      delayMs,
      ...(body === undefined ? {} : { body }),
      ...(path === undefined ? {} : { path }),
      ...(query === undefined ? {} : { query }),
      ...(headers === undefined ? {} : { headers }),
    })
  }

  /** Disarm every answer `answerNext` armed. */
  async clearAnswers(): Promise<void> {
    await this.call('DELETE', '/_world/faults')
  }

  /**
   * Hold the next request to one of `routes` and run `change` while it
   * waits, then serve it, or answer it with `status`.
   *
   * It is another client's write landing between the lookup the code under
   * test made and the request it acts on, made on purpose.
   *
   * @param routes `[method, route]` pairs, each route as the sim declares it.
   * @param change what happens while the request waits.
   * @param status the status to answer it with instead of serving it.
   * @param query the one query string a held request is asked with, `''`
   *   for none; any when not given.
   */
  async beforeNext(
    routes: [string, string][],
    change: () => unknown,
    status?: number,
    query?: string,
  ): Promise<void> {
    const owner = this instanceof Run ? this.account() : this
    const armed = await owner.call<{ hold: number }>('POST', '/_world/holds', {
      json: query === undefined ? { routes } : { routes, query },
    })
    const hold = `/_world/holds/${String(armed.hold)}`
    const changed = owner.changeWhenHeld(hold, change, status)
    // Handled here so a change that throws is not an unhandled rejection
    // meanwhile; close() throws it.
    changed.catch(() => undefined)
    this.state.changes.push(changed)
  }

  private async changeWhenHeld(
    hold: string,
    change: () => unknown,
    status: number | undefined,
  ): Promise<void> {
    let caught: Response
    try {
      caught = await this.request('GET', hold, {}, this.state.stop.signal)
    } catch (err) {
      if (this.state.stop.signal.aborted) return
      throw err
    }
    await caught.text()
    if (caught.status === 404) return
    let release: JsonValue | undefined = status === undefined ? undefined : { status }
    try {
      await change()
    } catch (err) {
      release = { status: 500 }
      throw err
    } finally {
      await this.call('DELETE', hold, release === undefined ? {} : { json: release })
    }
  }

  /**
   * Make `rows` the tenant's rows of the tables it names, leaving its other
   * tables as they are.
   *
   * @param rows each table's rows, spelled as a fixture spells them.
   */
  async replaceRows(rows: Record<string, JsonValue>): Promise<void> {
    await this.call('PUT', '/_world/rows', { json: rows })
  }

  /**
   * Add `rows` to the tenant's tables, which keep the rows they hold. A row
   * that states no `seq` goes after its table's last.
   *
   * @param rows each table's rows, spelled as a world file spells them.
   */
  async addRows(rows: Record<string, JsonValue>): Promise<void> {
    await this.call('POST', '/_world/rows', { json: rows })
  }

  /**
   * The tenant's rows of `table`, in the table's order, each as a world file
   * states it.
   *
   * @param table the table, as the service's README names its file.
   * @param where the rows to answer; every row when left out.
   */
  async rows<T = Record<string, JsonValue>>(table: string, where: Where = {}): Promise<T[]> {
    const query = queryOf(where)
    if (query === null) return []
    return (await this.call<{ rows: T[] }>('GET', `/_world/rows/${table}${query}`)).rows
  }

  /**
   * Set columns on the tenant's rows of `table` that `where` matches, for a
   * stored state no vendor request makes. Answers how many rows changed.
   *
   * @param table the table, as the service's README names its file.
   * @param where the rows to change.
   * @param values the columns to set and what each takes.
   */
  async changeRows(
    table: string,
    where: Where,
    values: Record<string, JsonValue>,
  ): Promise<number> {
    const query = queryOf(where)
    if (query === null) return 0
    const done = await this.call<{ changed: number }>('PATCH', `/_world/rows/${table}${query}`, {
      json: values,
    })
    return done.changed
  }

  /**
   * Delete the tenant's rows of `table` that `where` matches, answering how
   * many went.
   *
   * @param table the table, as the service's README names its file.
   * @param where the rows to delete; every row when left out.
   */
  async removeRows(table: string, where: Where = {}): Promise<number> {
    const query = queryOf(where)
    if (query === null) return 0
    return (await this.call<{ removed: number }>('DELETE', `/_world/rows/${table}${query}`)).removed
  }

  /**
   * Set the tenant's clock running from `now` at real speed.
   *
   * @param now the ISO time.
   */
  async runClock(now: string): Promise<void> {
    await this.call('POST', '/_world/clock', { json: { now } })
  }
}

/**
 * One run of a sim: a world of its own, reached under `url`.
 *
 * Every request it sends is marked as the test's own setup, so the sim
 * lists, holds and faults only the requests of the code under test.
 */
export class Run extends Account {
  /**
   * @param origin the sim's origin, a started sim's `url`.
   * @param headers what selects the tenant, as the client under test sends it.
   * @param name the run's name, for a token that must carry it (`runToken`);
   *   a fresh one when left out.
   */
  constructor(
    readonly origin: string,
    headers: Record<string, string>,
    readonly name: string = randomUUID().replaceAll('-', ''),
  ) {
    super(`${origin}/_run/${name}`, { headers, changes: [], stop: new AbortController() })
  }

  /** Select one account without changing the run or opening a session. */
  account(name?: string): Account {
    if (name === undefined && this.seeded.length > 1) {
      throw new Error('multiple accounts, pass { account } to world.service()')
    }
    const selected = name ?? this.seeded[0]
    if (selected === undefined) return new Account(this.url, this.state)
    checkName('account', selected)
    if (this.seeded.length && !this.seeded.includes(selected))
      throw new Error(`unknown account: ${selected}`)
    return new Account(this.url, this.state, selected)
  }

  /**
   * Seed tenants of the run from a world, dropping what they held. With
   * neither `world` nor `fixture`, the run's last world again.
   */
  async reset(request: ResetOptions = {}): Promise<JsonValue> {
    const { world, ...rest } = request
    const json = world === undefined ? rest : { ...rest, world: await serviceDocument(world) }
    const result = await this.call<{ tenants: string[]; scoped: boolean }>('POST', '/reset', {
      json,
    })
    if (Object.keys(this.state.headers).length === 0) {
      const previous = result.scoped ? this.seeded : []
      this.seeded = [...new Set([...previous, ...result.tenants])].sort()
    }
    return result
  }

  /**
   * The run as one document, which `load` takes back: its rows, each tenant's
   * clock, id counters and armed answers, and the world a bare `reset` seeds
   * it from again.
   */
  async snapshot(): Promise<RunSnapshot> {
    return await this.call<RunSnapshot>('GET', `/_world/runs/${this.name}/snapshot`)
  }

  /**
   * Make the run the one `snapshot` was taken of, in place of what it holds; a
   * sim that has no such run makes it. A snapshot of another service, or of
   * another schema, is refused, and the run keeps what it held.
   *
   * @param snapshot what `snapshot` answered, of this run or another of the
   *   same service.
   */
  async load(snapshot: RunSnapshot): Promise<void> {
    await this.call('POST', `/_world/runs/${this.name}/load`, { json: snapshot })
    if (Object.keys(this.state.headers).length === 0) this.seeded = seededTenants(snapshot)
  }

  /**
   * Drop the run and what it holds, and throw what a change threw.
   *
   * @param drop drop the run; false keeps it, for a run other tests share.
   */
  async close(drop = true): Promise<void> {
    this.state.stop.abort()
    const done = await Promise.allSettled(this.state.changes)
    if (drop) {
      const res = await FETCH(`${this.origin}/_world/runs/${this.name}`, { method: 'DELETE' })
      if (res.status !== 204) throw new Error(`drop ${this.name} -> ${String(res.status)}`)
    }
    for (const result of done) if (result.status === 'rejected') throw result.reason
  }
}
