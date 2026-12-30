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

import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import type * as Server from '@struktoai/mirage-server'
import type { MirageApp } from '@struktoai/mirage-server'
import { mintKeyPair } from '@struktoai/mirage-server/ssh/keys'
import { MAX_BUFFERED } from '@struktoai/mirage-server/ssh/stream'
import ssh2, { type ClientChannel } from 'ssh2'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { DaemonClient } from './client.ts'
import { carriesNoSsh, serveSshOverHttp, servesOverHttp } from './ssh_http.ts'
import { DaemonUnreachable } from './errors.ts'

const RAM = { config: { mounts: { '/': { vfs: 'ram', mode: 'WRITE' } } } }
const HOST_KEY = mintKeyPair(ssh2.utils).private
const dirs: string[] = []
const apps: MirageApp[] = []
const clients: ssh2.Client[] = []
let server: typeof Server

beforeAll(async () => {
  server = await import('@struktoai/mirage-server')
}, 60_000)

afterEach(async () => {
  vi.restoreAllMocks()
  for (const c of clients.splice(0)) c.end()
  for (const app of apps.splice(0)) await app.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A Mirage server, with workspace `w`, answering on a port of its own. */
async function serving(): Promise<{ app: MirageApp; url: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-ssh-http-'))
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
  await app.inject({ method: 'POST', url: '/v1/workspaces', payload: { ...RAM, id: 'w' } })
  const port = (app.server.address() as AddressInfo).port
  return { app, url: `http://127.0.0.1:${String(port)}` }
}

/** Two ends of one connection. */
function pair(): [Duplex, Duplex] {
  const there = new PassThrough()
  const back = new PassThrough()
  return [
    Duplex.from({ readable: back, writable: there }),
    Duplex.from({ readable: there, writable: back }),
  ]
}

const daemon = (url: string): DaemonClient =>
  new DaemonClient({ context: 'default', url, authToken: '', idleGraceSeconds: 0 })

interface Connected {
  ssh: ssh2.Client
  /** Settles once the connection has ended and each channel deleted its session. */
  served: Promise<void>
}

/** An SSH client logged in as `login`, served `workspace` here over `client`'s API. */
async function connectWith(
  client: DaemonClient,
  workspace = 'w',
  login = workspace,
): Promise<Connected> {
  const [mine, theirs] = pair()
  const served = serveSshOverHttp({ client, workspace, socket: theirs, hostKey: HOST_KEY })
  const ssh = new ssh2.Client()
  clients.push(ssh)
  await new Promise<void>((resolve, reject) => {
    ssh.on('ready', resolve).on('error', reject)
    ssh.connect({ sock: mine, username: login, hostVerifier: () => true })
  })
  return { ssh, served }
}

const connect = (url: string, workspace = 'w', login = workspace): Promise<Connected> =>
  connectWith(daemon(url), workspace, login)

interface Ran {
  out: string
  err: string
  code: number | null
}

/** What a channel printed, and its exit status, once it closes. */
function drained(stream: ClientChannel): Promise<Ran> {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let code: number | null = null
    stream.on('data', (d: Buffer) => (out += d.toString()))
    stream.stderr.on('data', (d: Buffer) => (err += d.toString()))
    stream.on('exit', (c: number | null) => (code = c))
    stream.on('close', () => {
      resolve({ out, err, code })
    })
  })
}

/** Resolves once `stream` has printed `needle`. */
function until(stream: ClientChannel, needle: string): Promise<void> {
  return new Promise((resolve) => {
    let seen = ''
    const look = (d: Buffer): void => {
      seen += d.toString()
      if (!seen.includes(needle)) return
      stream.off('data', look)
      resolve()
    }
    stream.on('data', look)
  })
}

function opened(
  resolve: (stream: ClientChannel) => void,
  reject: (error: Error) => void,
): (error: Error | undefined, stream: ClientChannel) => void {
  return (error, stream) => {
    if (error !== undefined) reject(error)
    else resolve(stream)
  }
}

function openExec(
  ssh: ssh2.Client,
  command: string,
  env?: Record<string, string>,
): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    if (env === undefined) ssh.exec(command, opened(resolve, reject))
    else ssh.exec(command, { env }, opened(resolve, reject))
  })
}

function openShell(ssh: ssh2.Client, tty: boolean): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    if (tty) ssh.shell({ term: 'xterm' }, opened(resolve, reject))
    else ssh.shell(false, opened(resolve, reject))
  })
}

async function exec(ssh: ssh2.Client, command: string, input = ''): Promise<Ran> {
  const stream = await openExec(ssh, command)
  const ran = drained(stream)
  stream.end(input)
  return ran
}

async function shell(ssh: ssh2.Client, script: string, tty = false): Promise<Ran> {
  const stream = await openShell(ssh, tty)
  const ran = drained(stream)
  stream.end(script)
  return ran
}

const sessions = async (app: MirageApp): Promise<string[]> =>
  (await app.inject({ method: 'GET', url: '/v1/workspaces/w/sessions' }))
    .json<{
      items: { session_id: string }[]
    }>()
    .items.map((s) => s.session_id)

describe('ssh over the HTTP API', () => {
  it('runs a command in a session of its own, closed when it ends', async () => {
    const { app, url } = await serving()
    const before = await sessions(app)
    const { ssh } = await connect(url)
    expect(await exec(ssh, 'mkdir /d && cd /d && pwd')).toEqual({ out: '/d\n', err: '', code: 0 })
    // A fresh session per channel, as sshd gives each a process: no cd carries over.
    expect((await exec(ssh, 'pwd')).out).toBe('/\n')
    expect(await sessions(app)).toEqual(before)
  })

  it("gives a command the channel's input, and answers its exit status", async () => {
    const { url } = await serving()
    const { ssh } = await connect(url)
    expect(await exec(ssh, 'cat > /f && wc -l < /f', 'one\ntwo\n')).toMatchObject({
      out: '2\n',
      code: 0,
    })
    expect((await exec(ssh, 'cat /f')).out).toBe('one\ntwo\n')
    expect(await exec(ssh, 'echo oops >&2; exit 3')).toEqual({ out: '', err: 'oops\n', code: 3 })
  })

  it('reads a shell without a terminal line by line, to exit', async () => {
    const { url } = await serving()
    const { ssh } = await connect(url)
    const ran = await shell(ssh, 'mkdir /s\ncd /s\npwd\necho $((1 + 2))\nexit 4\necho never\n')
    expect(ran).toEqual({ out: '/s\n3\n', err: '', code: 4 })
  })

  it('prompts on a terminal with its working directory, and logs out at end of input', async () => {
    const { url } = await serving()
    const { ssh } = await connect(url)
    const ran = await shell(ssh, 'mkdir /t\rcd /t\recho hi\r', true)
    expect(ran.out).toContain('mirage:/$ ')
    expect(ran.out).toContain('mirage:/t$ ')
    expect(ran.out).toContain('hi\r\n')
    expect(ran.out.endsWith('logout\r\n')).toBe(true)
    expect(ran.code).toBe(0)
  })

  it('stops a line at Ctrl-C, and runs the next once the server has stopped it', async () => {
    const { url } = await serving()
    const { ssh } = await connect(url)
    const stream = await openShell(ssh, true)
    const ran = drained(stream)
    // The typed line echoes back with 'started;' in it: wait for the output's own line.
    const started = until(stream, 'started\r\n')
    stream.write('echo started; sleep 30\r')
    await started
    stream.write('\x03')
    stream.write('echo $((40 + 2))\r')
    stream.write('exit\r')
    const { out, code } = await ran
    // Typed ahead, the next line runs at the prompt after the stopped one's ^C.
    expect(out).toContain('^C\r\nmirage:/$ 42\r\n')
    expect(code).toBe(0)
  }, 20_000)

  it('takes a Ctrl-C at the prompt as a line of its own', async () => {
    const { url } = await serving()
    const { ssh } = await connect(url)
    const ran = await shell(ssh, '\x03echo next\r', true)
    expect(ran.out).toContain('^C\r\nmirage:/$ ')
    expect(ran.out).toContain('next\r\n')
    expect(ran.code).toBe(0)
  })

  it('answers a resize and a signal that ask no reply, and the signal stops the line', async () => {
    const { url } = await serving()
    const { ssh } = await connect(url)
    const stream = await openShell(ssh, true)
    const ran = drained(stream)
    // The typed line echoes back with 'started;' in it: wait for the output's own line.
    const started = until(stream, 'started\r\n')
    stream.write('echo started; sleep 30\r')
    await started
    // ssh2's client, as OpenSSH, asks no reply to either.
    stream.setWindow(40, 120, 0, 0)
    stream.signal('INT')
    stream.write('exit 5\r')
    expect(await ran).toMatchObject({ code: 5 })
  }, 20_000)

  it('stops the running line on the server when its channel closes, and deletes its session', async () => {
    const { app, url } = await serving()
    const before = await sessions(app)
    const { ssh, served } = await connect(url)
    const stream = await openExec(ssh, 'echo started; sleep 30')
    await until(stream, 'started')
    stream.close()
    // Its session stays until the server has stopped the line, which a sleep alone would not.
    await vi.waitFor(
      async () => {
        expect(await sessions(app)).toEqual(before)
      },
      { timeout: 10_000, interval: 50 },
    )
    ssh.end()
    await served
  }, 20_000)

  it('takes env requests, and refuses a subsystem, a forward and a login to another workspace', async () => {
    const { url } = await serving()
    const { ssh } = await connect(url)
    const withEnv = await openExec(ssh, 'echo hi', { LANG: 'C' })
    const ran = drained(withEnv)
    withEnv.end()
    expect(await ran).toEqual({ out: 'hi\n', err: '', code: 0 })
    // Drained as it opens: the refusal's exit status comes with the channel's opening.
    const sub = await new Promise<Ran>((resolve, reject) => {
      ssh.subsys('nope', (error, channel) => {
        if (error !== undefined) reject(error)
        else resolve(drained(channel))
      })
    })
    expect(sub).toEqual({
      out: '',
      err: 'mirage: unsupported subsystem: nope\n',
      code: 1,
    })
    const forward = await new Promise<Error | undefined>((resolve) => {
      ssh.forwardOut('127.0.0.1', 0, '127.0.0.1', 80, (error) => {
        resolve(error)
      })
    })
    expect(forward).toBeInstanceOf(Error)
    await expect(connect(url, 'w', 'other')).rejects.toThrow(/authentication/i)
  })

  it('says why a workspace it cannot reach refused, and refuses sftp', async () => {
    const { url } = await serving()
    const { ssh } = await connect(url, 'nowhere')
    const ran = await exec(ssh, 'pwd')
    expect(ran.code).toBe(1)
    expect(ran.err).toMatch(/^mirage: error 404: workspace not found/)
    const sftp = await new Promise<Error | undefined>((resolve) => {
      ssh.sftp((error) => {
        resolve(error)
      })
    })
    expect(sftp).toBeInstanceOf(Error)
  })

  it('takes a 404 or 501 from /ssh as a server carrying no SSH', () => {
    expect([404, 501].map(carriesNoSsh)).toEqual([true, true])
    expect([null, 401, 403, 500, 502].map(carriesNoSsh)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ])
  })

  it('serves SSH here only for a workspace the server has, which a 404 alone does not say', async () => {
    const { url } = await serving()
    const client = daemon(url)
    expect(await servesOverHttp(client, 'w', 404)).toBe(true)
    expect(await servesOverHttp(client, 'w', 501)).toBe(true)
    expect(await servesOverHttp(client, 'missing', 404)).toBe(false)
    expect(await servesOverHttp(client, 'w', 401)).toBe(false)
  })

  it('takes a probe that fails on the way for a server it cannot reach', async () => {
    const gone = createServer()
    await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve))
    const port = (gone.address() as AddressInfo).port
    await new Promise<void>((resolve) => {
      gone.close(() => {
        resolve()
      })
    })
    const unreachable = servesOverHttp(daemon(`http://127.0.0.1:${String(port)}`), 'w', 404)
    await expect(unreachable).rejects.toBeInstanceOf(DaemonUnreachable)
    const ended = {
      settings: { url: 'http://fake.test' },
      request: () => Promise.reject(new Error('the login has ended')),
    } as unknown as DaemonClient
    await expect(servesOverHttp(ended, 'w', 404)).rejects.toThrow('the login has ended')
  })
})

type Route = (signal: AbortSignal | null | undefined) => Response | Promise<Response>

/** A client whose server answers each `METHOD path` as `routes` say, and 404 to the rest. */
function fake(routes: Record<string, Route>): DaemonClient {
  const answer = (method: string, path: string, signal?: AbortSignal | null): Promise<Response> => {
    const route = routes[`${method} ${path.split('?')[0] ?? path}`]
    return Promise.resolve(route === undefined ? new Response('', { status: 404 }) : route(signal))
  }
  return {
    settings: { url: 'http://fake.test' },
    request: (method: string, path: string, init: RequestInit = {}) =>
      answer(method, path, init.signal),
    requestUpload: (
      method: string,
      path: string,
      _payload: unknown,
      _file: unknown,
      signal: AbortSignal,
    ) => answer(method, path, signal),
  } as unknown as DaemonClient
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status })

/** A line's stream as the server writes it: its records, one per line. */
const stream = (...records: object[]): Response =>
  new Response(records.map((r) => `${JSON.stringify(r)}\n`).join(''), { status: 200 })

const stdout = (text: string): object => ({
  stream: 'stdout',
  data: Buffer.from(text).toString('base64'),
})

/** A line that prints `first`, then runs until the request is aborted. */
function running(first: string): Route {
  return (signal) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify(stdout(first))}\n`))
          signal?.addEventListener('abort', () => {
            controller.error(new DOMException('aborted', 'AbortError'))
          })
        },
      }),
      { status: 200 },
    )
}

const OPEN = 'POST /v1/workspaces/w/sessions'
const LIST = 'GET /v1/workspaces/w/sessions'
const SHELL = 'POST /v1/workspaces/w/shell'
const DELETE = 'DELETE /v1/workspaces/w/sessions/s1'
const CANCEL = 'POST /v1/workspaces/w/sessions/s1/cancel'

describe('ssh over the HTTP API, as the server answers', () => {
  it("says why the server opened no session, in the server's words", async () => {
    const refused = await connectWith(
      fake({ [OPEN]: () => json({ detail: 'you have no profile in company' }, 403) }),
    )
    expect(await exec(refused.ssh, 'pwd')).toEqual({
      out: '',
      err: 'mirage: you have no profile in company\n',
      code: 1,
    })
    const nameless = await connectWith(fake({ [OPEN]: () => json({}) }))
    expect(await exec(nameless.ssh, 'pwd')).toEqual({
      out: '',
      err: 'mirage: the server opened no session\n',
      code: 1,
    })
  })

  it('answers each way a line can end', async () => {
    const answers: Response[] = [
      new Response('', { status: 499 }),
      new Response('boom', { status: 500 }),
      stream({ status: 'failed', result: null, error: 'it broke' }),
      stream({ status: 'canceled', result: null, error: null }),
      stream(stdout('half\n'), {
        status: 'done',
        result: {
          exit_code: 3,
          decision: { kind: 'deny', reason: 'no writes here', policy: 'guard', ask_id: null },
        },
        error: null,
      }),
      new Response(null, { status: 200 }),
      new Response('not a record\n', { status: 200 }),
    ]
    const { ssh } = await connectWith(
      fake({
        [OPEN]: () => json({ session_id: 's1' }),
        [SHELL]: () => answers.shift() ?? new Response('', { status: 500 }),
        [DELETE]: () => new Response(null, { status: 204 }),
      }),
    )
    expect(await exec(ssh, 'a')).toEqual({ out: '', err: '', code: 130 })
    expect(await exec(ssh, 'b')).toEqual({ out: '', err: 'mirage: error 500: boom\n', code: 1 })
    expect(await exec(ssh, 'c')).toEqual({
      out: '',
      err: 'mirage: the line failed: it broke\n',
      code: 1,
    })
    expect(await exec(ssh, 'd')).toEqual({ out: '', err: '', code: 130 })
    const refused = await exec(ssh, 'e')
    expect(refused.out).toBe('half\n')
    expect(refused.err).toContain('no writes here')
    expect(refused.code).toBe(3)
    expect(await exec(ssh, 'f')).toEqual({
      out: '',
      err: 'mirage: the server sent no output for the line\n',
      code: 1,
    })
    const garbled = await exec(ssh, 'g')
    expect(garbled.err).toMatch(/^mirage: .*JSON/)
    expect(garbled.code).toBe(1)
  })

  it('says on stderr, never on the connection, what failed in deleting a session or a cancel', async () => {
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const { ssh } = await connectWith(
      fake({
        [OPEN]: () => json({ session_id: 's1' }),
        [SHELL]: running('started\n'),
        [CANCEL]: () => json({ detail: 'cannot stop it' }, 500),
        [DELETE]: () => json({ detail: 'gone wrong' }, 500),
      }),
    )
    const line = await openExec(ssh, 'sleep')
    const ran = drained(line)
    await until(line, 'started')
    line.signal('INT')
    line.end()
    expect(await ran).toEqual({ out: 'started\n', err: '', code: 130 })
    expect(said).toHaveBeenCalledWith(
      'mirage ssh-proxy: cancelling the line failed: cannot stop it\n',
    )
    expect(said).toHaveBeenCalledWith('mirage ssh-proxy: closing the session failed: gone wrong\n')
  })

  it('stops a line on a signal request once the server has, and runs nothing for a channel gone', async () => {
    const calls: string[] = []
    const gate = { open: (): void => undefined }
    const held = new Promise<void>((resolve) => {
      gate.open = resolve
    })
    let holding = false
    const client = fake({
      [OPEN]: async () => {
        calls.push('open')
        if (holding) await held
        return json({ session_id: 's1' })
      },
      [LIST]: () => json({}),
      [SHELL]: (signal) => {
        calls.push('shell')
        return running('started\n')(signal)
      },
      [CANCEL]: () => {
        calls.push('cancel')
        return new Response(null, { status: 204 })
      },
      [DELETE]: () => {
        calls.push('delete')
        return new Response(null, { status: 204 })
      },
    })
    const { ssh } = await connectWith(client)
    // A signal stops the line, on the server first.
    const line = await openExec(ssh, 'sleep')
    const ran = drained(line)
    await until(line, 'started')
    line.signal('INT')
    line.end()
    expect(await ran).toEqual({ out: 'started\n', err: '', code: 130 })
    expect(calls.splice(0)).toEqual(['open', 'shell', 'cancel', 'delete'])
    // A shell closed mid-line stops the line and ends there.
    const mid = await openShell(ssh, false)
    const midClosed = drained(mid)
    const midStarted = until(mid, 'started')
    mid.write('sleep\n')
    await midStarted
    mid.close()
    await midClosed
    await vi.waitFor(() => {
      expect(calls).toContain('delete')
    })
    expect(calls.splice(0)).toEqual(['open', 'shell', 'cancel', 'delete'])
    // A shell closed at its prompt, which says it waits on input, runs nothing more.
    const idle = await openShell(ssh, true)
    await until(idle, 'mirage:/$ ')
    const idleClosed = drained(idle)
    idle.close()
    await idleClosed
    await vi.waitFor(() => {
      expect(calls).toContain('delete')
    })
    expect(calls.splice(0)).toEqual(['open', 'delete'])
    // A channel closed while its session opens runs nothing, and its session is deleted.
    holding = true
    const early = await openExec(ssh, 'echo never')
    const earlyClosed = drained(early)
    await vi.waitFor(() => {
      expect(calls).toContain('open')
    })
    early.close()
    await earlyClosed
    gate.open()
    await vi.waitFor(() => {
      expect(calls).toContain('delete')
    })
    expect(calls).toEqual(['open', 'delete'])
  })

  // On a terminal the stopped line also writes ^C, which the client doesn't read either.
  it.each([false, true])(
    'stops a line on a signal while the client reads none of its output (terminal: %s)',
    async (tty) => {
      const calls: string[] = []
      const record = `${JSON.stringify(stdout('x'.repeat(64 * 1024)))}\n`
      let pulled = 0
      const { ssh } = await connectWith(
        fake({
          [OPEN]: () => json({ session_id: 's1' }),
          // Output without end, past what an SSH window holds, until the request is aborted.
          [SHELL]: (signal) =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (signal?.aborted === true) {
                    controller.error(new DOMException('aborted', 'AbortError'))
                    return
                  }
                  pulled += 1
                  controller.enqueue(new TextEncoder().encode(record))
                },
              }),
              { status: 200 },
            ),
          [CANCEL]: () => {
            calls.push('cancel')
            return new Response(null, { status: 204 })
          },
          [DELETE]: () => {
            calls.push('delete')
            return new Response(null, { status: 204 })
          },
        }),
      )
      const line = await new Promise<ClientChannel>((resolve, reject) => {
        if (tty) ssh.exec('yes', { pty: true }, opened(resolve, reject))
        else ssh.exec('yes', opened(resolve, reject))
      })
      line.pause()
      // Until the line has filled the client's window and waits on its next write.
      let seen = -1
      while (pulled !== seen) {
        seen = pulled
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      line.signal('INT')
      await vi.waitFor(
        () => {
          expect(calls).toEqual(['cancel', 'delete'])
        },
        { timeout: 5000 },
      )
    },
  )

  it('stops a line and deletes its session when the connection drops with input unread', async () => {
    const calls: string[] = []
    const { ssh, served } = await connectWith(
      fake({
        [OPEN]: () => json({ session_id: 's1' }),
        [SHELL]: running('started\n'),
        [CANCEL]: () => {
          calls.push('cancel')
          return new Response(null, { status: 204 })
        },
        [DELETE]: () => {
          calls.push('delete')
          return new Response(null, { status: 204 })
        },
      }),
    )
    const shell = await openShell(ssh, false)
    const started = until(shell, 'started')
    shell.write('sleep\n')
    await started
    // More typed ahead than the shell buffers, so it stops reading the
    // channel, and ssh2 holds the channel's close behind what's unread.
    await new Promise((resolve) => shell.write('x'.repeat(MAX_BUFFERED + 1024), resolve))
    ssh.end()
    await served
    expect(calls).toEqual(['cancel', 'delete'])
  })

  it('reads a shell without a terminal past blank lines and a signal, to the end of its input', async () => {
    const { ssh } = await connectWith(
      fake({
        [OPEN]: () => json({ session_id: 's1' }),
        [DELETE]: () => new Response(null, { status: 204 }),
      }),
    )
    expect(await shell(ssh, '\n  \n')).toEqual({ out: '', err: '', code: 0 })
    const stream = await openShell(ssh, false)
    const ran = drained(stream)
    stream.signal('INT')
    stream.end()
    expect(await ran).toEqual({ out: '', err: '', code: 130 })
  })

  it('prompts at / where the server lists no such session, and refuses an overlong line', async () => {
    const { ssh } = await connectWith(
      fake({
        [OPEN]: () => json({ session_id: 's1' }),
        [LIST]: () => json({}),
        [DELETE]: () => new Response(null, { status: 204 }),
      }),
    )
    const prompted = await shell(ssh, '', true)
    expect(prompted.out).toBe('mirage:/$ logout\r\n')
    const long = await shell(ssh, 'x'.repeat(1024 * 1024 + 1))
    expect(long).toEqual({ out: '', err: 'mirage: shell input line too long\n', code: 1 })
  })
})
