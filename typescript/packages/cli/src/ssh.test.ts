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
import { STATUS_CODES, type Server as HttpServer, createServer, request } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type * as Server from '@struktoai/mirage-server'
import type { MirageApp } from '@struktoai/mirage-server'
import ssh2, { type ClientChannel } from 'ssh2'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { runCli } from '../tests/fixtures/run_cli.ts'
import { DaemonClient } from './client.ts'
import { proxySsh } from './ssh_http.ts'
import { DaemonUnreachable } from './errors.ts'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'bin', 'mirage.js')
const RAM = { config: { mounts: { '/': { vfs: 'ram', mode: 'WRITE' } } } }
const dirs: string[] = []
const fronts: HttpServer[] = []
let server: typeof Server

beforeAll(async () => {
  server = await import('@struktoai/mirage-server')
}, 60_000)
const apps: MirageApp[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const front of fronts.splice(0)) {
    front.closeAllConnections()
    front.close()
  }
  for (const app of apps.splice(0)) await app.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * A server in front of `url` that answers the `/ssh` upgrade `status`, as a
 * hosted API without SSH does, and passes every other request on, but for
 * those `drop` names, whose connection it drops.
 */
async function front(
  url: string,
  status: number,
  drop = (_path: string) => false,
): Promise<string> {
  const target = new URL(url)
  const http = createServer((req, res) => {
    if (drop(req.url ?? '')) {
      req.socket.destroy()
      return
    }
    const onward = request(
      {
        host: target.hostname,
        port: target.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(res)
      },
    )
    // A caller that drops its request drops it on the server too, as a proxy does.
    res.on('close', () => {
      onward.destroy()
    })
    req.pipe(onward)
  })
  http.on('upgrade', (_req, socket: Duplex) => {
    socket.end(
      `HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? ''}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
    )
  })
  fronts.push(http)
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`
}

async function serving(): Promise<{ app: MirageApp; url: string; home: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-ssh-proxy-'))
  dirs.push(dir)
  const app = server.buildApp({
    authConfig: { mode: 'local' },
    stateRoot: join(dir, 'state'),
    sshConfig: {
      port: null,
      host: '127.0.0.1',
      hostKeyFile: join(dir, 'host_key'),
      authorizedKeysFile: join(dir, 'authorized_keys'),
    },
  })
  apps.push(app)
  await app.listen({ host: '127.0.0.1', port: 0 })
  const port = (app.server.address() as AddressInfo).port
  return { app, url: `http://127.0.0.1:${String(port)}`, home: join(dir, 'home') }
}

function proxy(url: string, home: string, workspace: string): ReturnType<typeof spawn> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('MIRAGE_')),
  )
  return spawn(process.execPath, [BIN, 'ssh-proxy', workspace], {
    env: { ...env, MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url },
  })
}

describe('mirage ssh-proxy', () => {
  it('carries an SSH session over the HTTPS route', async () => {
    const { app, url, home } = await serving()
    await app.inject({ method: 'POST', url: '/v1/workspaces', payload: { ...RAM, id: 'w' } })
    const child = proxy(url, home, 'w')
    const sock = Duplex.from({ readable: child.stdout, writable: child.stdin })
    const client = new ssh2.Client()
    try {
      await new Promise<void>((resolve, reject) => {
        client.on('ready', resolve).on('error', reject)
        client.connect({ sock, username: 'w', hostVerifier: () => true })
      })
      const out = await new Promise<string>((resolve, reject) => {
        client.exec('echo through the cli', (err, stream) => {
          if (err !== undefined) {
            reject(err)
            return
          }
          let text = ''
          stream.on('data', (d: Buffer) => (text += d.toString()))
          stream.on('close', () => {
            resolve(text)
          })
        })
      })
      expect(out).toBe('through the cli\n')
    } finally {
      client.end()
      child.kill()
    }
  })

  it('reports a refused tunnel and exits 1', async () => {
    const { url, home } = await serving()
    const { code, stderr } = await runCli(['ssh-proxy', 'missing'], {
      MIRAGE_HOME: home,
      MIRAGE_DAEMON_URL: url,
      MIRAGE_CONTEXT: '',
      MIRAGE_TOKEN: '',
    })
    expect(code).toBe(1)
    expect(stderr).toContain('ssh-proxy: the server refused: 404')
  })
})

describe('mirage ssh-proxy, where the server carries no SSH', () => {
  const daemon = (url: string): DaemonClient =>
    new DaemonClient({ context: 'default', url, authToken: '', idleGraceSeconds: 0 })

  const sessions = async (app: MirageApp): Promise<number> =>
    (await app.inject({ method: 'GET', url: '/v1/workspaces/w/sessions' })).json<{
      items: unknown[]
    }>().items.length

  it('serves SSH itself over the API, and on SIGHUP ends quietly once each line is stopped', async () => {
    const { app, url, home } = await serving()
    vi.stubEnv('MIRAGE_HOME', home)
    await app.inject({ method: 'POST', url: '/v1/workspaces', payload: { ...RAM, id: 'w' } })
    const before = await sessions(app)
    const there = new PassThrough()
    const back = new PassThrough()
    const proxied = proxySsh(
      daemon(await front(url, 501)),
      'w',
      Duplex.from({ readable: there, writable: back }),
    )
    const client = new ssh2.Client()
    try {
      await new Promise<void>((resolve, reject) => {
        client.on('ready', resolve).on('error', reject)
        client.connect({
          sock: Duplex.from({ readable: back, writable: there }),
          username: 'w',
          hostVerifier: () => true,
        })
      })
      const line = await new Promise<ClientChannel>((resolve, reject) => {
        client.exec('echo over the api; sleep 30', (err, stream) => {
          if (err !== undefined) reject(err)
          else resolve(stream)
        })
      })
      await new Promise<void>((resolve) => {
        line.on('data', (d: Buffer) => {
          if (d.toString().includes('over the api')) resolve()
        })
      })
      // As OpenSSH ends its ProxyCommand: an end, so nothing on stderr.
      const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      try {
        process.emit('SIGHUP', 'SIGHUP')
        await proxied
        expect(said.mock.calls.map(([chunk]) => String(chunk)).join('')).toBe('')
      } finally {
        said.mockRestore()
      }
      expect(await sessions(app)).toBe(before)
    } finally {
      client.end()
    }
  }, 20_000)

  it('says a server it cannot reach is unreachable, with or without a login', async () => {
    // The port stays held for the test, each connection dropped unanswered:
    // a released port can go to the next server another test file starts.
    const gone = createServer()
    gone.on('connection', (socket) => {
      socket.destroy()
    })
    fronts.push(gone)
    await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve))
    const port = (gone.address() as AddressInfo).port
    const signedIn = new DaemonClient({
      context: 'default',
      url: `http://127.0.0.1:${String(port)}`,
      authToken: 'a-token',
      idleGraceSeconds: 0,
    })
    await expect(proxySsh(signedIn, 'w')).rejects.toBeInstanceOf(DaemonUnreachable)
  })

  it('says a probe that fails on the way failed as a request does', async () => {
    const { app, url } = await serving()
    await app.inject({ method: 'POST', url: '/v1/workspaces', payload: { ...RAM, id: 'w' } })
    const dropping = await front(url, 404, (path) => path === '/v1/workspaces/w')
    await expect(proxySsh(daemon(dropping), 'w')).rejects.toBeInstanceOf(DaemonUnreachable)
  })
})

describe('mirage codex-exec --listen', () => {
  it.each(['9000', ':9000', 'host:', 'host:port'])(
    'refuses %j, which is not HOST:PORT',
    async (listen) => {
      const { code, stderr } = await runCli(['codex-exec', 'w', '--listen', listen], {
        MIRAGE_DAEMON_URL: 'http://127.0.0.1:9',
      })
      expect(code).toBe(1)
      expect(stderr).toContain('codex-exec: --listen takes HOST:PORT')
    },
  )
})

describe('mirage codex-exec', () => {
  it('relays codex exec-server forward to the route', async () => {
    const { app, url, home } = await serving()
    await app.inject({ method: 'POST', url: '/v1/workspaces', payload: { ...RAM, id: 'w' } })
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('MIRAGE_')),
    )
    const child = spawn(process.execPath, [BIN, 'codex-exec', 'w', '--listen', '127.0.0.1:0'], {
      env: { ...env, MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url },
    })
    try {
      const listening = await new Promise<string>((resolve) => {
        let text = ''
        child.stderr.on('data', (d: Buffer) => {
          text += d.toString()
          const line = /listening on (ws:\/\/\S+)/.exec(text)
          if (line?.[1] !== undefined) resolve(line[1])
        })
      })
      const ws = new WebSocket(listening)
      const answer = await new Promise<Record<string, unknown>>((resolve, reject) => {
        ws.addEventListener('open', () => {
          ws.send(
            new TextEncoder().encode(
              JSON.stringify({ id: 1, method: 'initialize', params: { clientName: 'f' } }),
            ),
          )
        })
        ws.addEventListener('message', (event) => {
          resolve(JSON.parse(String(event.data)) as Record<string, unknown>)
        })
        ws.addEventListener('error', reject)
      })
      ws.close()
      const browser = await new Promise<number>((resolve, reject) => {
        const req = request(listening.replace('ws://', 'http://'), {
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            Origin: 'http://evil.example',
          },
        })
        req.on('response', (res) => {
          resolve(res.statusCode ?? 0)
          res.resume()
        })
        req.on('upgrade', (_res, socket) => {
          socket.destroy()
          resolve(101)
        })
        req.on('error', reject)
        req.end()
      })
      expect(listening).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/)
      expect(answer.result).toHaveProperty('sessionId')
      expect(browser).toBe(403)
    } finally {
      child.kill()
    }
  })
})
