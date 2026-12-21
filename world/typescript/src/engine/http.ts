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

import { constants } from 'node:buffer'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { makePool, makeState } from './base.ts'
import type { Sim, Runtime, RunState } from './base.ts'
import { CLOCK_PATH, startable } from './clock.ts'
import type { Clock } from './clock.ts'
import {
  FaultError,
  FixtureError,
  ProfileError,
  SimworldError,
  NoRunError,
  ResetBodyError,
  RunExistsError,
  SeedError,
  SnapshotError,
  TenantError,
} from './errors.ts'
import { FAULTS_PATH, parseFaultBody } from './fault.ts'
import type { Faults } from './fault.ts'
import { HOLDS_PATH, HoldsBodyError, parseHoldsBody, parseReleaseBody } from './hold.ts'
import type { Holds } from './hold.ts'
import { DEFAULT_CHUNK_BYTES, PROFILE_PATH, parseProfileBody } from './profile.ts'
import type { Profile, ReservedOrdinal, ResolvedDelivery } from './profile.ts'
import { REQUESTS_PATH, RequestsBodyError, parseRequestsBody } from './request.ts'
import type { RequestHandle, Requests } from './request.ts'
import { Router } from './route.ts'
import type { Ctx } from './route.ts'
import { DEFAULT_FIXTURE, schemaDigest } from './fixture.ts'
import { applyReset, defaultTenantsOf, parseResetBody, withPathRun } from './reset.ts'
import { ROWS_PATH, addRows, changeRows, readRows, removeRows, replaceRows } from './rows.ts'
import { loadState, parseSnapshot, snapshotOf } from './snapshot.ts'
import type { LoadedSnapshot } from './snapshot.ts'
import {
  checkName,
  DEFAULT_RUN,
  RUN_PREFIX,
  identityNeedsRequestToken,
  resolveIdentity,
  splitRunPath,
} from './tenant.ts'
import type { Headers } from './tenant.ts'
import { unrouted } from './unrouted.ts'
import type { JsonValue, Reply, ResetRequest, RunSnapshot } from './types.ts'

export const HEALTH_PATH = '/_world/health'
export const RESET_PATH = '/reset'
// A request a test sends to set its world up rather than one from the code
// under test: it is served like any other, and no request list, hold or
// fault plan counts it.
export const SETUP_HEADER = 'x-simworld-setup'
const HOLD_PATH = new RegExp(`^${HOLDS_PATH}/([1-9][0-9]*)$`)
// A run's snapshot, load and clone, each with the method it answers.
const RUN_OP = /^\/_world\/runs\/([^/]+)\/(snapshot|load|clone)$/
const RUN_OP_METHOD: Record<string, string> = { snapshot: 'GET', load: 'POST', clone: 'POST' }
// maxBodyBytes bounds one API request, and a snapshot is a run's whole
// database, which may hold many such requests' bodies: a load takes any
// document the snapshot can answer, whose JSON is one string at most.
const LOAD_PATH = new RegExp(`^(?:/${RUN_PREFIX}/[^/]+)?/_world/runs/[^/]+/load$`)
const SNAPSHOT_BYTES = constants.MAX_STRING_LENGTH
const MAX_TIMER_MS = 2 ** 31 - 1
const EMPTY_BUFFER = Buffer.alloc(0)

// How long an idle keep-alive socket stays open, and the one number in this
// file that is about the CLIENTS rather than the vendor being imitated. Node's
// default is 5s (the socket actually closes a second after that). The python
// host rides every backend on one aiohttp pool, which reuses a socket idle for
// up to 15s and never reads the timeout a server advertises, so a run of
// shell-only cases left the dropbox pool idle and the next request was written
// onto a socket node was closing at that very instant. aiohttp re-sends such a
// request only when the method is idempotent, and dropbox posts every read, so
// `grep -rl` died in CI with `Server disconnected`. Holding the socket well past
// the pool's reuse window is what a vendor's edge does too; undici, the
// TypeScript host's client, reads the advertised value and stays under it
// either way. Pinned by the engine selftest.
export const KEEP_ALIVE_TIMEOUT_MS = 60_000

export function makeRuntime(
  sim: Sim,
  fixtureRoot: string,
  fixture: string = DEFAULT_FIXTURE,
): Runtime {
  const pool = makePool(sim)
  const router = new Router(sim.routes())
  const states = new Map<string, RunState>()
  let activeProfiles = 0
  let activeRequests = 0
  const onProfileChange = (active: boolean): void => {
    activeProfiles += active ? 1 : -1
  }
  const onRequestsChange = (active: boolean): void => {
    activeRequests += active ? 1 : -1
  }
  const state = (run: string): RunState => {
    const live = states.get(run)
    if (live !== undefined) return live
    const made = makeState(sim, onProfileChange, onRequestsChange)
    states.set(run, made)
    return made
  }
  const peekState = (run: string): RunState | undefined => states.get(run)
  const hasActiveProfile = (): boolean => activeProfiles > 0
  const hasActiveRequests = (): boolean => activeRequests > 0
  // What each run was last reset from, which a bare /reset of it reseeds: a
  // fixture's name, or the world a body carried.
  const seeds = new Map<string, Pick<ResetRequest, 'fixture' | 'world'>>()
  const seedOf = (run: string): Pick<ResetRequest, 'fixture' | 'world'> =>
    seeds.get(run) ?? { fixture }
  let digest: string | undefined
  const schema = (): string => (digest ??= schemaDigest(sim.config.schema))
  const declares = (method: string, route: string): boolean => router.declares(method, route)
  const snapshot = (run: string): Promise<RunSnapshot> => {
    checkName('run', run)
    return router.enqueue(run, () => {
      if (!pool.has(run)) throw new NoRunError(`no run ${run}`)
      sim.beforeSqlRead?.(pool.sql(run))
      return snapshotOf(sim.config.service, schema(), seedOf(run), state(run), pool.snapshot(run))
    })
  }
  // On the run's queue: the run replaced by the snapshot's file, its tenants'
  // state and what it was reset from. The sim forgets what it cached of the
  // old rows, as after a reset.
  const loadInto = async (run: string, taken: LoadedSnapshot): Promise<JsonValue> => {
    const sql = await pool.load(run, taken.db)
    const st = makeState(sim, onProfileChange, onRequestsChange)
    loadState(st, taken.tenants)
    const replaced = states.get(run)
    replaced?.clearHolds()
    replaced?.clearProfiles()
    replaced?.clearRequests()
    states.set(run, st)
    seeds.set(run, taken.seed)
    const tenants = [...taken.tenants.keys()]
    try {
      sim.afterReset?.(sql, tenants)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      process.stderr.write(`${sim.config.service} sim: afterReset: ${message}\n`)
    }
    return { ok: true, run, tenants }
  }
  return {
    sim,
    pool,
    router,
    fixtureRoot,
    state,
    peekState,
    hasActiveProfile,
    hasActiveRequests,
    snapshot,
    load: (run: string, body: JsonValue) => {
      checkName('run', run)
      const taken = parseSnapshot(body, sim.config.service, schema(), fixtureRoot, declares)
      return router.enqueue(run, () => loadInto(run, taken))
    },
    // A snapshot of `run` loaded into `into`, which must not exist yet: the
    // two then diverge, each on a file of its own.
    clone: async (run: string, into: string) => {
      checkName('run', into)
      if (into === run) throw new RunExistsError(`run ${into} is the run it clones`)
      const taken = parseSnapshot(
        await snapshot(run),
        sim.config.service,
        schema(),
        fixtureRoot,
        declares,
      )
      return router.enqueue(into, () => {
        if (pool.has(into)) throw new RunExistsError(`run ${into} exists`)
        return loadInto(into, taken)
      })
    },
    reset: (body: JsonValue) =>
      router.enqueue(runOfReset(body), async () => {
        const req = parseResetBody(body, defaultTenantsOf(sim), seedOf(runOfReset(body)))
        const out = await applyReset(sim, pool, state, req, fixtureRoot)
        seeds.set(
          req.run,
          req.world === undefined ? { fixture: req.fixture ?? fixture } : { world: req.world },
        )
        return out
      }),
    drop: (run: string) => {
      checkName('run', run)
      return router.enqueue(run, async () => {
        await pool.drop(run)
        const dropped = states.get(run)
        dropped?.clearHolds()
        dropped?.clearProfiles()
        dropped?.clearRequests()
        states.delete(run)
        seeds.delete(run)
      })
    },
    dispose: async () => {
      await router.drain()
      for (const st of states.values()) {
        st.clearProfiles()
        st.clearRequests()
      }
      states.clear()
      seeds.clear()
      pool.dispose()
    },
  }
}

// The reset's target run is read before validation so the queue key exists even
// for a body that parseResetBody will reject; an invalid body is a 400 that
// still must not jump the queue.
function runOfReset(body: JsonValue): string {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const named = (body as Record<string, JsonValue>).run
    if (typeof named === 'string' && named !== '') return named
  }
  return DEFAULT_RUN
}

export function parseBody(raw: Buffer): JsonValue {
  if (raw.length === 0) return {}
  return JSON.parse(raw.toString('utf8')) as JsonValue
}

// /reset reads its body itself rather than through parseBody, because a
// malformed one is the caller's mistake and belongs in the same 400 envelope
// as an unknown field. JSON.parse raises a SyntaxError, which is not a
// SimworldError, so it fell past the catch below and answered the 500 envelope --
// a typo'd curl read as a crashed sim. A malformed body on an ordinary route
// still throws, which is what the sims' originals did.
function parseResetRequest(raw: Buffer): JsonValue {
  try {
    return parseBody(raw)
  } catch (err: unknown) {
    throw new ResetBodyError(`/reset body is not JSON: ${(err as Error).message}`)
  }
}

// The same rule /reset's body follows: a malformed list of plans is the
// caller's mistake, not a crashed sim.
function parseFaultRequest(raw: Buffer): JsonValue {
  try {
    return parseBody(raw)
  } catch (err: unknown) {
    throw new FaultError(`${FAULTS_PATH} body is not JSON: ${(err as Error).message}`)
  }
}

function parseProfileRequest(raw: Buffer): JsonValue {
  try {
    return parseBody(raw)
  } catch (err: unknown) {
    throw new ProfileError(`${PROFILE_PATH} body is not JSON: ${(err as Error).message}`)
  }
}

// GET /_world/runs/<run>/snapshot answers the run's world as one document;
// POST /_world/runs/<run>/load makes the run that world, replacing it; POST
// /_world/runs/<run>/clone {"run": <new>} makes a new run of it. Under a run
// prefix the path must name the same run, as DELETE's must.
async function runOp(
  rt: Runtime,
  name: string,
  op: string,
  pathRun: string | undefined,
  raw: Buffer,
): Promise<Reply> {
  try {
    const run = checkName('run', name)
    if (pathRun !== undefined && pathRun !== run) throw new TenantError('contradictory run path')
    if (op === 'snapshot') return { status: 200, body: await rt.snapshot(run) }
    if (op === 'load') {
      let body: JsonValue
      try {
        body = parseBody(raw)
      } catch (err: unknown) {
        throw new SnapshotError(`a snapshot is not JSON: ${(err as Error).message}`)
      }
      return { status: 200, body: await rt.load(run, body) }
    }
    let into: JsonValue | undefined
    try {
      const body = parseBody(raw)
      if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
        if (Object.keys(body).join() === 'run') into = body.run
      }
    } catch {
      into = undefined
    }
    if (typeof into !== 'string') throw new TenantError('a clone body is {"run": <the new run>}')
    return { status: 201, body: await rt.clone(run, into) }
  } catch (err: unknown) {
    if (err instanceof TenantError)
      return { status: 400, body: { error: 'bad_run', message: err.message } }
    if (err instanceof SnapshotError) {
      return { status: 400, body: { error: 'bad_snapshot', message: err.message } }
    }
    if (err instanceof NoRunError)
      return { status: 404, body: { error: 'no_run', message: err.message } }
    if (err instanceof RunExistsError) {
      return { status: 409, body: { error: 'run_exists', message: err.message } }
    }
    throw err
  }
}

// The fault-plan hook every sim gets, on the tenant the request resolves
// to exactly as an API request would. POST arms the listed plans after any
// already armed, GET lists them with how many requests each has served, and
// DELETE disarms them and answers that same list, so a harness clears a
// case's faults and learns whether every one fired in one call. A /reset of
// the tenant disarms them too.
function faultsEndpoint(router: Router, faults: Faults, method: string, raw: Buffer): Reply {
  if (method === 'GET') return { status: 200, body: { plans: faults.report() } }
  if (method === 'DELETE') {
    const plans = faults.report()
    faults.clear()
    return { status: 200, body: { plans } }
  }
  if (method !== 'POST') {
    return { status: 405, body: { error: 'method_not_allowed', method, path: FAULTS_PATH } }
  }
  try {
    faults.arm(parseFaultBody(parseFaultRequest(raw), (m, r) => router.declares(m, r)))
  } catch (err: unknown) {
    if (err instanceof FaultError) {
      return {
        status: 400,
        body: { error: 'bad_faults', kind: err.constructor.name, message: err.message },
      }
    }
    throw err
  }
  return { status: 200, body: { plans: faults.report() } }
}

// An engine endpoint's body, or undefined where it is not JSON, which the endpoint
// answers 400 as the caller's mistake, the way /reset answers one.
function endpointBody(raw: Buffer): JsonValue | undefined {
  try {
    return parseBody(raw)
  } catch (err: unknown) {
    if (!(err instanceof SyntaxError)) throw err
    return undefined
  }
}

// POST {"now": <an ISO time>} sets the tenant's clock running from then.
function clockEndpoint(clock: Clock, method: string, raw: Buffer): Reply {
  if (method !== 'POST') {
    return { status: 405, body: { error: 'method_not_allowed', method, path: CLOCK_PATH } }
  }
  const body = endpointBody(raw)
  const given = body !== null && typeof body === 'object' && !Array.isArray(body) ? body.now : null
  const now = typeof given === 'string' ? Date.parse(given) : Number.NaN
  if (!startable(now)) {
    return {
      status: 400,
      body: {
        error: 'bad_clock',
        message: 'the body is {"now": <ISO time in the years 0000-9999>}',
      },
    }
  }
  clock.run(now)
  return { status: 200, body: { now: clock.lastIso() } }
}

// A tenant's rows, as a world file spells them. On /_world/rows, PUT
// {<table>: [<row>, ...]} makes those the rows of the tables it names and POST
// adds them to what those tables hold. On /_world/rows/<table>, GET answers
// the rows, PATCH sets the columns its body states on them and DELETE removes
// them; a query of `<column>=<value>` keeps each to the rows that match.
async function rowsEndpoint(
  rt: Runtime,
  run: string,
  tenant: string,
  method: string,
  path: string,
  where: URLSearchParams,
  raw: Buffer,
): Promise<Reply> {
  const refused: Reply = {
    status: 405,
    body: { error: 'method_not_allowed', method, path: ROWS_PATH },
  }
  const table = path === ROWS_PATH ? undefined : path.slice(ROWS_PATH.length + 1)
  try {
    if (table !== undefined) {
      if (method === 'GET') {
        return { status: 200, body: { rows: readRows(rt, run, tenant, table, where) } }
      }
      if (method === 'DELETE') {
        return {
          status: 200,
          body: { removed: await removeRows(rt, run, tenant, table, where) },
        }
      }
      if (method !== 'PATCH') return refused
    } else if (method !== 'PUT' && method !== 'POST') return refused
    const body = endpointBody(raw)
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      const shape = table === undefined ? '{<table>: [<row>]}' : '{<column>: <value>}'
      return { status: 400, body: { error: 'bad_rows', message: `the body is ${shape}` } }
    }
    if (table !== undefined) {
      return {
        status: 200,
        body: { changed: await changeRows(rt, run, tenant, table, where, body) },
      }
    }
    const write = method === 'PUT' ? replaceRows : addRows
    const seeded = await write(rt, run, tenant, body)
    // Its rows are the tenant's world now, served as a seeded one's are.
    rt.state(run).markSeeded(tenant)
    return { status: 200, body: seeded }
  } catch (err: unknown) {
    if (!(err instanceof SeedError)) throw err
    return { status: 400, body: { error: 'bad_rows', message: err.message } }
  }
}

function profileEndpoint(router: Router, profile: Profile, method: string, raw: Buffer): Reply {
  if (method === 'GET') return { status: 200, body: { profile: profile.get() } }
  if (method === 'DELETE') return { status: 200, body: { profile: profile.clear() } }
  if (method !== 'POST') {
    return { status: 405, body: { error: 'method_not_allowed', method, path: PROFILE_PATH } }
  }
  try {
    const compiled = parseProfileBody(parseProfileRequest(raw), (m, r) => router.declares(m, r))
    return { status: 200, body: { profile: profile.set(compiled) } }
  } catch (err: unknown) {
    if (err instanceof ProfileError) {
      return {
        status: 400,
        body: { error: 'bad_profile', kind: err.constructor.name, message: err.message },
      }
    }
    throw err
  }
}

// The list of requests every sim keeps, on the tenant the request
// resolves to exactly as an API request would. POST starts it, emptying what
// an earlier start kept, and keeps the headers its body names; GET lists the
// requests the tenant made since, in the order they arrived; DELETE stops it
// and answers that same list. A /reset of the tenant stops it too. A request
// to /_world/ itself is never listed.
function requestsEndpoint(requests: Requests, method: string, raw: Buffer, arrived: number): Reply {
  if (method === 'GET') return { status: 200, body: requests.report() }
  if (method === 'DELETE') {
    const kept = requests.report()
    requests.stop()
    return { status: 200, body: kept }
  }
  if (method !== 'POST') {
    return { status: 405, body: { error: 'method_not_allowed', method, path: REQUESTS_PATH } }
  }
  try {
    requests.start(parseRequestsBody(raw), arrived)
  } catch (err: unknown) {
    if (err instanceof RequestsBodyError) {
      return { status: 400, body: { error: 'bad_requests', message: err.message } }
    }
    throw err
  }
  return { status: 200, body: requests.report() }
}

// The holds every sim has, on the tenant the request resolves to exactly
// as an API request would. POST arms one on the routes its body names and
// answers its number; GET /_world/holds/<n> waits until that hold has caught a
// request and answers which; DELETE /_world/holds/<n> lets the request go, run
// as it would have been or, with a status in the body, answered with that
// instead, and answers whether it had caught one. None of the three waits on
// the run's queue: a test waiting for a hold, or a request held, must not
// keep the test's own writes from running.
async function holdsEndpoint(
  router: Router,
  holds: Holds,
  method: string,
  path: string,
  raw: Buffer,
): Promise<Reply> {
  try {
    if (path === HOLDS_PATH) {
      if (method !== 'POST') {
        return { status: 405, body: { error: 'method_not_allowed', method, path } }
      }
      const plan = parseHoldsBody(raw, (m, r) => router.declares(m, r))
      return { status: 200, body: { hold: holds.arm(plan) } }
    }
    const id = Number(HOLD_PATH.exec(path)?.[1])
    if (method === 'GET') {
      const caught = await holds.caught(id)
      if (caught === null) return { status: 404, body: { error: 'no_hold', hold: id } }
      return { status: 200, body: caught }
    }
    if (method === 'DELETE') {
      const released = holds.release(id, parseReleaseBody(raw))
      if (released === null) return { status: 404, body: { error: 'no_hold', hold: id } }
      return { status: 200, body: { caught: released } }
    }
    return { status: 405, body: { error: 'method_not_allowed', method, path } }
  } catch (err: unknown) {
    if (err instanceof HoldsBodyError) {
      return { status: 400, body: { error: 'bad_holds', message: err.message } }
    }
    throw err
  }
}

interface SerializedReply {
  headers: Record<string, string | string[]>
  payload: Buffer
  hasBody: boolean
}

function serializeReply(reply: Reply, head: boolean): SerializedReply {
  const headers: Record<string, string | string[]> = { ...(reply.headers ?? {}) }
  // A reply's own type in any case stands: a default under another spelling
  // would be sent beside it.
  const typed = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
  let payload: Buffer
  if (reply.body === undefined) {
    payload = Buffer.alloc(0)
  } else if (Buffer.isBuffer(reply.body)) {
    payload = reply.body
    if (!typed) headers['Content-Type'] = 'application/octet-stream'
  } else {
    payload = Buffer.from(JSON.stringify(reply.body), 'utf8')
    if (!typed) headers['Content-Type'] = 'application/json'
  }
  // RFC 7230 forbids Content-Length on a 204 or a 304, and every aiohttp sim
  // this engine replaces omitted it there, so a caller diffing the two sees the
  // same headers. A HEAD still carries the length its GET would have.
  const bodylessStatus = reply.status === 204 || reply.status === 304
  if (!bodylessStatus) {
    headers['Content-Length'] = String(payload.length)
  }
  return { headers, payload, hasBody: !head && !bodylessStatus }
}

const socketCloseWatchers = new WeakMap<
  Socket,
  { listeners: Set<() => void>; onClose: () => void }
>()

// Shares a single `'close'` listener per Socket across all active responses
// (pipelined HTTP/1.1 requests with capture and/or delivery profiles) so a
// pipeline never trips Node's EventEmitter MaxListenersExceededWarning.
function watchSocketClose(socket: Socket | null | undefined, listener: () => void): () => void {
  if (socket === null || socket === undefined) return () => undefined
  let entry = socketCloseWatchers.get(socket)
  if (entry === undefined) {
    const listeners = new Set<() => void>()
    const onClose = (): void => {
      socketCloseWatchers.delete(socket)
      const snapshot = [...listeners]
      listeners.clear()
      for (const fn of snapshot) fn()
    }
    entry = { listeners, onClose }
    socketCloseWatchers.set(socket, entry)
    socket.once('close', onClose)
  }
  entry.listeners.add(listener)
  let detached = false
  return () => {
    if (detached) return
    detached = true
    const current = socketCloseWatchers.get(socket)
    if (current === undefined) return
    current.listeners.delete(listener)
    if (current.listeners.size === 0) {
      socketCloseWatchers.delete(socket)
      socket.off('close', current.onClose)
    }
  }
}

function isDisconnected(res: ServerResponse, socket: Socket | null | undefined): boolean {
  return res.destroyed || res.closed || socket?.destroyed === true || socket?.closed === true
}

function send(
  res: ServerResponse,
  socket: Socket | null | undefined,
  reply: Reply,
  head: boolean,
  handle?: RequestHandle,
): void {
  if (isDisconnected(res, socket)) {
    handle?.finish('closed')
    return
  }
  const { headers, payload, hasBody } = serializeReply(reply, head)
  res.writeHead(reply.status, headers)
  handle?.setStatus(reply.status)
  if (hasBody) handle?.addWrittenBytes(payload.length)
  res.end(head ? undefined : payload)
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + ms
  while (true) {
    if (signal.aborted) return false
    const remaining = deadline - performance.now()
    if (remaining <= 0) return true
    const step = Math.min(remaining, MAX_TIMER_MS)
    try {
      await delay(step, undefined, { signal, ref: false })
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return false
      throw err
    }
  }
}

// Writes `chunk` to `res` and resolves once Node's write callback runs (so
// corked/queued bytes are handed to the kernel before a mid-body destroy) or
// on abort/error. Never rejects. `onSubmitted`, when supplied, runs as soon as
// `res.write` synchronously accepts the chunk so ordinary paced chunks account
// for bytes handed to Node even if the client disconnects before the callback.
function flushChunk(
  res: ServerResponse,
  chunk: Buffer,
  signal: AbortSignal,
  onSubmitted?: () => void,
): Promise<boolean> {
  if (signal.aborted || res.destroyed || res.closed) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let done = false
    let failed = false
    const finish = (ok: boolean): void => {
      if (done) return
      done = true
      if (!ok) failed = true
      signal.removeEventListener('abort', onAbort)
      resolve(ok)
    }
    const onAbort = (): void => finish(false)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      res.write(chunk, (err?: Error | null) => {
        finish(err === undefined || err === null)
      })
    } catch {
      finish(false)
      return
    }
    if (!failed) onSubmitted?.()
  })
}

// Delivers a handler reply under an active pass-through profile outside the
// run DB queue. Note that a mid-body `close_after_bytes` destroy sends TCP RST
// after flushing N bytes; if the client pipelined an unread request, TCP RST
// can still discard unread bytes in transit.
async function deliverProfiled(
  res: ServerResponse,
  socket: Socket | null | undefined,
  reply: Reply,
  head: boolean,
  delivery: ResolvedDelivery,
  handle?: RequestHandle,
): Promise<void> {
  const ac = new AbortController()
  const onClose = (): void => ac.abort()
  let unwatchSocket: (() => void) | undefined
  if (isDisconnected(res, socket)) {
    ac.abort()
  } else {
    res.once('close', onClose)
    unwatchSocket = watchSocketClose(socket, onClose)
  }
  try {
    if (delivery.delayMs > 0) {
      if (!(await sleepAbortable(delivery.delayMs, ac.signal))) {
        handle?.finish('closed')
        return
      }
    }
    if (ac.signal.aborted || isDisconnected(res, socket)) {
      handle?.finish('closed')
      return
    }
    const { headers, payload, hasBody } = serializeReply(reply, head)
    res.writeHead(reply.status, headers)
    handle?.setStatus(reply.status)
    if (!hasBody) {
      res.end()
      return
    }
    const cutAt = delivery.closeAfterBytes
    const abortMidBody = cutAt !== undefined && cutAt < payload.length
    const targetBytes = abortMidBody ? cutAt : payload.length
    if (delivery.bytesPerSec === undefined) {
      if (!abortMidBody) {
        handle?.addWrittenBytes(payload.length)
        res.end(payload)
        return
      }
      const flushed = await flushChunk(res, payload.subarray(0, targetBytes), ac.signal)
      if (flushed) handle?.addWrittenBytes(targetBytes)
      if (!res.destroyed) res.destroy()
      handle?.finish('closed')
      return
    }
    const chunkSize = delivery.chunkBytes ?? DEFAULT_CHUNK_BYTES
    let streamStart: number | undefined
    let offset = 0
    while (offset < targetBytes) {
      if (ac.signal.aborted || isDisconnected(res, socket)) {
        handle?.finish('closed')
        return
      }
      const end = Math.min(offset + chunkSize, targetBytes)
      const chunk = payload.subarray(offset, end)
      const isFinalCut = abortMidBody && end === targetBytes
      const flushed = await flushChunk(
        res,
        chunk,
        ac.signal,
        isFinalCut ? undefined : () => handle?.addWrittenBytes(chunk.length),
      )
      if (!flushed) {
        handle?.finish('closed')
        return
      }
      offset = end
      if (isFinalCut) {
        handle?.addWrittenBytes(chunk.length)
        if (!res.destroyed) res.destroy()
        handle?.finish('closed')
        return
      }
      if (offset < targetBytes) {
        // Anchor the pacing clock when the first chunk actually flushes to the
        // socket so time buffered behind an earlier pipelined response never
        // consumes the pacing budget.
        streamStart ??= performance.now()
        const waitMs = (offset / delivery.bytesPerSec) * 1000 - (performance.now() - streamStart)
        if (waitMs > 0) {
          if (!(await sleepAbortable(waitMs, ac.signal))) {
            handle?.finish('closed')
            return
          }
        }
      }
    }
    if (ac.signal.aborted || isDisconnected(res, socket)) {
      handle?.finish('closed')
      return
    }
    res.end()
  } finally {
    res.off('close', onClose)
    unwatchSocket?.()
  }
}

function deliver(
  res: ServerResponse,
  socket: Socket | null | undefined,
  reply: Reply | null,
  head: boolean,
  delivery?: ResolvedDelivery,
  handle?: RequestHandle,
): Promise<void> | void {
  if (isDisconnected(res, socket)) {
    handle?.finish('closed')
    return
  }
  if (reply === null) {
    res.destroy()
    handle?.finish('closed')
    return
  }
  if (delivery === undefined) {
    send(res, socket, reply, head, handle)
    return
  }
  return deliverProfiled(res, socket, reply, head, delivery, handle)
}

// Same engine-control boundary that `answer()` handles before `router.match`,
// reused at HTTP header ingress so control polling (e.g. `GET /_world/requests`)
// never matches a sim's catch-all route or consumes a delivery jitter ordinal.
function isControlRequest(method: string, path: string): boolean {
  if (path === HEALTH_PATH && (method === 'GET' || method === 'HEAD')) return true
  const op = RUN_OP.exec(path)
  if (op !== null && RUN_OP_METHOD[op[2] ?? ''] === method) return true
  if (path.startsWith('/_world/runs/') && method === 'DELETE') return true
  if (path === RESET_PATH && method === 'POST') return true
  if (method === 'DELETE' && path.startsWith(`${FAULTS_PATH}/`)) return true
  return (
    path === FAULTS_PATH ||
    path === CLOCK_PATH ||
    path === ROWS_PATH ||
    path.startsWith(`${ROWS_PATH}/`) ||
    path === PROFILE_PATH ||
    path === REQUESTS_PATH ||
    path === HOLDS_PATH ||
    HOLD_PATH.test(path)
  )
}

// RFC 9112 §6.3: an HTTP/1.1 request carries a message body only when
// Transfer-Encoding or a non-zero Content-Length is present, for every method.
function requestHasNoBody(headers: Headers): boolean {
  if (headers['transfer-encoding'] !== undefined) return false
  const cl = headers['content-length']
  if (cl === undefined) return true
  const values = Array.isArray(cl) ? cl : [cl]
  return values.every((v) => /^0+$/.test(v.trim()))
}

interface ReservedProfileArrival {
  run: string
  tenant: string
  slot: ReservedOrdinal
}

interface RequestTrace {
  handle?: RequestHandle
  delivery?: ResolvedDelivery
  reservedProfile?: ReservedProfileArrival
  onNote?: (handle: RequestHandle) => void
}

// A sim that throws must say so in a shape the caller can read, and must not
// take the process down: a 500 carrying the message beats a hung socket, which
// is indistinguishable from a slow backend.
function envelope(service: string, err: unknown): Reply {
  const message = err instanceof Error ? err.message : String(err)
  const kind = err instanceof SimworldError ? err.constructor.name : 'Error'
  process.stderr.write(`${service} sim: ${kind}: ${message}\n`)
  return { status: 500, body: { error: 'internal_error', kind, message } }
}

// The engine knows a tenant is unknown; only the sim knows how its vendor says
// so, so the body is the sim's whenever it declares one. The fallback is a
// 401 rather than a 404 because the tenant is reached through a credential in
// every sim that has one, and refusing the credential is what the vendor does.
// A null answer is an armed fault that leaves the request unanswered.
async function answer(
  rt: Runtime,
  router: Router,
  method: string,
  url: URL,
  headers: Headers,
  raw: Buffer,
  arrived: number,
  receivedMs: number,
  trace?: RequestTrace,
): Promise<Reply | null> {
  const { service, tenantKind } = rt.sim.config
  // Stripped FIRST, so every path below is the one the sim declares. A run
  // prefix is transport, not routing: `/_run/h1/v1/users/me` is the same route
  // as `/v1/users/me`, and health and /reset answer under it too, which is
  // what lets a harness point one base URL at everything it needs.
  let pathRun: string | undefined
  let path: string
  try {
    const split = splitRunPath(url.pathname)
    pathRun = split.run
    path = split.path
    // The URL a HANDLER sees loses the prefix too, not just the one the router
    // matches on. A handler reads this pathname for things a caller observes:
    // github renders it into a pull_request url, and the http sim LOOKS ROWS
    // UP by it, which a prefixed path misses outright. Leaving it also put the
    // harness's random run id into error text, so a golden would differ
    // between runs. Origin, host and query are untouched.
    url.pathname = path
  } catch (err: unknown) {
    if (err instanceof TenantError) {
      return {
        status: 400,
        body: { error: 'bad_run', kind: err.constructor.name, message: err.message },
      }
    }
    throw err
  }
  if (path === HEALTH_PATH && (method === 'GET' || method === 'HEAD')) {
    return { status: 200, body: { ok: true, service, runs: rt.pool.runs().length } }
  }
  const op = RUN_OP.exec(path)
  if (op !== null && RUN_OP_METHOD[op[2] ?? ''] === method) {
    return runOp(rt, op[1] ?? '', op[2] ?? '', pathRun, raw)
  }
  if (path.startsWith('/_world/runs/') && method === 'DELETE') {
    try {
      const name = splitRunPath(`/_run/${path.slice('/_world/runs/'.length)}`)
      if (name.path !== '/' || name.run === undefined) throw new TenantError('invalid run path')
      if (pathRun !== undefined && pathRun !== name.run)
        throw new TenantError('contradictory run path')
      await rt.drop(name.run)
      return { status: 204 }
    } catch (err: unknown) {
      if (err instanceof TenantError)
        return { status: 400, body: { error: 'bad_run', message: err.message } }
      throw err
    }
  }
  if (path === RESET_PATH && method === 'POST') {
    let carried = false
    try {
      // Enqueued on the run's own write queue. A reset deletes and reseeds
      // rows, and for a sim with no tenant column recreates the SQLite file
      // outright, so running it beside an in-flight write unlinked the
      // database under that write: the request 500'd and every later request
      // on the run failed forever. It is a write and queues like one.
      // A reset reached through `/_run/<id>/reset` is about THAT run, so the
      // prefix fills the body's `run` in. Naming a different one in the body
      // under a prefix is a caller contradicting itself, and is refused rather
      // than silently resolved in favour of either.
      const body = withPathRun(parseResetRequest(raw), pathRun)
      carried = typeof body === 'object' && body !== null && 'world' in body
      const done = await rt.reset(body)
      return { status: 200, body: JSON.parse(JSON.stringify(done)) as JsonValue }
    } catch (err: unknown) {
      // A body the engine will not interpret is the caller's mistake, so it is a
      // 400 naming the field, and so are rows of a world the body carried that
      // the seed refuses. Only a failure inside the seed of a world on this
      // server's disk falls through to the 500 envelope, where it belongs.
      if (
        err instanceof ResetBodyError ||
        err instanceof FixtureError ||
        err instanceof TenantError ||
        (carried && err instanceof SeedError)
      ) {
        return {
          status: 400,
          body: { error: 'bad_reset', kind: err.constructor.name, message: err.message },
        }
      }
      throw err
    }
  }
  let run: string
  let tenant: string
  try {
    const identity = resolveIdentity(
      rt.sim.config,
      headers,
      url,
      pathRun,
      rt.sim.requestToken?.(headers, url, raw),
    )
    run = identity.run
    tenant = identity.tenant
  } catch (err: unknown) {
    // Same shape /reset already used, just reached from the request path. An
    // illegal `?_run=..%2Fx` or `?_tenant=bad name` reached the 500 envelope
    // from here, so a caller typo read as a crashed sim.
    if (err instanceof TenantError) {
      return {
        status: 400,
        body: { error: 'bad_tenant', kind: err.constructor.name, message: err.message },
      }
    }
    throw err
  }
  // On the run's queue, so a plan armed after a /reset or a load is armed on
  // the run they leave, not on the state they are about to replace.
  if (method === 'DELETE' && path.startsWith(`${FAULTS_PATH}/`)) {
    const id = path.slice(FAULTS_PATH.length + 1)
    return router.run(run, true, () => ({
      status: 200,
      body: { removed: rt.state(run).of(tenant).faults.remove(id) },
    }))
  }
  if (path === FAULTS_PATH) {
    return router.run(run, method !== 'GET', () =>
      faultsEndpoint(router, rt.state(run).of(tenant).faults, method, raw),
    )
  }
  if (path === CLOCK_PATH) {
    return router.run(run, true, () => clockEndpoint(rt.state(run).of(tenant).clock, method, raw))
  }
  if (path === ROWS_PATH || path.startsWith(`${ROWS_PATH}/`)) {
    const writes = method !== 'GET' || rt.sim.beforeSqlRead !== undefined
    return router.run(run, writes, () =>
      rowsEndpoint(rt, run, tenant, method, path, url.searchParams, raw),
    )
  }
  if (path === PROFILE_PATH) {
    return router.run(run, method !== 'GET', () =>
      profileEndpoint(router, rt.state(run).of(tenant).profile, method, raw),
    )
  }
  if (path === REQUESTS_PATH) {
    return router.run(run, method !== 'GET', () =>
      requestsEndpoint(rt.state(run).of(tenant).requests, method, raw, arrived),
    )
  }
  if (path === HOLDS_PATH || HOLD_PATH.test(path)) {
    return holdsEndpoint(router, rt.state(run).of(tenant).holds, method, path, raw)
  }
  const hit = router.match(method, path)
  if (hit === null) return unrouted(service, method, path)
  const query = url.search.slice(1)
  // Setup requests bypass request recording, holds, faults and delivery profiles.
  const watched = headers[SETUP_HEADER] === undefined ? rt.state(run).peek(tenant) : undefined
  // Before the hold, the fault and the handler, so a request is listed
  // whatever answered it.
  const handle = rt.hasActiveRequests()
    ? watched?.requests.note(arrived, receivedMs, method, hit.spec.path, path, query, headers, raw)
    : undefined
  if (handle !== undefined) trace?.onNote?.(handle)
  // Resolved before holds/router.run using any arrival ordinal reserved at
  // header ingress so seeded jitter follows HTTP arrival order even when a
  // slow upload or a pass-through hold completes after a later request.
  const deliveryInstall = watched?.profile.currentInstallationId() ?? 0
  let delivery = rt.hasActiveProfile()
    ? watched?.profile.resolve(
        method,
        hit.spec.path,
        path,
        query,
        trace?.reservedProfile?.run === run && trace.reservedProfile.tenant === tenant
          ? trace.reservedProfile.slot
          : undefined,
      )
    : undefined
  // Ahead of the faults, so a test that changed the world while it held a
  // request can still arm the answer that request meets. If the client closes
  // while held, the record settles as source 'hold', outcome 'closed'; if the
  // hold is later released with null, the handler still runs while the settled
  // record remains immutable.
  const held = watched?.holds.take(method, hit.spec.path, path, query) ?? null
  if (held !== null) {
    handle?.setSource('hold')
    const how = await held
    if (how === undefined) return null
    if (how !== null) return how
  }
  // Ahead of the run's queue and of the handler: a faulted request touches
  // no row, so it neither waits behind a write nor holds one up while it
  // hangs, and a write route faulted with a 5xx has provably not applied.
  // The request's own method, not the route's: a HEAD answered by a GET
  // route must not spend a plan armed for the GET.
  const fault = watched?.faults.take(method, hit.spec.path, path, query) ?? null
  if (fault !== null) {
    handle?.setSource('fault')
    // Unreferenced, so a hang still pending when the server closes does not
    // keep the process alive past its own teardown.
    if (fault.delayMs > 0) await delay(fault.delayMs, undefined, { ref: false })
    return fault.reply
  }
  let ranHandler = false
  const work = (): Promise<Reply> | Reply => {
    const runState = rt.state(run)
    const refuse = rt.sim.unknownTenant
    if (refuse !== undefined && tenantKind !== 'none' && !runState.isSeeded(tenant)) {
      handle?.setSource('engine')
      return refuse(tenant)
    }
    ranHandler = true
    handle?.setSource('handler')
    const liveProfile = runState.peek(tenant)?.profile
    if (
      delivery !== undefined &&
      (liveProfile === undefined ||
        liveProfile !== watched?.profile ||
        liveProfile.currentInstallationId() !== deliveryInstall)
    ) {
      delivery = undefined
    }
    const st = runState.of(tenant)
    const ctx: Ctx = {
      params: hit.params,
      query: url.searchParams,
      body: raw,
      run,
      tenant,
      runPrefix: pathRun === undefined ? '' : `/${RUN_PREFIX}/${pathRun}`,
      get sql() {
        return rt.pool.sql(run)
      },
      clock: st.clock,
      minter: st.minter,
      headers,
      url,
      json: () => parseBody(raw),
    }
    return hit.spec.handler(ctx)
  }
  const reply = await router.run(run, hit.spec.write, work)
  if (ranHandler && delivery !== undefined && trace !== undefined) trace.delivery = delivery
  return reply
}

export function createHttpServer(rt: Runtime): Server {
  const { service, maxBodyBytes } = rt.sim.config
  const router = rt.router
  let arrivals = 0
  let pendingRequestStarts = 0
  const isCaptureStartPath = (pathname: string): boolean => {
    if (!pathname.endsWith(REQUESTS_PATH)) return false
    try {
      return splitRunPath(pathname).path === REQUESTS_PATH
    } catch {
      return false
    }
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const arrived = arrivals++
    const host = req.headers.host ?? '127.0.0.1'
    const url = new URL(req.url ?? '/', `http://${host}`)
    const method = (req.method ?? 'GET').toUpperCase()
    const isStartRequests = method === 'POST' && isCaptureStartPath(url.pathname)
    let releaseStart: (() => void) | undefined
    if (isStartRequests) {
      pendingRequestStarts += 1
      let released = false
      releaseStart = (): void => {
        if (released) return
        released = true
        pendingRequestStarts -= 1
      }
    }
    const receivedMs = rt.hasActiveRequests() || pendingRequestStarts > 0 ? performance.now() : 0
    const limit = method === 'POST' && LOAD_PATH.test(url.pathname) ? SNAPSHOT_BYTES : maxBodyBytes
    let reservedProfile: ReservedProfileArrival | undefined
    if (rt.hasActiveProfile() && req.headers[SETUP_HEADER] === undefined) {
      try {
        const split = splitRunPath(url.pathname)
        if (!isControlRequest(method, split.path)) {
          const ingressUrl = new URL(url.href)
          ingressUrl.pathname = split.path
          const ingressHeaders = req.headers as Headers
          const bodyCanSupplyToken =
            rt.sim.requestToken !== undefined &&
            !requestHasNoBody(ingressHeaders) &&
            rt.sim.requestTokenReadsBody?.(ingressHeaders, ingressUrl) !== false
          if (
            !bodyCanSupplyToken ||
            !identityNeedsRequestToken(rt.sim.config, ingressHeaders, ingressUrl, split.run)
          ) {
            const token = bodyCanSupplyToken
              ? undefined
              : rt.sim.requestToken?.(ingressHeaders, ingressUrl, EMPTY_BUFFER)
            const identity = resolveIdentity(
              rt.sim.config,
              ingressHeaders,
              ingressUrl,
              split.run,
              token,
            )
            const watched = rt.peekState(identity.run)?.peek(identity.tenant)
            if (watched?.profile.isActive()) {
              const hit = router.match(method, split.path)
              if (hit !== null) {
                const slot = watched.profile.reserve(
                  method,
                  hit.spec.path,
                  split.path,
                  ingressUrl.search.slice(1),
                )
                if (slot !== undefined) {
                  reservedProfile = { run: identity.run, tenant: identity.tenant, slot }
                }
              }
            }
          }
        }
      } catch {
        // Malformed run/tenant paths will be answered with 400 in answer().
      }
    }
    const chunks: Buffer[] = []
    let size = 0
    let refused = false
    let bodyEnded = false
    if (releaseStart !== undefined) {
      req.once('close', () => {
        if (!bodyEnded) releaseStart()
      })
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        // Stop buffering, but let the request drain and answer from `end`.
        // Destroying the socket in the same tick as the write means the peer
        // reads ECONNRESET instead of the 413, so an over-large body looked
        // like a crashed server rather than a refused request.
        refused = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      bodyEnded = true
      const socket = req.socket
      if (refused) {
        releaseStart?.()
        send(res, socket, { status: 413, body: { error: 'body_too_large', limit } }, false)
        return
      }
      const head = method === 'HEAD'
      const raw = Buffer.concat(chunks)
      const activeProfile = rt.hasActiveProfile() || reservedProfile !== undefined
      const activeRequests = rt.hasActiveRequests()
      if (!activeProfile && !activeRequests) {
        const fast = answer(rt, router, method, url, req.headers as Headers, raw, arrived, 0)
          .then((reply) => deliver(res, socket, reply, head))
          .catch((err: unknown) => {
            if (res.headersSent) {
              const message = err instanceof Error ? err.message : String(err)
              process.stderr.write(`${service} sim: deliver: ${message}\n`)
              if (!res.destroyed) res.destroy()
              return
            }
            deliver(res, socket, envelope(service, err), head)
          })
        if (releaseStart !== undefined) void fast.finally(releaseStart)
        return
      }
      let unwatchClose: (() => void) | undefined
      const trace: RequestTrace = {
        ...(reservedProfile === undefined ? {} : { reservedProfile }),
        ...(activeRequests
          ? {
              onNote(noted: RequestHandle) {
                trace.handle = noted
                if (isDisconnected(res, socket)) {
                  noted.finish('closed')
                  return
                }
                // Watch `res` `finish` + `close` and the underlying `req.socket`:
                // settling on `finish` keeps buffered/pipelined responses pending
                // until transmission actually completes, and watching `req.socket`
                // ensures queued pipelined responses in Node 24.12.0 still settle
                // as `closed` when the client disconnects while an earlier reply
                // owns the socket. Always detach all listeners once settled.
                const onFinish = (): void => {
                  unwatchClose?.()
                  noted.finish('finished')
                }
                const onClose = (): void => {
                  unwatchClose?.()
                  noted.finish('closed')
                }
                const unwatchSocket = watchSocketClose(socket, onClose)
                unwatchClose = (): void => {
                  res.off('finish', onFinish)
                  res.off('close', onClose)
                  unwatchSocket()
                  unwatchClose = undefined
                }
                res.once('finish', onFinish)
                res.once('close', onClose)
              },
            }
          : {}),
      }
      const settled = answer(
        rt,
        router,
        method,
        url,
        req.headers as Headers,
        raw,
        arrived,
        receivedMs,
        trace,
      )
        .then((reply) => deliver(res, socket, reply, head, trace.delivery, trace.handle))
        .catch((err: unknown) => {
          if (res.headersSent) {
            const message = err instanceof Error ? err.message : String(err)
            process.stderr.write(`${service} sim: deliver: ${message}\n`)
            if (!res.destroyed) res.destroy()
            trace.handle?.finish('closed')
            return
          }
          return deliver(res, socket, envelope(service, err), head, undefined, trace.handle)
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err)
          process.stderr.write(`${service} sim: deliver: ${message}\n`)
          if (!res.destroyed) res.destroy()
          trace.handle?.finish('closed')
        })
      if (activeRequests || releaseStart !== undefined) {
        void settled.finally(() => {
          if (res.writableFinished) {
            unwatchClose?.()
            trace.handle?.finish('finished')
          } else if (!res.writableEnded || isDisconnected(res, socket)) {
            unwatchClose?.()
            trace.handle?.finish('closed')
          }
          releaseStart?.()
        })
      }
    })
  })
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS
  return server
}
