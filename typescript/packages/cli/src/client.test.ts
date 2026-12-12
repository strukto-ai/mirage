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

import type * as childProcess from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultTokenFile, ensureTokenFile } from '@struktoai/mirage-server/auth/storage'
import { DaemonConfigError } from '@struktoai/mirage-server/daemon_config'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../tests/fixtures/run_cli.ts'
import { DaemonClient } from './client.ts'
import { LoginError, readLogin, removeLogin, writeLogin, type Login } from './credentials.ts'

describe('DaemonClient spawn config validation', () => {
  let home: string
  let originalHome: string | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mirage-cli-client-'))
    originalHome = process.env.MIRAGE_HOME
    process.env.MIRAGE_HOME = home
  })

  afterEach(() => {
    if (originalHome === undefined) delete process.env.MIRAGE_HOME
    else process.env.MIRAGE_HOME = originalHome
    rmSync(home, { recursive: true, force: true })
  })

  it('refuses to spawn when config.toml has an unknown key', async () => {
    writeFileSync(join(home, 'config.toml'), '[daemon]\ntypo_key = "x"\n')
    const client = new DaemonClient({
      context: 'local',
      url: 'http://127.0.0.1:1',
      authToken: 't',
      idleGraceSeconds: 30,
    })
    await expect(client.ensureRunning({ timeoutMs: 500 })).rejects.toThrow(DaemonConfigError)
    await expect(client.ensureRunning({ timeoutMs: 500 })).rejects.toThrow(/typo_key/)
  })

  it('never probes or spawns for a remote URL', async () => {
    const client = new DaemonClient({
      context: 'local',
      url: 'https://mirage.invalid',
      authToken: '',
      idleGraceSeconds: 30,
    })
    const probe = vi.spyOn(client, 'isReachable').mockResolvedValue(true)
    await client.ensureRunning()
    expect(probe).not.toHaveBeenCalled()
    expect(existsSync(join(home, 'auth_token'))).toBe(false)
    expect(existsSync(join(home, 'daemon.log'))).toBe(false)
  })

  it('only requests the machine list from a remote server', async () => {
    const requests: [string, string][] = []
    const items = [{ name: 'e2b', type: 'e2b' }]
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const request = new Request(input, init)
      requests.push([request.method, new URL(request.url).pathname])
      return Promise.resolve(Response.json({ items }))
    })

    try {
      const result = await runCli(['machine', 'list'], {
        MIRAGE_HOME: home,
        MIRAGE_DAEMON_URL: 'https://mirage.invalid',
      })
      expect(result.stderr).toBe('')
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({ items })
      expect(requests).toEqual([['GET', '/v1/machines']])
    } finally {
      fetch.mockRestore()
    }
  })

  it.each([
    new TypeError('fetch failed', {
      cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
    }),
    new DOMException('timed out', 'AbortError'),
  ])('prints one line on remote machine list transport failure (%s)', async (err) => {
    const url = 'https://mirage.invalid'
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(err)
    try {
      const result = await runCli(['machine', 'list'], {
        MIRAGE_HOME: home,
        MIRAGE_DAEMON_URL: url,
      })
      expect(result.code).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe(`Request to ${url} failed\n`)
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        `${url}/v1/machines`,
        expect.objectContaining({ method: 'GET' }),
      )
    } finally {
      fetch.mockRestore()
    }
  })

  it.each([{ args: ['shell', '-w', 'demo', '-c', 'pwd'] }, { args: ['ssh-proxy', 'demo'] }])(
    'prints one line when a remote connection is refused ($args)',
    async ({ args }) => {
      const server = createNetServer()
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve()
        }),
      )
      const url = `http://[::ffff:7f00:1]:${String(port)}`
      const result = await runCli(args, {
        MIRAGE_HOME: home,
        MIRAGE_DAEMON_URL: url,
        NO_PROXY: '*',
      })

      expect(result.code).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe(`Request to ${url} failed\n`)
    },
  )

  it.each([
    { args: ['machine', 'list'], request: 'GET /v1/machines' },
    {
      args: ['shell', '-w', 'demo', '-c', 'pwd'],
      request: 'POST /v1/workspaces/demo/shell?stream=true',
    },
    { args: ['ssh-proxy', 'demo'], request: 'GET /v1/workspaces/demo/ssh' },
  ])('prints one line for an interrupted response ($args)', async ({ args, request }) => {
    const seen: string[] = []
    const server = createServer((req, res) => {
      seen.push(`${req.method ?? ''} ${req.url ?? ''}`)
      res.writeHead(200, { 'Content-Length': '20', Connection: 'close' }).end('{')
    })
    server.on('upgrade', (req, socket) => {
      seen.push(`${req.method ?? ''} ${req.url ?? ''}`)
      socket.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://[::ffff:7f00:1]:${String(port)}`
    try {
      const result = await runCli(args, {
        MIRAGE_HOME: home,
        MIRAGE_DAEMON_URL: url,
        NO_PROXY: '*',
      })
      expect(result.stderr).toBe(`Request to ${url} failed\n`)
      expect(result.stdout).toBe('')
      expect(result.code).toBe(1)
      expect(seen).toEqual([request])
    } finally {
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve()
        }),
      )
    }
  })

  it('keeps remote response metadata, cloning, and byte reads', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { Location: '/result' }).end()
        return
      }
      res.writeHead(201, { 'Content-Type': 'text/plain' }).end('ok')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://[::ffff:7f00:1]:${String(port)}`
    try {
      const client = new DaemonClient({
        context: 'local',
        url,
        authToken: '',
        idleGraceSeconds: 30,
      })
      const response = await client.request('GET', '/start')
      const cloned = response.clone()
      expect(response.url).toBe(`${url}/result`)
      expect(response.redirected).toBe(true)
      expect(response.type).toBe('basic')
      expect(cloned.url).toBe(response.url)
      expect(cloned.status).toBe(201)
      expect(cloned.headers.get('Content-Type')).toBe('text/plain')
      expect(await cloned.text()).toBe('ok')
      const reader = response.body?.getReader({ mode: 'byob' })
      expect(await reader?.read(new Uint8Array(2))).toEqual({
        done: false,
        value: new Uint8Array([111, 107]),
      })
      expect((await reader?.read(new Uint8Array(2)))?.done).toBe(true)
    } finally {
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve()
        }),
      )
    }
  })

  it('leaves an unread remote body unlocked and forwards cancellation', async () => {
    const upstream = Response.json({ items: [] })
    const original = upstream.body
    if (original === null) throw new Error('expected a response body')
    const cancelBody = vi.spyOn(original, 'cancel')
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(upstream)
    const client = new DaemonClient({
      context: 'local',
      url: 'https://mirage.invalid',
      authToken: '',
      idleGraceSeconds: 30,
    })
    try {
      const response = await client.request('GET', '/v1/machines')
      expect(response.status).toBe(200)
      expect(original.locked).toBe(false)
      await response.body?.cancel('done with response')
      expect(cancelBody).toHaveBeenCalledExactlyOnceWith('done with response')
    } finally {
      fetch.mockRestore()
    }
  })

  it('passes the default probe timeout for a local daemon', async () => {
    const local = new DaemonClient({
      context: 'local',
      url: 'http://127.0.0.1:1',
      authToken: 't',
      idleGraceSeconds: 30,
    })
    const localProbe = vi.spyOn(local, 'isReachable').mockResolvedValue(true)
    await local.ensureRunning({ allowSpawn: false })
    expect(localProbe).toHaveBeenCalledWith()
  })
})

// A spawned daemon is a detached process outliving the test: the spawn is
// stood in for by one that keeps the daemon's arguments and environment.
const spawns = vi.hoisted(() => [] as { args: string[]; env: Record<string, string> }[])

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof childProcess>()),
  spawn: (_command: string, args: string[], opts: { env: Record<string, string> }) => {
    spawns.push({ args, env: opts.env })
    return { on: () => undefined, unref: () => undefined }
  },
}))

describe('DaemonClient spawnDaemon', () => {
  // Twins of test_spawn_daemon_uses_mirage_home_for_log_and_token and the
  // test_spawn_port_* and test_spawn_respects_config_auth_mode tests.
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mirage-cli-client-'))
    vi.stubEnv('MIRAGE_HOME', home)
    vi.stubEnv('MIRAGE_AUTH_MODE', '')
    vi.stubEnv('MIRAGE_DAEMON_PORT', '')
    vi.stubEnv('MIRAGE_IDLE_GRACE_SECONDS', '')
    spawns.splice(0)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })

  function spawnFor(url: string): DaemonClient {
    const client = new DaemonClient({ context: 'local', url, authToken: '', idleGraceSeconds: 30 })
    ;(client as unknown as { spawnDaemon: () => ChildProcess }).spawnDaemon()
    return client
  }

  it('keeps its log and token in MIRAGE_HOME', () => {
    const client = spawnFor('http://127.0.0.1:9331')
    expect(existsSync(join(home, 'daemon.log'))).toBe(true)
    expect(existsSync(join(home, 'auth_token'))).toBe(true)
    expect(client.settings.authToken).not.toBe('')
    expect(spawns[0]?.env).toMatchObject({
      MIRAGE_AUTH_TOKEN: client.settings.authToken,
      MIRAGE_AUTH_MODE: 'local',
      MIRAGE_IDLE_GRACE_SECONDS: '30',
    })
  })

  it.each([
    ['the config over the URL', '', '[daemon]\nport = 9100\n', '9100'],
    ['the environment over the config', '9200', '[daemon]\nport = 9100\n', '9200'],
    ['the URL when neither names one', '', undefined, '9331'],
  ])('takes its port from %s', (_case, envPort, config, port) => {
    vi.stubEnv('MIRAGE_DAEMON_PORT', envPort)
    if (config !== undefined) writeFileSync(join(home, 'config.toml'), config)
    spawnFor('http://127.0.0.1:9331')
    expect(spawns[0]?.env.MIRAGE_DAEMON_PORT).toBe(port)
  })

  it('leaves the auth mode to a config that names one', () => {
    writeFileSync(join(home, 'config.toml'), '[daemon]\nauth_mode = "token"\n')
    spawnFor('http://127.0.0.1:9331')
    expect(spawns[0]?.env.MIRAGE_AUTH_MODE).toBe('')
  })
})

describe('DaemonClient spawn wait', () => {
  // Twins of test_a_daemon_that_exits_ends_the_wait and
  // test_a_daemon_that_lost_the_bind_waits_for_the_winner.
  let home: string
  let originalHome: string | undefined
  const gone = { exitCode: 3, signalCode: null } as unknown as ChildProcess
  const spawned = () =>
    vi
      .spyOn(
        DaemonClient.prototype as unknown as { spawnDaemon: () => ChildProcess },
        'spawnDaemon',
      )
      .mockReturnValue(gone)

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mirage-cli-client-'))
    originalHome = process.env.MIRAGE_HOME
    process.env.MIRAGE_HOME = home
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalHome === undefined) delete process.env.MIRAGE_HOME
    else process.env.MIRAGE_HOME = originalHome
    rmSync(home, { recursive: true, force: true })
  })

  it('ends when the spawned daemon exits', async () => {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const { port } = probe.address() as AddressInfo
    await new Promise((resolve) => probe.close(resolve))
    spawned()
    const client = new DaemonClient({
      context: 'local',
      url: `http://127.0.0.1:${String(port)}`,
      authToken: 't',
      idleGraceSeconds: 30,
    })
    const started = Date.now()
    await expect(client.ensureRunning()).rejects.toThrow(/exited with code 3/)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('ends when the spawned daemon runs on and never answers', async () => {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const { port } = probe.address() as AddressInfo
    await new Promise((resolve) => probe.close(resolve))
    vi.spyOn(
      DaemonClient.prototype as unknown as { spawnDaemon: () => ChildProcess },
      'spawnDaemon',
    ).mockReturnValue({ exitCode: null, signalCode: null } as unknown as ChildProcess)
    const client = new DaemonClient({
      context: 'local',
      url: `http://127.0.0.1:${String(port)}`,
      authToken: 't',
      idleGraceSeconds: 30,
    })
    await expect(client.ensureRunning({ timeoutMs: 500 })).rejects.toThrow(
      /spawned but did not answer/,
    )
  })

  it('ends when a daemon takes connections and never answers', async () => {
    const sockets: Socket[] = []
    const held = createNetServer((socket) => sockets.push(socket))
    await new Promise<void>((resolve) => held.listen(0, '127.0.0.1', resolve))
    const { port } = held.address() as AddressInfo
    const client = new DaemonClient({
      context: 'local',
      url: `http://127.0.0.1:${String(port)}`,
      authToken: 't',
      idleGraceSeconds: 30,
    })
    try {
      await expect(client.ensureRunning({ timeoutMs: 500 })).rejects.toThrow(
        /accepts connections but did not answer/,
      )
    } finally {
      held.close()
      for (const socket of sockets.splice(0)) socket.destroy()
    }
  })

  it('waits for the daemon that won the bind', async () => {
    // Two commands spawned at once: the loser exits on a held port while
    // the winner, already listening, is still starting up.
    const asked: string[] = []
    const server = createServer((req, res) => {
      asked.push(req.url ?? '')
      res.writeHead(asked.length > 3 ? 200 : 503).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const spawn = spawned()
    // The winner binds only after this command's first look at the port.
    vi.spyOn(
      DaemonClient.prototype as unknown as { listening: () => Promise<boolean> },
      'listening',
    ).mockResolvedValueOnce(false)
    const client = new DaemonClient({
      context: 'local',
      url: `http://127.0.0.1:${String(port)}`,
      authToken: 't',
      idleGraceSeconds: 30,
    })
    try {
      await client.ensureRunning()
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
    expect([asked.length, asked.at(-1)]).toEqual([4, '/v1/health'])
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('waits for a local daemon busy past the first probe', async () => {
    // Twin of test_a_local_daemon_busy_past_the_first_probe_is_waited_for.
    let asked = 0
    let written = ''
    const server = createServer((_req, res) => {
      asked += 1
      if (asked === 1) written = ensureTokenFile(defaultTokenFile())
      setTimeout(() => res.writeHead(200).end(), asked === 1 ? 1000 : 0)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const spawn = vi.spyOn(
      DaemonClient.prototype as unknown as { spawnDaemon: () => ChildProcess },
      'spawnDaemon',
    )
    const client = new DaemonClient({
      context: 'local',
      url: `http://127.0.0.1:${String(port)}`,
      authToken: '',
      idleGraceSeconds: 30,
    })
    try {
      await client.ensureRunning({ allowSpawn: false })
      expect(client.settings.authToken).toBe(written)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
    expect(asked).toBeGreaterThanOrEqual(2)
    expect(spawn).not.toHaveBeenCalled()
  })
})

describe('DaemonClient token', () => {
  const login: Login = {
    url: 'https://mirage.example.com',
    access_token: 'from-login',
    logged_in_at: Date.now() / 1000,
    refresh_token: null,
    expires_at: null,
    client_id: null,
    token_endpoint: null,
  }
  const ending: Login = {
    ...login,
    access_token: 'old',
    refresh_token: 'r1',
    expires_at: Date.now() / 1000 - 1,
    client_id: 'client_cli',
    token_endpoint: 'https://clerk.example.com/oauth/token',
  }
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mirage-cli-client-'))
    vi.stubEnv('MIRAGE_HOME', home)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })

  function client(kept: Login): DaemonClient {
    return new DaemonClient({
      context: 'local',
      url: login.url,
      idleGraceSeconds: 30,
      authToken: '',
      login: kept,
    })
  }

  it("is the settings' own, else the login's", async () => {
    writeLogin(login)
    const base = { context: 'local', url: login.url, idleGraceSeconds: 30 }
    expect(await new DaemonClient({ ...base, authToken: 'set', login }).token()).toBe('set')
    expect(await client(login).token()).toBe('from-login')
    expect(await new DaemonClient({ ...base, authToken: '' }).token()).toBe('')
  })

  it('stops the command when the login has ended', async () => {
    const old = { ...login, logged_in_at: Date.now() / 1000 - 31 * 24 * 60 * 60 }
    writeLogin(old)
    await expect(client(old).token()).rejects.toThrow(LoginError)
  })

  it('refreshes the login once for requests sent at once', async () => {
    let posted = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      posted += 1
      await new Promise((resolve) => setTimeout(resolve, 50))
      return Response.json({ access_token: 'new', expires_in: 86400 })
    })
    writeLogin(ending)
    const running = client(ending)
    const got = await Promise.all([1, 2, 3, 4].map(() => running.token()))
    expect(got).toEqual(['new', 'new', 'new', 'new'])
    expect(posted).toBe(1)
  })

  it('stops sending the login once it is logged out', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch')
    writeLogin(ending)
    const running = client(ending)
    removeLogin()
    await expect(running.token()).rejects.toThrow(/not logged in to/)
    expect(fetched).not.toHaveBeenCalled()
    expect(readLogin()).toBeNull()
  })

  it('stops when a new login replaces the one it is bound to', async () => {
    const first = { ...login, access_token: 'alice', logged_in_at: Date.now() / 1000 - 60 }
    writeLogin(first)
    const running = client(first)
    expect(await running.token()).toBe('alice')
    expect(running.held).toBe('alice')
    writeLogin({ ...first, access_token: 'bob', logged_in_at: Date.now() / 1000 })
    await expect(running.token()).rejects.toThrow(/changed/)
  })
})

describe('DaemonClient trace context', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // Twin of test_requests_carry_the_trace_context_in_the_environment.
  it('sends the TRACEPARENT in its environment as the W3C header', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
    vi.stubEnv('TRACEPARENT', traceparent)
    const seen: (string | string[] | undefined)[] = []
    const server = createServer((req, res) => {
      seen.push(req.headers.traceparent)
      res.writeHead(200).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const client = new DaemonClient({
      context: 'local',
      url: `http://127.0.0.1:${String(port)}`,
      authToken: 't',
      idleGraceSeconds: 30,
    })
    try {
      await client.request('GET', '/v1/health')
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
    expect(seen).toEqual([traceparent])
  })
})

describe('DaemonClient after a daemon exited idle', () => {
  const settings = (port: number) => ({
    context: 'local',
    url: `http://127.0.0.1:${String(port)}`,
    authToken: 't',
    idleGraceSeconds: 30,
  })
  const listen = (server: ReturnType<typeof createServer>, port: number) =>
    new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  const close = (server: ReturnType<typeof createServer>) =>
    new Promise((resolve) => server.close(resolve))
  // A port the daemon held and gave up: its next connection is refused.
  const given = async () => {
    const bodies: string[] = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => (body += chunk.toString()))
      req.on('end', () => {
        bodies.push(body)
        res.writeHead(201).end()
      })
    })
    await listen(server, 0)
    const { port } = server.address() as AddressInfo
    await close(server)
    return { server, port, bodies }
  }

  // The CLI checks /v1/health and then creates: a daemon whose idle exit
  // came between the two refused the create.
  it('starts the daemon again and sends the request once more', async () => {
    const { server, port, bodies } = await given()
    const client = new DaemonClient(settings(port))
    vi.spyOn(client, 'isReachable').mockResolvedValueOnce(true)
    await client.ensureRunning()
    const started = vi.spyOn(client, 'ensureRunning').mockImplementation(async () => {
      await listen(server, port)
    })
    try {
      const r = await client.request('POST', '/v1/workspaces', { body: '{}' })
      expect(r.status).toBe(201)
    } finally {
      await close(server)
    }
    expect(started).toHaveBeenCalledTimes(1)
    expect(bodies).toEqual(['{}'])
  })

  it('sends a byte body once more', async () => {
    const { server, port, bodies } = await given()
    const client = new DaemonClient(settings(port))
    vi.spyOn(client, 'isReachable').mockResolvedValueOnce(true)
    await client.ensureRunning()
    vi.spyOn(client, 'ensureRunning').mockImplementation(async () => {
      await listen(server, port)
    })
    try {
      const body = new TextEncoder().encode('{}')
      expect((await client.request('POST', '/v1/workspaces', { body })).status).toBe(201)
    } finally {
      await close(server)
    }
    expect(bodies).toEqual(['{}'])
  })

  it('passes the refusal on from a client that may not start the daemon', async () => {
    const { port } = await given()
    const client = new DaemonClient(settings(port))
    const started = vi.spyOn(client, 'ensureRunning')
    await expect(client.request('GET', '/v1/workspaces')).rejects.toThrow(TypeError)
    expect(started).not.toHaveBeenCalled()
  })

  it('does not send a streamed body twice', async () => {
    const { port } = await given()
    const client = new DaemonClient(settings(port))
    vi.spyOn(client, 'isReachable').mockResolvedValueOnce(true)
    await client.ensureRunning()
    const started = vi.spyOn(client, 'ensureRunning')
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('part'))
        controller.close()
      },
    })
    await expect(
      client.request('POST', '/v1/upload', { body, duplex: 'half' } as RequestInit),
    ).rejects.toThrow(TypeError)
    expect(started).not.toHaveBeenCalled()
  })

  // A daemon that answers its first request as `first` does and every
  // later one 201, whose /v1/daemon/ready says each of `ready` in turn (null
  // being no answer), and a client that may start it. `listening` is what
  // the client finds on the port each time the daemon gives no answer.
  const answering = async (
    first: (req: IncomingMessage, res: ServerResponse) => void,
    ready: (string | null)[] = [],
    listening: boolean[] = [],
  ) => {
    const bodies: string[] = []
    const server = createServer((req, res) => {
      if (req.url === '/v1/daemon/ready') {
        const status = ready.shift() ?? null
        if (status === null) req.socket.destroy()
        else res.writeHead(status === 'ready' ? 200 : 503).end(JSON.stringify({ status }))
        return
      }
      let body = ''
      req.on('data', (chunk: Buffer) => (body += chunk.toString()))
      req.on('end', () => {
        bodies.push(body)
        if (bodies.length === 1) first(req, res)
        else res.writeHead(201).end()
      })
    })
    await listen(server, 0)
    const { port } = server.address() as AddressInfo
    const client = new DaemonClient(settings(port))
    vi.spyOn(client, 'isReachable').mockResolvedValueOnce(true)
    await client.ensureRunning()
    const waits = client as unknown as {
      gone: (timeoutMs?: number) => Promise<boolean>
      listening: () => Promise<boolean>
    }
    vi.spyOn(waits, 'listening').mockImplementation(() =>
      Promise.resolve(listening.shift() ?? false),
    )
    return { server, client, bodies, waits }
  }
  const refuse =
    (code: string) =>
    (_req: IncomingMessage, res: ServerResponse): void => {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code, message: 'no' } }))
    }
  const drop = (req: IncomingMessage): void => {
    req.socket.resetAndDestroy()
  }

  // The idle exit came as the create reached the daemon, which builds
  // nothing from then on: it answers that it is shutting down, and says so
  // at /v1/daemon/ready until its server stops listening.
  it('waits out a daemon that says it is shutting down, and starts one', async () => {
    const ready = ['shutting_down', 'shutting_down', null]
    const { server, client, bodies } = await answering(refuse('shutting_down'), ready)
    const leftToSay: number[] = []
    vi.spyOn(client, 'ensureRunning').mockImplementation(() => {
      leftToSay.push(ready.length)
      return Promise.resolve()
    })
    try {
      const r = await client.request('POST', '/v1/workspaces', { body: '{}' })
      expect(r.status).toBe(201)
    } finally {
      await close(server)
    }
    expect(bodies).toEqual(['{}', '{}'])
    // One is started only after the old daemon left its port: a daemon
    // started before then could not take it.
    expect(leftToSay).toEqual([0])
  })

  // Two commands were told the daemon is shutting down, and the other
  // started one in its place before this one looked again. The daemon on
  // the port says it is ready, so the request goes to it at once: waiting
  // for it to stop answering would last the whole wait and fail.
  it('sends the request to a daemon started in its place', async () => {
    const ready = ['ready']
    const { server, client, bodies } = await answering(refuse('shutting_down'), ready)
    const started = vi.spyOn(client, 'ensureRunning').mockResolvedValue()
    try {
      const r = await client.request('POST', '/v1/workspaces', { body: '{}' })
      expect(r.status).toBe(201)
    } finally {
      await close(server)
    }
    expect(bodies).toEqual(['{}', '{}'])
    expect(ready).toEqual([])
    expect(started).toHaveBeenCalledTimes(1)
  })

  // One missed answer is no proof the daemon left: while it holds its port
  // nothing can be started in its place, and a request sent then would
  // reach the daemon that is going.
  it('takes a daemon that holds its port without answering as still going', async () => {
    const listening = [true, false]
    const { server, client, bodies } = await answering(
      refuse('shutting_down'),
      [null, null],
      listening,
    )
    const leftHolding: number[] = []
    vi.spyOn(client, 'ensureRunning').mockImplementation(() => {
      leftHolding.push(listening.length)
      return Promise.resolve()
    })
    try {
      const r = await client.request('POST', '/v1/workspaces', { body: '{}' })
      expect(r.status).toBe(201)
    } finally {
      await close(server)
    }
    expect(bodies).toEqual(['{}', '{}'])
    expect(leftHolding).toEqual([0])
  })

  // The idle exit closed the daemon's server as the create arrived: the
  // connection drops with no answer, and nothing listens after it. The
  // create names its workspace, so sent again it makes that one.
  it.each(['reset', 'closed'])(
    'sends an idempotent request again after a dropped connection (%s)',
    async (how) => {
      const { server, client, bodies } = await answering(
        (req) => {
          if (how === 'reset') req.socket.resetAndDestroy()
          else req.socket.end()
        },
        [null],
      )
      const started = vi.spyOn(client, 'ensureRunning').mockResolvedValue()
      try {
        const r = await client.request('POST', '/v1/workspaces', { body: '{}', idempotent: true })
        expect(r.status).toBe(201)
      } finally {
        await close(server)
      }
      expect(bodies).toEqual(['{}', '{}'])
      expect(started).toHaveBeenCalledTimes(1)
    },
  )

  // The connection dropped and the daemon is not going: it gets the request
  // again, which does the same whether it took the first or not.
  it('sends an idempotent request again to a daemon that serves', async () => {
    const { server, client, bodies } = await answering(drop, ['ready'])
    const started = vi.spyOn(client, 'ensureRunning').mockResolvedValue()
    try {
      const r = await client.request('POST', '/v1/workspaces', { body: '{}', idempotent: true })
      expect(r.status).toBe(201)
    } finally {
      await close(server)
    }
    expect(bodies).toEqual(['{}', '{}'])
    expect(started).toHaveBeenCalledTimes(1)
  })

  // The daemon may have taken the request before the connection dropped: a
  // create that names no workspace, sent again, would make a second.
  it('passes a dropped connection on for any other request', async () => {
    const { server, client, bodies, waits } = await answering(drop)
    const waited = vi.spyOn(waits, 'gone')
    const started = vi.spyOn(client, 'ensureRunning').mockResolvedValue()
    try {
      await expect(client.request('POST', '/v1/workspaces', { body: '{}' })).rejects.toThrow(
        TypeError,
      )
    } finally {
      await close(server)
    }
    expect(bodies).toEqual(['{}'])
    expect(waited).not.toHaveBeenCalled()
    expect(started).not.toHaveBeenCalled()
  })

  // A shutdown that drains long lines answers for longer than the wait:
  // nothing is started beside it, and its answer is the caller's.
  it('keeps the shutting down answer of a daemon that never goes', async () => {
    const { server, client, bodies, waits } = await answering(
      refuse('shutting_down'),
      Array.from({ length: 50 }, () => 'shutting_down'),
    )
    expect(await waits.gone(120)).toBe(false)
    vi.spyOn(waits, 'gone').mockResolvedValue(false)
    const started = vi.spyOn(client, 'ensureRunning').mockResolvedValue()
    try {
      const r = await client.request('POST', '/v1/workspaces', { body: '{}' })
      expect(r.status).toBe(503)
    } finally {
      await close(server)
    }
    expect(bodies).toEqual(['{}'])
    expect(started).not.toHaveBeenCalled()
  })

  it('does not take a full server for one shutting down', async () => {
    const { server, client, bodies, waits } = await answering(refuse('server_full'))
    const waited = vi.spyOn(waits, 'gone')
    const started = vi.spyOn(client, 'ensureRunning').mockResolvedValue()
    try {
      const r = await client.request('POST', '/v1/workspaces', { body: '{}' })
      expect(r.status).toBe(503)
    } finally {
      await close(server)
    }
    expect(bodies).toEqual(['{}'])
    expect(waited).not.toHaveBeenCalled()
    expect(started).not.toHaveBeenCalled()
  })

  it('passes shutting down on from a client that may not start the daemon', async () => {
    let sent = 0
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        sent += 1
        refuse('shutting_down')(req, res)
      })
    })
    await listen(server, 0)
    const { port } = server.address() as AddressInfo
    const client = new DaemonClient(settings(port))
    const started = vi.spyOn(client, 'ensureRunning')
    try {
      const r = await client.request('POST', '/v1/workspaces/w/execute', { body: '{}' })
      expect(r.status).toBe(503)
    } finally {
      await close(server)
    }
    expect(sent).toBe(1)
    expect(started).not.toHaveBeenCalled()
  })
})

describe('DaemonClient teamHeader', () => {
  it('names the team only when the settings have one', () => {
    const settings = {
      context: 'hosted',
      url: 'https://mirage.invalid',
      authToken: '',
      idleGraceSeconds: 30,
    }
    expect(new DaemonClient(settings).teamHeader()).toEqual({})
    expect(new DaemonClient({ ...settings, team: '' }).teamHeader()).toEqual({})
    expect(new DaemonClient({ ...settings, team: 'team_acme' }).teamHeader()).toEqual({
      'x-strukto-team': 'team_acme',
    })
  })
})
