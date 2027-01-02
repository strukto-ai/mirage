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

import { MemoryBudget, runWithMemory } from '@struktoai/mirage-core/io/memory'
import { networkRule, runWithNetwork } from '@struktoai/mirage-core/io/network'
import { MontyExecution } from '@struktoai/mirage-core/runtime/python/monty/execution'
import { MontyRuntime } from '@struktoai/mirage-core/runtime/python/monty/runtime'
import { Limit, PathSpec } from '@struktoai/mirage-core/types'
import { DurableObject } from 'cloudflare:workers'
import {
  codeMode,
  ContainerRelay,
  createApp,
  D1SqlDriver,
  relayFetch,
  type RelayedContainer,
  type RelayNamespace,
  DurableObjectSqlDriver,
  MountMode,
  RAMVFS,
  RedisVFS,
  SqlVFS,
  SqlWorkspaceStateStore,
  Workspace,
  type D1DatabaseLike,
} from '../src/index.ts'
import { DurableObjectPagedSqlDriver } from '../src/paged/driver.ts'
import { buildVfs } from '../src/vfs/registry.ts'
import { knownProviders } from '@struktoai/mirage-core/machine/registry'
import { PipeServer } from '@struktoai/mirage-core/mount/sftp'
import type { SqlDriver } from '@struktoai/mirage-core/vfs/sql/types'

interface Env {
  readonly DB: D1DatabaseLike
  readonly SQL_OBJECTS: {
    idFromName(name: string): unknown
    get(id: unknown): { fetch(request: Request): Promise<Response> }
  }
  readonly RELAY: RelayNamespace
}

interface SqlRun {
  readonly lines: readonly string[]
  readonly on: 'd1' | 'object' | 'paged'
  readonly walkLimit?: number
  // The workspace's sessions, and on `object` its Durable Object.
  readonly id: string
  readonly maxMemory?: string
}

type CellCall =
  | { action: 'status' | 'release' | 'restart' | 'close' }
  | { command: string }
  | { code: string; live?: boolean }
  | { cell_id: string; yield_time_ms?: number; terminate?: boolean }

// The corpus opens as many sessions a workspace as it does on the server.
const app = createApp({ maxWorkspaces: 32, maxSessions: 16 })

interface Run {
  readonly lines: readonly string[]
  readonly maxMemory?: string
  readonly lineSeconds?: number
  // A redis server and key prefix to mount at /r, over Cloudflare's sockets,
  // its keys dropped after the lines when `clear` is set.
  readonly redis?: { readonly url: string; readonly keyPrefix: string; readonly clear?: boolean }
}

interface Follow {
  readonly url: string
  readonly allowed: readonly string[]
}

/** `follow.url` fetched as a mount's client fetches, under a workspace's rule. */
async function follow({ url, allowed }: Follow): Promise<Response> {
  const network = { allowed_domains: allowed }
  const ws = new Workspace({ '/': new RAMVFS() }, { network })
  try {
    const response = await runWithNetwork(networkRule(network), () => fetch(url))
    return Response.json({ status: response.status, body: await response.text() })
  } catch (e) {
    return Response.json({ error: String(e) })
  } finally {
    await ws.close()
  }
}

const decoder = new TextDecoder()
const encoder = new TextEncoder()

/** Stall stdout to keep each notification charged until the run ends. */
async function floodNotifications(): Promise<Response> {
  const engine = new MontyExecution()
  const runtime = new MontyRuntime()
  let messages = 0
  let calls = 0
  let error = ''
  const run = (code: string) =>
    runtime.interpret(
      engine,
      { code, args: [], stdin: null },
      {
        flags: {},
        stdin: null,
        cwd: PathSpec.fromStrPath('/'),
        runtime: {
          execAllowed: true,
          codeControl: () => {
            messages++
            return true
          },
          functions: { record: () => Promise.resolve(++calls) },
        },
      },
      () => new Promise<void>(() => undefined),
      (data) => {
        error += decoder.decode(data)
        return Promise.resolve()
      },
    )
  try {
    const result = await runWithMemory(new MemoryBudget(1 << 20, () => 0), () =>
      run(
        'for i in range(20):\n    try:\n        notify("x" * 100000)\n    except Exception:\n        pass\nawait record()',
      ),
    )
    const before = calls
    const next = await run('await record()')
    return Response.json({
      exit: result.exitCode,
      error,
      messages,
      before,
      next: next.exitCode,
      calls,
    })
  } finally {
    await engine.close()
  }
}

// One SFTP v3 packet: its length, type and body.
function packet(kind: number, ...parts: (number | string | Uint8Array)[]): Uint8Array {
  const bytes = parts.map((part) => {
    if (part instanceof Uint8Array) return part
    if (typeof part === 'number') {
      const out = new Uint8Array(4)
      new DataView(out.buffer).setUint32(0, part)
      return out
    }
    const text = encoder.encode(part)
    const out = new Uint8Array(4 + text.length)
    new DataView(out.buffer).setUint32(0, text.length)
    out.set(text, 4)
    return out
  })
  const size = bytes.reduce((sum, part) => sum + part.length, 1)
  const out = new Uint8Array(4 + size)
  new DataView(out.buffer).setUint32(0, size)
  out[4] = kind
  let at = 5
  for (const part of bytes) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** Read a file through the SFTP server as a machine's sshfs does: INIT, OPEN, READ. */
async function sftpRead(): Promise<Response> {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  await ws.vfs.write('/data/f.txt', 'served from the edge')
  await ws.session('agent')
  let feed: ReadableStreamDefaultController<Uint8Array> | null = null
  const reader = new ReadableStream<Uint8Array>({
    start(controller) {
      feed = controller
    },
  })
  let got = new Uint8Array()
  let wake = (): void => undefined
  const writer = {
    write(data: Uint8Array) {
      const next = new Uint8Array(got.length + data.length)
      next.set(got)
      next.set(data, got.length)
      got = next
      wake()
    },
    drain() {
      return Promise.resolve()
    },
    end() {
      return undefined
    },
  }
  const answer = async (): Promise<[number, Uint8Array]> => {
    const size = () => new DataView(got.buffer).getUint32(0)
    while (got.length < 4 || got.length < 4 + size()) {
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
    const body = got.slice(5, 4 + size())
    const kind = got[4] ?? 0
    got = got.slice(4 + size())
    return [kind, body]
  }
  const served = new PipeServer(ws.vfs, ws.getSession('agent')).serve(reader, writer)
  const send = (data: Uint8Array) => feed?.enqueue(data)
  const close = () => feed?.close()
  try {
    send(packet(1, 3))
    const kinds = [(await answer())[0]]
    send(packet(3, 1, '/data/f.txt', 1, 0))
    const [opened, handle] = await answer()
    kinds.push(opened)
    send(packet(5, 2, handle.slice(4), 0, 0, 100))
    const [read, data] = await answer()
    kinds.push(read)
    return Response.json({ kinds, data: decoder.decode(data.slice(8)) })
  } finally {
    close()
    await served
    await ws.close()
  }
}

// A workspace whose files and sessions live in `driver`, as a fresh one
// built for each request: what it answers comes from the database alone.
async function sqlLines(driver: SqlDriver, run: SqlRun): Promise<Response> {
  const vfs = new SqlVFS(driver)
  if (run.walkLimit !== undefined) vfs.walkLimit = run.walkLimit
  const ws = new Workspace(
    { '/s': vfs },
    {
      mode: MountMode.EXEC,
      workspaceId: run.id,
      maxMemory: run.maxMemory ?? 100 * 1024 * 1024,
      tools: {
        'ast-grep': { spec: 'ast-grep' },
        'sg-large': { spec: 'ast-grep', config: { max_memory: '32MB' } },
      },
      commandLimits: { 'ast-grep run': new Limit({ walkLimit: 1 }) },
      store: new SqlWorkspaceStateStore(driver, { scope: run.id }),
      ownsStore: true,
    },
  )
  try {
    const results = []
    for (const line of run.lines) {
      const result = await ws.shell(line)
      results.push({
        exit: result.exitCode,
        stdout: decoder.decode(result.stdout),
        stderr: decoder.decode(result.stderr),
      })
    }
    return Response.json(results)
  } finally {
    await ws.close()
  }
}

/**
 * A SQLite-backed Durable Object whose workspace lives in its own storage:
 * in the storage's own tables, or on `paged` in a database inside it. SQL
 * requests reopen the workspace each time. Code Mode keeps the workspace
 * alive across requests so an agent can collect or cancel its cells.
 */
export class SqlObject extends DurableObject<Env> {
  private workspace?: Workspace
  private release: (() => void) | undefined
  private readonly progress = new Map<string, string[]>()

  /** One live workspace per object. Only its SQL state survives an object restart. */
  private openWorkspace(): Workspace {
    const driver = new DurableObjectSqlDriver(this.ctx.storage)
    const monty = new MontyRuntime()
    monty.externalLookup = {
      blocked: () =>
        new Promise<null>((resolve) => {
          this.release = () => {
            resolve(null)
          }
        }),
    }
    return new Workspace(
      { '/s': new SqlVFS(driver) },
      {
        mode: MountMode.EXEC,
        machines: [monty],
        workspaceId: 'code',
        store: new SqlWorkspaceStateStore(driver, { leaseSeconds: null }),
        ownsStore: true,
        daemonId: this.ctx.id.toString(),
      },
    )
  }

  private async cell(sessionId: string, call: CellCall): Promise<Response> {
    const ws = (this.workspace ??= this.openWorkspace())
    if ('action' in call) {
      if (call.action === 'restart') this.ctx.abort('restart test object')
      if (call.action === 'release') {
        this.release?.()
        this.release = undefined
      }
      if (call.action === 'close') {
        await ws.closeSession(sessionId)
        this.progress.delete(sessionId)
      }
      return Response.json({
        blocked: !!this.release,
        progress: this.progress.get(sessionId) ?? [],
      })
    }
    const session = await ws.session(sessionId)
    if ('command' in call) {
      const result = await session.shell(call.command)
      return Response.json({ exit: result.exitCode, stdout: decoder.decode(result.stdout) })
    }
    if ('code' in call && call.live) {
      const messages: string[] = []
      this.progress.set(sessionId, messages)
      return Response.json(
        await session.tools.codeExecute('monty', call.code, {
          notify: (message) => messages.push(message),
        }),
      )
    }
    const code = codeMode(session)
    return Response.json(
      await ('code' in call ? code.execute({ code: call.code }) : code.wait.execute(call)),
    )
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/cells/')) {
      const call = (await request.json()) as CellCall
      return this.cell(url.searchParams.get('session') ?? 'agent', call)
    }
    const run = (await request.json()) as SqlRun
    const { sql } = this.ctx.storage
    const driver =
      run.on === 'paged'
        ? await DurableObjectPagedSqlDriver.open(this.ctx.storage)
        : new DurableObjectSqlDriver(this.ctx.storage)
    let answer: Response
    try {
      answer = await sqlLines(driver, run)
    } finally {
      await driver.close()
    }
    answer.headers.set('x-stored-bytes', String(sql.databaseSize))
    const spools = sql.exec("SELECT name FROM sqlite_master WHERE name GLOB 'mirage_spool_*'")
    answer.headers.set('x-spools', String(spools.toArray().length))
    return answer
  }
}

interface BucketLine {
  readonly endpoint: string
  readonly line: string
}

/** A line over a bucket, and how long each timer still set once it is done would run. */
async function bucketLine(call: BucketLine): Promise<Response> {
  const { setTimeout: set, clearTimeout: clear } = globalThis
  const live = new Map<unknown, number | undefined>()
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id: unknown = set(() => {
      live.delete(id)
      fn(...args)
    }, ms)
    live.set(id, ms)
    return id
  }) as typeof setTimeout
  globalThis.clearTimeout = ((id?: number) => {
    live.delete(id)
    clear(id)
  }) as typeof clearTimeout
  const vfs = await buildVfs('r2', {
    bucket: 'b',
    endpoint: call.endpoint,
    access_key_id: 'key',
    secret_access_key: 'secret',
    force_path_style: true,
    timeout: 1,
  })
  const ws = new Workspace({ '/b': vfs }, { mode: MountMode.EXEC })
  try {
    const result = await ws.shell(call.line)
    await ws.close()
    await new Promise((resolve) => set(resolve, 0))
    return Response.json({
      exit: result.exitCode,
      stdout: decoder.decode(result.stdout),
      stderr: decoder.decode(result.stderr),
      timers: [...live.values()],
    })
  } finally {
    globalThis.setTimeout = set
    globalThis.clearTimeout = clear
  }
}

/**
 * A container that echoes: each exec copies its stdin to stdout, writes its
 * argv to stderr and exits 7.
 */
function echoContainer(): RelayedContainer {
  let running = false
  return {
    get running() {
      return running
    },
    start() {
      running = true
    },
    exec(cmd) {
      if (!running) return Promise.reject(new Error('the container is not running'))
      const io = new TransformStream<Uint8Array, Uint8Array>()
      const err = new TransformStream<Uint8Array, Uint8Array>()
      const errors = err.writable.getWriter()
      const exitCode = (async () => {
        await errors.write(new TextEncoder().encode(cmd.join(' ')))
        await errors.close()
        return 7
      })()
      return Promise.resolve({
        stdin: io.writable,
        stdout: io.readable,
        stderr: err.readable,
        exitCode,
        kill: () => undefined,
      })
    },
    monitor: () => new Promise<void>(() => undefined),
  }
}

/**
 * Whether adding a remote Monty to a built workspace is refused for Workers:
 * `refused`, `added`, or `failed` for any other error.
 */
async function addRemoteMonty(): Promise<Response> {
  const ws = new Workspace({ '/': new RAMVFS() })
  try {
    ws.addMachine('py', { provider: 'remote', runtime: 'monty', url: 'https://m' })
    return new Response('added')
  } catch (err) {
    const refused =
      err instanceof Error &&
      err.message.startsWith("provider 'remote' does not run on Cloudflare Workers")
    return new Response(refused ? 'refused' : 'failed')
  } finally {
    await ws.close()
  }
}

/** A relay over the echoing container, as a user's Durable Object would bind a real one. */
export class EchoRelay extends ContainerRelay<Env> {
  constructor(_state: unknown, env: Env) {
    super({ container: echoContainer() }, env)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname.startsWith('/relay/')) return relayFetch(request, env.RELAY)
    if (pathname === '/follow') return follow((await request.json()) as Follow)
    if (pathname === '/bucket') return bucketLine((await request.json()) as BucketLine)
    if (pathname === '/sftp') return sftpRead()
    if (pathname === '/machines') return Response.json(knownProviders())
    if (pathname === '/flood-notifications') return floodNotifications()
    if (pathname === '/add-machine') return addRemoteMonty()
    if (pathname.startsWith('/cells/')) {
      const stub = env.SQL_OBJECTS.get(env.SQL_OBJECTS.idFromName(pathname))
      try {
        return await stub.fetch(request)
      } catch (error) {
        if (error instanceof Error && error.message.includes('restart test object'))
          return Response.json({ restarted: true })
        throw error
      }
    }
    if (pathname === '/sql') {
      const run = (await request.clone().json()) as SqlRun
      if (run.on === 'd1') return sqlLines(new D1SqlDriver(env.DB), run)
      return env.SQL_OBJECTS.get(env.SQL_OBJECTS.idFromName(run.id)).fetch(request)
    }
    if (pathname !== '/run') return app.fetch(request)
    const run = (await request.json()) as Run
    const redis = run.redis !== undefined ? new RedisVFS(run.redis) : null
    const ws = new Workspace(
      {
        '/data': new RAMVFS(),
        '/tmp': new RAMVFS(),
        ...(redis !== null ? { '/r': redis } : {}),
      },
      {
        mode: MountMode.EXEC,
        machines: { py: { provider: 'in_process', runtime: 'monty' } },
        ...(run.maxMemory !== undefined ? { maxMemory: run.maxMemory } : {}),
        ...(run.lineSeconds !== undefined
          ? { commandLimits: { '@line': new Limit({ timeoutSeconds: run.lineSeconds }) } }
          : {}),
      },
    )
    try {
      const results = []
      for (const line of run.lines) {
        const result = await ws.shell(line)
        results.push({
          exit: result.exitCode,
          stdout: decoder.decode(result.stdout),
          stderr: decoder.decode(result.stderr),
        })
      }
      if (run.redis?.clear === true) await redis?.store.clear()
      return Response.json(results)
    } finally {
      await ws.close()
    }
  },
}
