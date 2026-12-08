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

import type { Duplex } from 'node:stream'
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
import type { DaemonClient } from './client.ts'
import { errorMessage, exitCodeFromResponse } from './output.ts'
import { consumeStream, decisionOf } from './stream.ts'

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
 * since a server with SSH answers 404 for a workspace it lacks too.
 */
export async function servesOverHttp(
  client: DaemonClient,
  workspace: string,
  status: number | null,
): Promise<boolean> {
  if (!carriesNoSsh(status)) return false
  const r = await client.request('GET', `/v1/workspaces/${encodeURIComponent(workspace)}`)
  await r.body?.cancel()
  return r.ok
}

/** What an error answer says, as Mirage's server words it or as `{detail}`. */
function reasonOf(status: number, text: string): string {
  try {
    const detail = (JSON.parse(text) as { detail?: unknown } | null)?.detail
    if (typeof detail === 'string') return detail
  } catch {
    // Not JSON: Mirage's own wording, or the text as it came.
  }
  return `error ${String(status)}: ${errorMessage(text)}`
}

class Refused extends Error {}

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

  async cancel(sessionId: string): Promise<void> {
    await this.client.request(
      'POST',
      `${this.base}/sessions/${encodeURIComponent(sessionId)}/cancel`,
    )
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
 */
class HttpChannel {
  private readonly input: ChannelInput
  private readonly output: ChannelOutput
  private sessionId = ''
  private lost = false

  constructor(
    private readonly api: WorkspaceApi,
    private readonly channel: ServerChannel,
    private readonly tty: boolean,
  ) {
    this.input = new ChannelInput(channel, tty)
    this.output = new ChannelOutput(channel, tty)
  }

  /** A signal request from the client, delivered like Ctrl-C. */
  signal(): void {
    this.input.interruptReceived()
  }

  /** Whether the connection dropped, read fresh across an await. */
  private dropped(): boolean {
    return this.lost
  }

  private async say(text: string): Promise<void> {
    await this.output.write(encoder.encode(text), true)
  }

  async serve(command: string | null): Promise<void> {
    this.input.start()
    this.channel.once('close', () => {
      this.lost = true
    })
    let status = 1
    try {
      this.sessionId = await this.api.open()
      status = command !== null ? await this.run(command, true) : await this.repl()
    } catch (error) {
      await this.say(`mirage: ${error instanceof Error ? error.message : String(error)}\n`)
    } finally {
      this.input.close()
      if (this.sessionId !== '') {
        await this.api.close(this.sessionId).catch((error: unknown) => {
          console.debug('ssh: closing the session failed', error)
        })
      }
    }
    if (!this.dropped()) {
      this.channel.exit(status)
      this.channel.end()
    }
  }

  /** Run one line, its output streamed; Ctrl-C stops it, with status 130. */
  private async run(line: string, stdin: boolean): Promise<number> {
    const stop = new AbortController()
    this.input.onInterrupt(() => {
      stop.abort()
      this.api.cancel(this.sessionId).catch((error: unknown) => {
        console.debug('ssh: cancelling the line failed', error)
      })
    })
    try {
      return await this.api.run(
        this.sessionId,
        line,
        stdin ? channelStdin(this.input) : undefined,
        async (data, stderr) => {
          if (!(await this.output.write(data, stderr))) stop.abort()
        },
        stop.signal,
      )
    } catch (error) {
      if (stop.signal.aborted) {
        if (this.tty && !this.dropped()) await this.output.write(encoder.encode('^C\n'))
        return INTERRUPTED_STATUS
      }
      if (error instanceof Refused) {
        await this.say(`mirage: ${error.message}\n`)
        return 1
      }
      throw error
    } finally {
      this.input.onInterrupt(null)
      // Ends an upload of the channel's input the line no longer reads.
      stop.abort()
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

function serveConnection(conn: Connection, api: WorkspaceApi, workspace: string): void {
  // The login that reaches the server is this CLI's own, sent with every
  // call: the SSH login, which only comes from this process's own
  // client, need only name the workspace.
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
      session.on('pty', (acceptPty) => {
        tty = true
        acceptPty()
      })
      // OpenSSH asks no reply to an env request, and ssh2 then passes no reject.
      session.on(
        'env',
        (_acceptEnv: (() => void) | undefined, rejectEnv: (() => void) | undefined) => {
          rejectEnv?.()
        },
      )
      session.on('window-change', (acceptResize) => {
        acceptResize()
      })
      session.on('signal', (acceptSignal) => {
        acceptSignal()
        open?.signal()
      })
      session.on('shell', (acceptShell) => {
        open = new HttpChannel(api, acceptShell(), tty)
        void open.serve(null)
      })
      session.on('exec', (acceptExec, _reject, info) => {
        open = new HttpChannel(api, acceptExec(), tty)
        void open.serve(info.command)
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
    console.debug('ssh: connection error', error)
  })
}

/**
 * Serve SSH on `socket` here, for a server that carries none of its own
 * (`carriesNoSsh`): each session channel is a session of the workspace's
 * own on the server, and each line runs as `POST /shell` with this CLI's
 * login, so it runs as the server runs any of the caller's lines, under
 * what the server lets them reach. Resolves once the connection ends.
 */
export async function serveSshOverHttp(opts: {
  client: DaemonClient
  workspace: string
  socket: Duplex
  hostKey: string
}): Promise<void> {
  const { client, workspace, socket, hostKey } = opts
  const api = new WorkspaceApi(client, workspace)
  const ended = new Promise<void>((resolve) => {
    socket.once('close', resolve)
  })
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (conn) => {
    serveConnection(conn, api, workspace)
  })
  server.injectSocket(socket as Parameters<typeof server.injectSocket>[0])
  await ended
}
