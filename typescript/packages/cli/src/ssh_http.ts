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

import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { debuglog } from 'node:util'
import { INTERRUPTED_STATUS } from '@struktoai/mirage-core/shell/constants'
import { decisionLine } from '@struktoai/mirage-core/workspace/tools/io_text'
import {
  ChannelInput,
  ChannelOutput,
  Mark,
  channelStdin,
  endsShell,
  prompt,
} from '@struktoai/mirage-server/ssh/stream'
import ssh2, { type Connection, type ServerChannel } from 'ssh2'
import { type DaemonClient, requestFailed } from './client.ts'
import { errorMessage, exitCodeFromResponse, fail } from './output.ts'
import { consumeStream, decisionOf } from './stream.ts'

const logger = { debug: debuglog('mirage') }
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * Whether a server's answer to the `/ssh` upgrade says it carries no SSH:
 * no such route (404), or one it doesn't serve (501), as a hosted
 * workspace's API on Workers answers.
 */
export function carriesNoSsh(status: number | null): boolean {
  return status === 404 || status === 501
}

/**
 * Whether to serve SSH here over the API once `/ssh` answered `status`:
 * where the server carries no SSH (`carriesNoSsh`) and has the workspace,
 * since a server with SSH answers 404 for a workspace it lacks too. A
 * request that fails on the way says so as any unreachable server does.
 */
export async function servesOverHttp(
  client: DaemonClient,
  workspace: string,
  status: number | null,
): Promise<boolean> {
  if (!carriesNoSsh(status)) return false
  let r: Response
  try {
    r = await client.request('GET', `/v1/workspaces/${encodeURIComponent(workspace)}`)
  } catch (error) {
    // fetch fails with a TypeError; the client words a remote server's failures itself.
    throw error instanceof TypeError ? requestFailed(client.settings.url, error) : error
  }
  await r.body?.cancel()
  return r.ok
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Say what failed on stderr: stdout carries the SSH connection itself
 * while this proxy serves it, and any other bytes there would break it.
 */
function note(what: string, error: unknown): void {
  process.stderr.write(`mirage ssh-proxy: ${what}: ${errorText(error)}\n`)
}

/**
 * `write`'s answer, or false once `signal` aborts, at once if it has: a
 * write waiting on a client that stopped reading holds up no stopped line,
 * while a running line still waits for it.
 */
function unlessStopped(write: Promise<boolean>, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const stopped = (): void => {
      resolve(false)
    }
    if (signal.aborted) stopped()
    else signal.addEventListener('abort', stopped, { once: true })
    void write.then(
      (written) => {
        signal.removeEventListener('abort', stopped)
        resolve(written)
      },
      (error: unknown) => {
        logger.debug('a write to the channel failed: %s', error)
        signal.removeEventListener('abort', stopped)
        resolve(false)
      },
    )
  })
}

/** What an error answer says, as Mirage's server words it or as `{detail}`. */
function reasonOf(status: number, text: string): string {
  try {
    const detail = (JSON.parse(text) as { detail?: unknown } | null)?.detail
    if (typeof detail === 'string') return detail
  } catch (error) {
    // Not JSON: Mirage's own wording, or the text as it came.
    logger.debug('error body is not JSON: %s', error)
  }
  return `error ${String(status)}: ${errorMessage(text)}`
}

class Refused extends Error {}

/**
 * Ends a connection on SIGHUP, as OpenSSH ends its ProxyCommand: an end, not
 * a failure, so nothing is said of it. Destroyed without an error, a socket
 * over stdio reports an AbortError.
 */
class HungUp extends Error {}

/** A workspace's sessions and lines over its server's HTTP API, as this CLI's login. */
class WorkspaceApi {
  private readonly base: string

  constructor(
    private readonly client: DaemonClient,
    workspace: string,
  ) {
    this.base = `/v1/workspaces/${encodeURIComponent(workspace)}`
  }

  private async answer(r: Response): Promise<unknown> {
    if (!r.ok) throw new Refused(reasonOf(r.status, await r.text()))
    const text = await r.text()
    return text === '' ? {} : (JSON.parse(text) as unknown)
  }

  /** A new session of the workspace's own, as the caller's: its id. */
  async open(): Promise<string> {
    const r = await this.client.request('POST', `${this.base}/sessions`, { body: '{}' })
    const id = ((await this.answer(r)) as { session_id?: unknown }).session_id
    if (typeof id !== 'string') throw new Refused('the server opened no session')
    return id
  }

  async close(sessionId: string): Promise<void> {
    const r = await this.client.request(
      'DELETE',
      `${this.base}/sessions/${encodeURIComponent(sessionId)}`,
    )
    if (!r.ok && r.status !== 404) await this.answer(r)
  }

  /** The session's working directory, for the prompt; `/` if the server lists none. */
  async cwd(sessionId: string): Promise<string> {
    const r = await this.client.request('GET', `${this.base}/sessions`)
    const items = ((await this.answer(r)) as { items?: unknown }).items
    const found = Array.isArray(items)
      ? (items as { session_id?: unknown; cwd?: unknown }[]).find((s) => s.session_id === sessionId)
      : undefined
    return typeof found?.cwd === 'string' ? found.cwd : '/'
  }

  /** Stop the session's running line; resolves once the server has. */
  async cancel(sessionId: string): Promise<void> {
    const r = await this.client.request(
      'POST',
      `${this.base}/sessions/${encodeURIComponent(sessionId)}/cancel`,
    )
    await this.answer(r)
  }

  /**
   * Run `command` in the session, its output to `send` as it comes, its
   * input from `stdin` if given: the line's exit status, `INTERRUPTED_STATUS`
   * once `signal` stops it.
   */
  async run(
    sessionId: string,
    command: string,
    stdin: AsyncIterable<Uint8Array> | undefined,
    send: (data: Uint8Array, stderr: boolean) => Promise<void>,
    signal: AbortSignal,
  ): Promise<number> {
    const path = `${this.base}/shell?session_id=${encodeURIComponent(sessionId)}&stream=true`
    const payload = { command }
    const r =
      stdin === undefined
        ? await this.client.request('POST', path, {
            body: JSON.stringify(payload),
            signal,
            timeoutMs: null,
          })
        : await this.client.requestUpload(
            'POST',
            path,
            payload,
            { name: 'stdin', data: stdin },
            signal,
          )
    if (r.status === 499) return INTERRUPTED_STATUS
    if (!r.ok) throw new Refused(reasonOf(r.status, await r.text()))
    if (r.body === null) throw new Refused('the server sent no output for the line')
    const done = await consumeStream(
      r.body,
      (data) => send(data, false),
      (data) => send(data, true),
    )
    if (done.status === 'canceled') return INTERRUPTED_STATUS
    if (done.status === 'failed') throw new Refused(`the line failed: ${String(done.error)}`)
    const refused = decisionLine(decisionOf(done.result))
    if (refused !== '') await send(encoder.encode(refused), true)
    return exitCodeFromResponse(done.result)
  }
}

/**
 * One SSH session channel, as one session of the workspace's own on its
 * server, opened over the API as it starts and closed as it ends: a fresh
 * one per channel, as sshd gives each a process of its own. A command
 * channel runs its line with the channel's input as stdin; a shell channel
 * reads lines until `exit` or end of input, with a prompt on a terminal,
 * and its lines read no input, since the shell itself reads the channel.
 * A closed channel stops its running line on the server, since nothing is
 * left to read the line's output.
 */
class HttpChannel {
  private readonly input: ChannelInput
  private readonly output: ChannelOutput
  private sessionId = ''
  private lost = false
  private stopLine: (() => void) | null = null

  constructor(
    private readonly api: WorkspaceApi,
    private readonly channel: ServerChannel,
    private readonly tty: boolean,
    private readonly gone: AbortSignal,
  ) {
    this.input = new ChannelInput(channel, tty)
    this.output = new ChannelOutput(channel, tty)
  }

  /** A signal request from the client, delivered like Ctrl-C. */
  signal(): void {
    this.input.interruptReceived()
  }

  /** Whether the channel closed, read fresh across an await. */
  private dropped(): boolean {
    return this.lost
  }

  private async say(text: string): Promise<void> {
    await this.output.write(encoder.encode(text), true)
  }

  /** Serve the channel to its end; resolves once its session is deleted. */
  async serve(command: string | null): Promise<void> {
    this.input.start()
    // ssh2 holds a channel's close until its input is read out, and a
    // shell stops reading what's typed past its buffer: the connection's
    // own close ends the channel too, its input with it.
    const drop = (): void => {
      if (this.lost) return
      this.lost = true
      this.stopLine?.()
      this.input.close()
    }
    this.channel.once('close', drop)
    this.gone.addEventListener('abort', drop, { once: true })
    if (this.gone.aborted) drop()
    let status = 1
    try {
      this.sessionId = await this.api.open()
      // A channel that closed while its session opened runs nothing.
      if (!this.dropped()) {
        status = command !== null ? await this.run(command, true) : await this.repl()
      }
    } catch (error) {
      await this.say(`mirage: ${errorText(error)}\n`)
    } finally {
      this.gone.removeEventListener('abort', drop)
      this.input.close()
      if (this.sessionId !== '') {
        await this.api.close(this.sessionId).catch((error: unknown) => {
          note('closing the session failed', error)
        })
      }
    }
    if (!this.dropped()) {
      this.channel.exit(status)
      this.channel.end()
    }
  }

  /**
   * Run one line, its output streamed. Ctrl-C, a signal request or the
   * channel closing stops it on the server, with status 130, and the run
   * ends once the server has stopped it, so the stop never reaches the
   * channel's next line.
   */
  private async run(line: string, stdin: boolean): Promise<number> {
    const stop = new AbortController()
    const cancel: { sent: Promise<void> | null } = { sent: null }
    const halt = (): void => {
      stop.abort()
      cancel.sent ??= this.api.cancel(this.sessionId).catch((error: unknown) => {
        note('cancelling the line failed', error)
      })
    }
    this.stopLine = halt
    this.input.onInterrupt(halt)
    try {
      return await this.api.run(
        this.sessionId,
        line,
        stdin ? channelStdin(this.input) : undefined,
        async (data, stderr) => {
          if (!(await unlessStopped(this.output.write(data, stderr), stop.signal))) halt()
        },
        stop.signal,
      )
    } catch (error) {
      if (stop.signal.aborted) {
        // Queued for the terminal, never waited on: the line has stopped.
        if (this.tty && !this.dropped()) {
          await unlessStopped(this.output.write(encoder.encode('^C\n')), stop.signal)
        }
        return INTERRUPTED_STATUS
      }
      if (error instanceof Refused) {
        await this.say(`mirage: ${error.message}\n`)
        return 1
      }
      throw error
    } finally {
      this.input.onInterrupt(null)
      this.stopLine = null
      // Ends an upload of the channel's input the line no longer reads.
      stop.abort()
      if (cancel.sent !== null) await cancel.sent
    }
  }

  /** Read and run lines until `exit` or end of input. */
  private async repl(): Promise<number> {
    let status = 0
    let cwd = this.tty ? await this.api.cwd(this.sessionId) : '/'
    while (!this.dropped()) {
      if (this.tty) await this.output.write(encoder.encode(prompt(cwd)))
      const item = await this.input.readline()
      if (this.dropped()) return status
      if (item === Mark.LIMIT) {
        await this.say('mirage: shell input line too long\n')
        return 1
      }
      if (item === Mark.EOF) {
        if (this.tty) await this.output.write(encoder.encode('logout\n'))
        return status
      }
      if (item === Mark.INTERRUPT) {
        if (this.tty) await this.output.write(encoder.encode('^C\n'))
        status = INTERRUPTED_STATUS
        continue
      }
      const line = decoder.decode(item).replace(/[\r\n]+$/, '')
      if (line.trim() === '') continue
      status = await this.run(line, false)
      if (endsShell(line)) return status
      if (this.tty && !this.dropped()) cwd = await this.api.cwd(this.sessionId)
    }
    return status
  }
}

/** Refuse a channel with `message` on its stderr. */
function refuse(channel: ServerChannel, message: string): void {
  channel.stderr.write(`${message}\n`)
  channel.exit(1)
  channel.end()
}

/** A request's accept or reject, which ssh2 passes only when the client asked for a reply. */
type Reply = (() => void) | undefined

function serveConnection(
  conn: Connection,
  api: WorkspaceApi,
  workspace: string,
  served: (channel: Promise<void>) => void,
): void {
  // The login that reaches the server is this CLI's own, sent with every
  // call: the SSH login, which only comes from this process's own
  // client, need only name the workspace.
  const closed = new AbortController()
  conn.once('close', () => {
    closed.abort()
  })
  conn.on('authentication', (ctx) => {
    if (ctx.username === workspace) ctx.accept()
    else ctx.reject([])
  })
  conn.on('ready', () => {
    conn.on('tcpip', (_accept, reject) => {
      reject()
    })
    conn.on('session', (accept) => {
      const session = accept()
      let tty = false
      let open: HttpChannel | null = null
      const start = (channel: ServerChannel, command: string | null): void => {
        open = new HttpChannel(api, channel, tty, closed.signal)
        served(open.serve(command))
      }
      // OpenSSH asks no reply to env, window-change and signal requests.
      session.on('pty', (acceptPty: Reply) => {
        tty = true
        acceptPty?.()
      })
      session.on('env', (_acceptEnv: Reply, rejectEnv: Reply) => {
        rejectEnv?.()
      })
      session.on('window-change', (acceptResize: Reply) => {
        acceptResize?.()
      })
      session.on('signal', (acceptSignal: Reply) => {
        acceptSignal?.()
        open?.signal()
      })
      session.on('shell', (acceptShell) => {
        start(acceptShell(), null)
      })
      session.on('exec', (acceptExec, _reject, info) => {
        start(acceptExec(), info.command)
      })
      // Refused outright, so an SFTP client fails at once rather than
      // waiting on a channel that never answers it.
      session.on('sftp', (_acceptSftp, rejectSftp) => {
        rejectSftp()
      })
      session.on('subsystem', (acceptSubsystem, _reject, info) => {
        refuse(acceptSubsystem(), `mirage: unsupported subsystem: ${info.name}`)
      })
    })
  })
  conn.on('error', (error) => {
    if (!(error instanceof HungUp)) note('connection error', error)
  })
}

/**
 * Serve SSH on `socket` here, for a server that carries none of its own
 * (`carriesNoSsh`): each session channel is a session of the workspace's
 * own on the server, and each line runs as `POST /shell` with this CLI's
 * login, so it runs as the server runs any of the caller's lines, under
 * what the server lets them reach. Resolves once the connection has ended
 * and each of its channels has stopped its line and deleted its session.
 */
export async function serveSshOverHttp(opts: {
  client: DaemonClient
  workspace: string
  socket: Duplex
  hostKey: string
}): Promise<void> {
  const { client, workspace, socket, hostKey } = opts
  const api = new WorkspaceApi(client, workspace)
  const channels: Promise<void>[] = []
  const ended = new Promise<void>((resolve) => {
    socket.once('close', resolve)
  })
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (conn) => {
    serveConnection(conn, api, workspace, (channel) =>
      channels.push(
        channel.catch((error: unknown) => {
          note('serving a channel failed', error)
        }),
      ),
    )
  })
  server.injectSocket(socket as Parameters<typeof server.injectSocket>[0])
  await ended
  await Promise.all(channels)
}

/**
 * Carry SSH to `workspace` on stdio through the server's `/ssh` route, or
 * serve it here over the server's API where the server carries no SSH of
 * its own (`serveHere`), on `socket` in place of stdio if given.
 */
export async function proxySsh(
  client: DaemonClient,
  workspace: string,
  socket?: Duplex,
): Promise<void> {
  const base = client.settings.url
  const token = await client.token()
  const url = `ws${base.slice('http'.length)}/v1/workspaces/${encodeURIComponent(workspace)}/ssh`
  const headers: Record<string, string> =
    token === ''
      ? client.teamHeader()
      : { ...client.teamHeader(), Authorization: `Bearer ${token}` }
  const { TunnelConnectFailed, TunnelRefused, relaySsh } =
    await import('@struktoai/mirage-server/ssh/relay')
  try {
    await relaySsh(url, headers)
  } catch (error) {
    if (error instanceof TunnelRefused) {
      // A server that carries no SSH of its own is served SSH here, over
      // its API: the relay read nothing of stdin before it was refused.
      if (await servesOverHttp(client, workspace, error.status)) {
        await serveHere(client, workspace, socket)
        return
      }
      fail(`ssh-proxy: ${error.message}`)
    }
    if (error instanceof TunnelConnectFailed) throw requestFailed(base, error)
    throw error
  }
}

/**
 * Serve SSH on stdio here, each line over the server's API, with this
 * machine's Mirage host key. OpenSSH ends its ProxyCommand with SIGHUP,
 * which ends the connection, so each channel still stops its line and
 * deletes its session before the process exits.
 */
async function serveHere(
  client: DaemonClient,
  workspace: string,
  socket: Duplex = Duplex.from({ readable: process.stdin, writable: process.stdout }),
): Promise<void> {
  const [{ loadHostKey }, { defaultSSHDir }, { HOST_KEY_NAME }] = await Promise.all([
    import('@struktoai/mirage-server/ssh/keys'),
    import('@struktoai/mirage-server/ssh/config'),
    import('@struktoai/mirage-server/ssh/constants'),
  ])
  const hostKey = await loadHostKey(join(defaultSSHDir(), HOST_KEY_NAME), ssh2.utils)
  const hangUp = (): void => {
    socket.destroy(new HungUp('ssh hung up'))
  }
  process.once('SIGHUP', hangUp)
  try {
    await serveSshOverHttp({ client, workspace, socket, hostKey })
  } finally {
    process.off('SIGHUP', hangUp)
  }
}
