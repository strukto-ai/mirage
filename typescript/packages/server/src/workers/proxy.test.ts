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

import { existsSync } from 'node:fs'
import { request } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp, type MirageApp } from '../app.ts'
import { ENV_WORKER_TOKEN } from '../env.ts'
import type { RateLimit } from '../rate_limit.ts'
import { WorkerConnections } from './connections.ts'
import { WorkerPool } from './pool.ts'
import { buildWorkerProxy, type WorkerProxy } from './proxy.ts'
import { WorkerType } from './types.ts'

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'daemon.ts')
const CONFIG = { mounts: { '/data': { vfs: 'ram', mode: 'write' } } }

/** Two servers on the pool's sockets, in this process, behind the proxy. */
interface Daemon {
  proxy: WorkerProxy
  pool: WorkerPool
  apps: MirageApp[]
  url: string
  exited: () => number
  /** The state root the servers share, as a daemon's workers do. */
  root: string
}

async function daemon(
  maxWorkspaces: number | null = null,
  rateLimits: readonly RateLimit[] = [],
): Promise<Daemon> {
  const pool = new WorkerPool({
    count: 2,
    type: WorkerType.Process,
    entry: ENTRY,
    execArgv: [],
    env: {},
    host: 'localhost',
    gracefulTimeout: 0,
  })
  vi.stubEnv(ENV_WORKER_TOKEN, pool.token)
  const root = await mkdtemp(join(tmpdir(), 'mir-proxy-'))
  const apps = pool.workers.map(() =>
    buildApp({ stateRoot: root, maxWorkspaces: Number.MAX_SAFE_INTEGER, rateLimits }),
  )
  await Promise.all(
    apps.map((app, i) => {
      const socket = pool.workers[i]?.socket
      if (!socket) throw new Error('missing worker socket')
      app.registry.workerConnections = new WorkerConnections(socket)
      return app.listen({ path: socket })
    }),
  )
  let exits = 0
  const proxy = buildWorkerProxy({
    pool,
    maxWorkspaces,
    proxies: [],
    allowedHosts: ['localhost', '127.0.0.1'],
    idleGraceSeconds: 60,
    exit: () => {
      exits += 1
    },
  })
  await proxy.listen(0, '127.0.0.1')
  const { port } = proxy.server.address() as AddressInfo
  return {
    proxy,
    pool,
    apps,
    url: `http://127.0.0.1:${String(port)}`,
    exited: () => exits,
    root,
  }
}

async function call(
  url: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(url, {
    method,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  })
  const text = await res.text()
  return { status: res.status, json: text === '' ? null : (JSON.parse(text) as unknown) }
}

/** A request with its own Host, which fetch cannot send. */
function withHost(
  url: string,
  method: string,
  path: string,
  host: string,
  body?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const { port } = new URL(url)
    const req = request({
      port,
      method,
      path,
      headers: { host, 'content-type': 'application/json' },
    })
    req.once('response', (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.once('error', reject)
    req.end(body)
  })
}

/** Where the next new workspaces go: worker 0 or worker 1, in order. */
function placeOn(...indexes: number[]): void {
  const spy = vi.spyOn(Math, 'random')
  for (const index of indexes) spy.mockReturnValueOnce(index === 0 ? 0 : 0.99)
}

const ids = (d: Daemon): string[][] => d.apps.map((app) => app.registry.list().map((e) => e.id))

describe('WorkerProxy', () => {
  let d: Daemon

  beforeEach(() => {
    vi.stubEnv('MIRAGE_HOME', process.env.HOME ?? tmpdir())
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await d.proxy.close()
    await Promise.all(d.apps.map((app) => app.close()))
    await rm(d.root, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  it('reserves accounts across workers in both orders and releases on failure', async () => {
    d = await daemon()
    const first = d.apps[0]?.registry
    const second = d.apps[1]?.registry
    if (!first || !second) throw new Error('expected two workers')
    await second.changingConnections(['work'], async () => {
      expect(await call(`${d.url}/v1/connections/work?force=true`, 'DELETE')).toMatchObject({
        status: 409,
        json: { error: { message: 'connection change in progress' } },
      })
    })
    await first.changingConnections(
      ['work'],
      () =>
        second.changingConnections(['other'], async () => {
          await expect(
            second.changingConnections(['work'], () => Promise.resolve()),
          ).rejects.toThrow('connection change in progress')
        }),
      true,
    )
    await second.changingConnections(
      ['work'],
      async () => {
        expect(await second.connectionUsage(null)).toEqual(new Map())
      },
      true,
    )
  })

  it('puts each new workspace on a worker at random, and lists them all', async () => {
    d = await daemon()
    placeOn(1, 0, 1)
    for (const id of ['a', 'b', 'c']) {
      expect((await call(`${d.url}/v1/workspaces`, 'POST', { id, config: CONFIG })).status).toBe(
        201,
      )
    }
    expect(ids(d)).toEqual([['b'], ['a', 'c']])
    const listed = (
      (await call(`${d.url}/v1/workspaces`, 'GET')).json as { items: { id: string }[] }
    ).items
    expect(listed.map((w) => w.id)).toEqual(['a', 'b', 'c'])
    expect((await call(`${d.url}/v1/health`, 'GET')).json).toMatchObject({
      workspaces: 3,
      workers: 2,
    })
  })

  it("sends a workspace's requests to its worker", async () => {
    d = await daemon()
    placeOn(0, 1)
    await call(`${d.url}/v1/workspaces`, 'POST', { id: 'a', config: CONFIG })
    await call(`${d.url}/v1/workspaces`, 'POST', { id: 'b', config: CONFIG })
    const ran = await call(`${d.url}/v1/workspaces/b/shell`, 'POST', {
      command: 'echo hi > /data/x; cat /data/x',
    })
    expect(ran.json).toMatchObject({ exit_code: 0, stdout: 'hi\n' })
    const missing = await call(`${d.url}/v1/workspaces/nope/shell`, 'POST', { command: 'true' })
    expect(missing.status).toBe(404)
  })

  it('sends a create under a held id, or its config workspace_id, to its worker', async () => {
    d = await daemon()
    placeOn(0, 1)
    await call(`${d.url}/v1/workspaces`, 'POST', { id: 'a', config: CONFIG })
    await call(`${d.url}/v1/workspaces`, 'POST', { config: { ...CONFIG, workspace_id: 'n' } })
    expect(ids(d)).toEqual([['a'], ['n']])
    expect((await call(`${d.url}/v1/workspaces`, 'POST', { id: 'a', config: CONFIG })).status).toBe(
      200,
    )
    const again = { config: { ...CONFIG, workspace_id: 'n' } }
    expect((await call(`${d.url}/v1/workspaces`, 'POST', again)).status).toBe(200)
    const other = { mounts: { '/other': { vfs: 'ram', mode: 'write' } } }
    expect((await call(`${d.url}/v1/workspaces`, 'POST', { id: 'a', config: other })).status).toBe(
      409,
    )
    expect(ids(d)).toEqual([['a'], ['n']])
    expect((await call(`${d.url}/v1/workspaces/n/clone`, 'POST', { id: 'n2' })).status).toBe(201)
    expect(ids(d)[1]).toContain('n2')
    expect((await call(`${d.url}/v1/workspaces/n/clone`, 'POST', { id: 'a' })).status).toBe(409)
    const building = d.pool.workers[0]
    if (building === undefined) throw new Error('no worker 0')
    const settle = d.pool.claim('x', building)
    expect((await call(`${d.url}/v1/workspaces/n/clone`, 'POST', { id: 'x' })).status).toBe(409)
    const overlap = d.pool.claim('x', building)
    settle()
    settle()
    expect(d.pool.building('x')).toBe(building)
    overlap()
    expect(d.pool.building('x')).toBeUndefined()
    expect((await call(`${d.url}/v1/workspaces/n/stop`, 'POST')).status).toBe(200)
    expect((await call(`${d.url}/v1/workspaces/a/clone`, 'POST', { id: 'n' })).status).toBe(409)
    expect((await call(`${d.url}/v1/workspaces`, 'POST', { id: 'n', config: CONFIG })).status).toBe(
      201,
    )
    expect(ids(d)[1]).toContain('n')
  })

  it('sends a start to the worker that held the id', async () => {
    d = await daemon()
    placeOn(1)
    expect((await call(`${d.url}/v1/workspaces`, 'POST', { id: 'n', config: CONFIG })).status).toBe(
      201,
    )
    expect((await call(`${d.url}/v1/workspaces/n/stop`, 'POST')).status).toBe(200)
    expect((await call(`${d.url}/v1/health`, 'GET')).json).toMatchObject({ workspaces: 0 })
    expect((await call(`${d.url}/v1/workspaces/n/start`, 'POST', {})).status).toBe(200)
    expect(ids(d)).toEqual([[], ['n']])
    expect((await call(`${d.url}/v1/health`, 'GET')).json).toMatchObject({ workspaces: 1 })
  })

  it('sends creates of one id racing each other to one worker', async () => {
    d = await daemon()
    placeOn(0, 1)
    const both = await Promise.all([
      call(`${d.url}/v1/workspaces`, 'POST', { id: 'same', config: CONFIG }),
      call(`${d.url}/v1/workspaces`, 'POST', { id: 'same', config: CONFIG }),
    ])
    expect(both.map((r) => r.status).sort()).toEqual([200, 201])
    expect(ids(d).flat()).toEqual(['same'])
  })

  it('holds max_workspaces across workers, and lets a retry of a live id through', async () => {
    d = await daemon(2)
    const racing = await Promise.all(
      ['a', 'b', 'c'].map((id) => call(`${d.url}/v1/workspaces`, 'POST', { id, config: CONFIG })),
    )
    expect(racing.map((r) => r.status).sort()).toEqual([201, 201, 503])
    const live = ((await call(`${d.url}/v1/workspaces`, 'GET')).json as { items: { id: string }[] })
      .items
    const [kept, other] = live.map((w) => w.id)
    const retry = await call(`${d.url}/v1/workspaces`, 'POST', { id: kept, config: CONFIG })
    expect(retry.status).toBe(200)
    expect((await call(`${d.url}/v1/daemon/ready`, 'GET')).json).toEqual({ status: 'full' })
    expect((await call(`${d.url}/v1/workspaces/${String(kept)}`, 'DELETE')).status).toBe(204)
    expect((await call(`${d.url}/v1/workspaces/${String(other)}/stop`, 'POST')).status).toBe(200)
    expect((await call(`${d.url}/v1/health`, 'GET')).json).toMatchObject({ workspaces: 0 })
    expect((await call(`${d.url}/v1/daemon/ready`, 'GET')).json).toEqual({ status: 'ready' })
  })

  it('refuses a caller the worker refuses, and holds no slot while a body uploads', async () => {
    d = await daemon(1)
    const { port } = d.proxy.server.address() as AddressInfo
    const open = (host: string): Promise<number> & { finish: () => void } => {
      const req = request({
        port,
        method: 'POST',
        path: '/v1/workspaces',
        headers: { host, 'content-type': 'application/json' },
      })
      const done = new Promise<number>((resolve, reject) => {
        req.once('response', (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        req.once('error', reject)
      })
      req.write('{"id": "slow", ')
      return Object.assign(done, {
        finish: () => req.end(`"config": ${JSON.stringify(CONFIG)}}`),
      })
    }
    const refused = open('evil.example')
    expect(await refused).toBe(403)
    const slow = open('localhost')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect((await call(`${d.url}/v1/workspaces`, 'POST', { id: 'a', config: CONFIG })).status).toBe(
      201,
    )
    slow.finish()
    expect(await slow).toBe(503)
    expect(ids(d).flat()).toEqual(['a'])
    expect(await withHost(d.url, 'GET', '/v1/health', 'evil.example')).toBe(403)
    expect(await withHost(d.url, 'GET', '/v1/daemon/ready', 'evil.example')).toBe(403)
    expect(await withHost(d.url, 'GET', '/v1/workspaces/%E0', 'localhost')).toBe(400)
    const explained = await call(`${d.url}/v1/workspaces?explain=true`, 'POST', {
      id: 'b',
      config: CONFIG,
    })
    expect(explained.status).toBe(200)
    expect(ids(d).flat()).toEqual(['a'])
  })

  it('counts a request once against the rate limits, after its caller check', async () => {
    d = await daemon(null, [{ key: 'ip', rate: '2/minute' }])
    placeOn(0)
    expect((await call(`${d.url}/v1/workspaces`, 'POST', { id: 'a', config: CONFIG })).status).toBe(
      201,
    )
    expect((await call(`${d.url}/v1/workspaces/a`, 'GET')).status).toBe(200)
    expect((await call(`${d.url}/v1/workspaces/a`, 'GET')).status).toBe(429)
    // A client that learned the token still counts.
    const forged = await fetch(`${d.url}/v1/workspaces/a`, {
      headers: { 'x-mirage-counted': d.pool.token },
    })
    expect(forged.status).toBe(429)
  })

  it("counts a clone against its source's workspace limit", async () => {
    d = await daemon(null, [{ key: 'workspace', rate: '1/minute' }])
    await call(`${d.url}/v1/workspaces`, 'POST', { id: 'a', config: CONFIG })
    expect((await call(`${d.url}/v1/workspaces/a/clone`, 'POST', { id: 'b' })).status).toBe(201)
    expect((await call(`${d.url}/v1/workspaces/a/clone`, 'POST', { id: 'c' })).status).toBe(429)
  })

  it('reads a multipart load up to its request part, and routes what it loads', async () => {
    d = await daemon()
    placeOn(0, 1)
    await call(`${d.url}/v1/workspaces`, 'POST', { id: 'a', config: CONFIG })
    await call(`${d.url}/v1/workspaces/a/shell`, 'POST', { command: 'echo kept > /data/x' })
    const tar = await (await fetch(`${d.url}/v1/workspaces/a/snapshot`)).arrayBuffer()
    const form = new FormData()
    form.append('request', JSON.stringify({ id: 'r' }))
    form.append('snapshot', new Blob([tar]), 'snapshot.tar')
    const loaded = await fetch(`${d.url}/v1/workspaces/load`, { method: 'POST', body: form })
    expect(loaded.status).toBe(201)
    expect(ids(d)[1]).toContain('r')
    const read = await call(`${d.url}/v1/workspaces/r/shell`, 'POST', { command: 'cat /data/x' })
    expect(read.json).toMatchObject({ stdout: 'kept\n' })
    const late = new FormData()
    late.append('snapshot', new Blob([new Uint8Array(2 * 1024 * 1024)]), 'snapshot.tar')
    late.append('request', JSON.stringify({ id: 'a' }))
    const lost = await fetch(`${d.url}/v1/workspaces/load`, { method: 'POST', body: late })
    expect(lost.status).toBe(413)
    const preamble = Buffer.concat([
      Buffer.alloc(2 * 1024 * 1024, 'x'),
      Buffer.from(
        '\r\n--b\r\nContent-Disposition: form-data; name="request"\r\n\r\n{}\r\n--b--\r\n',
      ),
    ])
    const before = await fetch(`${d.url}/v1/workspaces/load`, {
      method: 'POST',
      body: preamble,
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
    })
    expect(before.status).toBe(413)
    const twice = new FormData()
    twice.append('request', '{"id": ')
    twice.append('request', '"a"}')
    twice.append('snapshot', new Blob([tar]), 'snapshot.tar')
    const split = await fetch(`${d.url}/v1/workspaces/load`, { method: 'POST', body: twice })
    expect(split.status).toBe(400)
    expect(ids(d)).toEqual([['a'], ['r']])
  })

  it('stops the daemon on a shutdown its worker lets through', async () => {
    d = await daemon()
    const res = await call(`${d.url}/v1/daemon/shutdown`, 'POST')
    expect(res.json).toMatchObject({ status: 'shutting_down', pid: process.pid })
    expect(d.exited()).toBe(1)
  })
})

// Observe the actual daemon at its Node boundary, before any static imports.
// The nested diff runs in another worker and must inherit the core module too.
function observeThread(home: string): string {
  const script = `
    import { appendFileSync } from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import threads, { workerData } from 'node:worker_threads'
    const record = (name) => appendFileSync(${JSON.stringify(join(home, 'modules'))}, name + '\\n')
    const hasCore = data => data?.mirageWasm?.mirage_rs?.module instanceof WebAssembly.Module
    if (workerData?.socket === process.env.MIRAGE_WORKER_SOCKET && hasCore(workerData) &&
        workerData.mirageWasm.mirage_shell?.module instanceof WebAssembly.Module) record('server')
    threads.Worker = class extends threads.Worker {
      constructor(url, options) {
        super(url, options)
        if (options.workerData?.mirageWasm?.role === 'diff' && hasCore(options.workerData)) record('diff')
      }
    }
    syncBuiltinESMExports()
  `
  return `data:text/javascript,${encodeURIComponent(script)}`
}

describe.each([WorkerType.Process, WorkerType.Thread])('%s workers', (type) => {
  it('serve, lose their workspaces when one stops, and leave nothing behind', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mir-workers-'))
    const pool = new WorkerPool({
      count: 2,
      type,
      entry: ENTRY,
      execArgv: [
        '--experimental-transform-types',
        '--no-warnings',
        ...(type === WorkerType.Thread ? ['--import', observeThread(home)] : []),
      ],
      env: { ...process.env, MIRAGE_HOME: home },
      host: 'localhost',
      gracefulTimeout: 0,
    })
    await pool.start()
    const proxy = buildWorkerProxy({
      pool,
      maxWorkspaces: null,
      proxies: [],
      allowedHosts: ['localhost', '127.0.0.1'],
      idleGraceSeconds: 60,
      exit: () => undefined,
    })
    try {
      await proxy.listen(0, '127.0.0.1')
      const url = `http://127.0.0.1:${String((proxy.server.address() as AddressInfo).port)}`
      placeOn(0, 1)
      await call(`${url}/v1/workspaces`, 'POST', { id: 'a', config: CONFIG })
      await call(`${url}/v1/workspaces`, 'POST', { id: 'b', config: CONFIG })
      const ran = await call(`${url}/v1/workspaces/b/shell`, 'POST', { command: 'echo hi' })
      expect(ran.json).toMatchObject({ stdout: 'hi\n' })
      if (type === WorkerType.Thread) {
        const result = await call(`${url}/v1/workspaces/b/shell`, 'POST', {
          command: 'echo x > /data/a && echo x > /data/b && diff /data/a /data/b && echo equal',
        })
        expect(result.json).toMatchObject({ stdout: 'equal\n' })
        expect((await readFile(join(home, 'modules'), 'utf8')).trim().split('\n')).toEqual([
          'server',
          'server',
          'diff',
        ])
      }
      const accounts = `${url}/v1/connections`
      const saved = await call(accounts, 'POST', {
        name: 'work',
        type: 'github',
        fields: { token: 'example-token' },
      })
      expect(saved.status).toBe(201)
      const gh = { source: { cli: 'gh' }, connection: 'work' }
      const added = await call(`${url}/v1/workspaces/b/tools`, 'POST', { tools: { gh } })
      expect(added.status).toBe(204)
      expect((await call(`${accounts}/work`, 'GET')).json).toMatchObject({ workspaces: ['b'] })
      expect((await call(accounts, 'GET')).json).toMatchObject({ items: [{ used_by: 1 }] })
      expect((await call(`${accounts}/work`, 'DELETE')).status).toBe(409)
      const cloned = await call(`${url}/v1/workspaces/b/clone`, 'POST', { id: 'copy' })
      expect(cloned.status).toBe(201)
      expect((await call(`${accounts}/work`, 'GET')).json).toMatchObject({
        workspaces: ['b', 'copy'],
      })
      expect((await call(`${url}/v1/workspaces/b/tools/gh`, 'DELETE')).status).toBe(204)
      expect((await call(`${accounts}/work`, 'GET')).json).toMatchObject({ workspaces: ['copy'] })
      expect((await call(`${accounts}/work`, 'DELETE')).status).toBe(409)
      await pool.workers[1]?.stop(0)
      expect((await call(`${accounts}/work`, 'DELETE')).status).toBe(204)
      expect(pool.workers[1]?.dead).toBe(true)
      expect((await call(`${url}/v1/health`, 'GET')).json).toMatchObject({
        workspaces: 1,
        workers: 1,
      })
      const gone = await call(`${url}/v1/workspaces/b/shell`, 'POST', { command: 'true' })
      expect([gone.status, gone.json]).toMatchObject([
        409,
        { error: { code: 'workspace_stopped' } },
      ])
      const kept = await call(`${url}/v1/workspaces/a/shell`, 'POST', { command: 'true' })
      expect(kept.status).toBe(200)
      const made = await call(`${url}/v1/workspaces`, 'POST', { id: 'c', config: CONFIG })
      expect(made.status).toBe(201)
    } finally {
      vi.restoreAllMocks()
      await proxy.close()
      await rm(home, { recursive: true, force: true })
    }
    expect(pool.workers.every((worker) => worker.dead)).toBe(true)
    expect(existsSync(dirname(pool.workers[0]?.socket ?? ''))).toBe(false)
  }, 120_000)
})
