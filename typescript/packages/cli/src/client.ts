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

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, openSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { join } from 'node:path'
import {
  ReadableStream,
  type ReadableStreamDefaultReader,
  type ReadableStreamReadResult,
} from 'node:stream/web'
import { debuglog } from 'node:util'
import { AuthMode } from '@struktoai/mirage-server/auth/config'
import {
  defaultTokenFile,
  ensureTokenFile,
  readTokenFile,
} from '@struktoai/mirage-server/auth/storage'
import { readDaemonTable, validateDaemonTable } from '@struktoai/mirage-server/daemon_config'
import { traceHeaders } from '@struktoai/mirage-server/env'
import { mirageHome } from '@struktoai/mirage-server/paths'

import { TEAM_HEADER } from './constants.ts'
import { ENV_AUTH_MODE, ENV_AUTH_TOKEN, ENV_DAEMON_PORT, ENV_IDLE_GRACE_SECONDS } from './env.ts'
import { LoginError, freshToken, loginCommand, loginPath, readLogin } from './credentials.ts'
import { errorOf } from './output.ts'
import { isLocalUrl, loadDaemonSettings, type DaemonSettings } from './settings.ts'

// What a server on its way out says: the code of the error it answers a
// request with, and its status at `/v1/daemon/ready`.
const SHUTTING_DOWN = 'shutting_down'

const logger = { debug: debuglog('mirage') }

/** The request could not reach the daemon, or the local daemon did not come up. */
export class DaemonUnreachable extends Error {
  override readonly name = 'DaemonUnreachable'
}

export function requestFailed(url: string, cause: unknown): DaemonUnreachable {
  return new DaemonUnreachable(`Request to ${new URL(url).origin} failed`, { cause })
}

function withResponseBody(source: Response, body: Response['body']): Response {
  const response = new Response(body, source)
  const clone = response.clone.bind(response)
  return Object.defineProperties(response, {
    url: { value: source.url },
    redirected: { value: source.redirected },
    type: { value: source.type },
    headers: { value: source.headers },
    clone: { value: () => withResponseBody(source, clone().body) },
  })
}

export class DaemonClient {
  readonly settings: DaemonSettings
  private refreshing: Promise<string> | undefined
  /** The last login token this client sent. */
  held = ''
  // A local daemon this client may start: one that exited idle after
  // answering it is started again for the next request.
  private maySpawn = false

  constructor(settings: DaemonSettings) {
    this.settings = settings
  }

  /**
   * The bearer token to send: the settings' own, else the login's,
   * refreshed when it is about to end; empty when there is none. The client
   * stays bound to the login it started with. That login is read from its
   * file each time, so a refresh made by another process is shared, while
   * `mirage logout` or a new login stops this one; requests sent at once
   * share one read, so they refresh it once. The token sent is kept as
   * `held`. Throws `LoginError` when the login ended or changed, or cannot
   * give a token.
   */
  async token(): Promise<string> {
    const login = this.settings.login
    if (this.settings.authToken !== '' || login === undefined) {
      this.held = this.settings.authToken
      return this.held
    }
    this.refreshing ??= (async () => {
      const path = loginPath(this.settings.context)
      const stored = readLogin(path)
      if (stored?.url !== login.url) {
        throw new LoginError(
          `not logged in to ${login.url} any more; run \`${loginCommand(login.url, this.settings.context)}\``,
        )
      }
      if (stored.logged_in_at !== login.logged_in_at) {
        throw new LoginError(`the login to ${login.url} changed; run the command again`)
      }
      this.held = await freshToken(stored, path)
      return this.held
    })().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  /** The header naming the team the login acts in; empty when it names none. */
  teamHeader(): Record<string, string> {
    const team = this.settings.team
    return team !== undefined && team !== '' ? { [TEAM_HEADER]: team } : {}
  }

  private async headers(extra?: Record<string, string>): Promise<Record<string, string>> {
    const h: Record<string, string> = {
      ...traceHeaders(process.env),
      ...this.teamHeader(),
      ...extra,
    }
    const token = await this.token()
    if (token !== '') h.Authorization = `Bearer ${token}`
    return h
  }

  /**
   * Send a request to the daemon. A daemon this client may start can exit
   * idle between two of its requests, or as one reaches it. One that refuses
   * the connection, or answers that it is shutting down, did nothing with
   * the request: once it is gone a daemon is started in its place, and a
   * request whose body can be sent twice goes once more. One that drops the
   * connection may have taken the request first, so only an `idempotent`
   * request goes again: one that does the same sent twice, as a create that
   * names its workspace does.
   */
  async request(
    method: string,
    path: string,
    given: RequestInit & { timeoutMs?: number | null; idempotent?: boolean } = {},
  ): Promise<Response> {
    const { idempotent = false, ...init } = given
    const resend = this.maySpawn && DaemonClient.resendable(init.body)
    let answer: Response | undefined
    try {
      answer = await this.send(method, path, init)
    } catch (err) {
      const again =
        resend &&
        (DaemonClient.refused(err) ||
          (DaemonClient.dropped(err) && idempotent && (await this.gone())))
      if (!again) throw err
    }
    if (
      answer !== undefined &&
      !(resend && (await DaemonClient.shuttingDown(answer)) && (await this.gone()))
    ) {
      return answer
    }
    await this.ensureRunning()
    return this.send(method, path, init)
  }

  /** Whether a body can be sent again: none, text or bytes, not a stream. */
  private static resendable(body: RequestInit['body']): boolean {
    return (
      body === undefined ||
      body === null ||
      typeof body === 'string' ||
      body instanceof Uint8Array ||
      body instanceof ArrayBuffer
    )
  }

  /** Whether a fetch failed because nothing accepted its connection. */
  private static refused(err: unknown): boolean {
    return DaemonClient.failed(err) === 'ECONNREFUSED'
  }

  /** Whether a fetch failed because its connection dropped before an answer. */
  private static dropped(err: unknown): boolean {
    const code = DaemonClient.failed(err)
    return code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET'
  }

  /** The code of what failed a fetch, undefined when it names none. */
  private static failed(err: unknown): string | undefined {
    if (!(err instanceof TypeError)) return undefined
    const cause: unknown = err.cause
    return cause instanceof Error ? (cause as NodeJS.ErrnoException).code : undefined
  }

  private async fetch(path: string, init: RequestInit): Promise<Response> {
    const url = this.settings.url + path
    if (isLocalUrl(this.settings.url)) return fetch(url, init)
    let response: Response
    try {
      response = await fetch(url, init)
    } catch (err) {
      throw this.remoteError(err)
    }
    const upstream = response.body
    if (upstream === null) return response
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const body = new ReadableStream(
      {
        type: 'bytes',
        pull: async (controller) => {
          const active = (reader ??= upstream.getReader())
          let chunk: ReadableStreamReadResult<Uint8Array>
          try {
            chunk = await active.read()
          } catch (err) {
            active.releaseLock()
            throw this.remoteError(err)
          }
          if (chunk.done) {
            active.releaseLock()
            controller.close()
            controller.byobRequest?.respond(0)
          } else {
            controller.enqueue(chunk.value)
          }
        },
        cancel: async (reason: unknown) => {
          if (reader === undefined) {
            await upstream.cancel(reason)
            return
          }
          try {
            await reader.cancel(reason)
          } finally {
            reader.releaseLock()
          }
        },
      },
      { highWaterMark: 0 },
    )
    return withResponseBody(response, body)
  }

  private remoteError(err: unknown): unknown {
    const code = DaemonClient.failed(err)
    const aborted = err instanceof DOMException && err.name === 'AbortError'
    return (code !== undefined && code !== 'ERR_INVALID_URL') || aborted
      ? requestFailed(this.settings.url, err)
      : err
  }

  /** Whether the daemon answered that it is shutting down. */
  private static async shuttingDown(answer: Response): Promise<boolean> {
    if (answer.status !== 503) return false
    return errorOf(await answer.clone().text())?.code === SHUTTING_DOWN
  }

  /**
   * Whether a daemon on its way out is gone within `timeoutMs`, so another
   * can take its port. True at once when none is going: nothing listens, or
   * the daemon there serves.
   */
  private async gone(timeoutMs = 30_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (await this.going()) {
      if (Date.now() >= deadline) return false
      await new Promise((r) => setTimeout(r, 50))
    }
    return true
  }

  /**
   * Whether the daemon on the port is on its way out: it says it is shutting
   * down, or holds the port without answering. A daemon another command
   * started in its place says it is ready.
   */
  private async going(): Promise<boolean> {
    const headers = await this.headers()
    const ctrl = new AbortController()
    const t = setTimeout(() => {
      ctrl.abort()
    }, 500)
    let said: string
    try {
      const r = await fetch(this.settings.url + '/v1/daemon/ready', {
        headers,
        signal: ctrl.signal,
      })
      said = await r.text()
    } catch (err) {
      logger.debug('the daemon did not say whether it is ready: %s', err)
      return await this.listening()
    } finally {
      clearTimeout(t)
    }
    let body: unknown
    try {
      body = JSON.parse(said)
    } catch (err) {
      logger.debug("the daemon's readiness is not JSON: %s", err)
      return false
    }
    return (
      body !== null &&
      typeof body === 'object' &&
      (body as { status?: unknown }).status === SHUTTING_DOWN
    )
  }

  private async send(
    method: string,
    path: string,
    init: RequestInit & { timeoutMs?: number | null },
  ): Promise<Response> {
    const { timeoutMs = 60_000, ...rest } = init
    const headers: Record<string, string> = {
      ...(await this.headers()),
      ...((rest.headers ?? {}) as Record<string, string>),
    }
    if (rest.body !== undefined && headers['Content-Type'] === undefined) {
      headers['Content-Type'] = 'application/json'
    }
    if (timeoutMs === null) return this.fetch(path, { ...rest, method, headers })
    const ctrl = new AbortController()
    const t = setTimeout(() => {
      ctrl.abort()
    }, timeoutMs)
    try {
      return await this.fetch(path, {
        ...rest,
        method,
        headers,
        signal: ctrl.signal,
      })
    } finally {
      clearTimeout(t)
    }
  }

  /**
   * Send a JSON `request` part and then `part`, streamed from its data
   * as it is read, as one multipart body. There is no overall timeout,
   * since the upload lasts as long as its input; `signal` aborts it.
   */
  async requestUpload(
    method: string,
    path: string,
    request: Record<string, unknown>,
    part: { name: string; data: AsyncIterable<Uint8Array> },
    signal?: AbortSignal,
  ): Promise<Response> {
    const boundary = `mirage-${randomUUID()}`
    const text = new TextEncoder()
    const head = text.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="request"; filename="request.json"\r\n` +
        `Content-Type: application/json\r\n\r\n${JSON.stringify(request)}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${part.name}.bin"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
    )
    const tail = text.encode(`\r\n--${boundary}--\r\n`)
    async function* parts(): AsyncGenerator<Uint8Array> {
      yield head
      for await (const chunk of part.data) yield chunk
      yield tail
    }
    return this.fetch(path, {
      method,
      headers: await this.headers({
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      }),
      body: ReadableStream.from(parts()),
      duplex: 'half',
      ...(signal !== undefined ? { signal } : {}),
    } as RequestInit)
  }

  async isReachable(timeoutMs = 500): Promise<boolean> {
    const headers = await this.headers()
    const ctrl = new AbortController()
    const t = setTimeout(() => {
      ctrl.abort()
    }, timeoutMs)
    try {
      const r = await fetch(this.settings.url + '/v1/health', {
        headers,
        signal: ctrl.signal,
      })
      return r.status === 200
    } catch {
      return false
    } finally {
      clearTimeout(t)
    }
  }

  /**
   * Wait for the local daemon, optionally spawning it. `timeoutMs` is how
   * long a daemon that holds the port, or the spawned one, has to answer
   * `/v1/health`. A spawned daemon that exits first ends the wait, unless
   * another daemon already holds the port. Commands use their actual request
   * to reach remote servers.
   */
  async ensureRunning(opts: { allowSpawn?: boolean; timeoutMs?: number } = {}): Promise<void> {
    const allowSpawn = opts.allowSpawn ?? true
    const timeoutMs = opts.timeoutMs ?? 30_000
    if (!isLocalUrl(this.settings.url)) return
    this.maySpawn ||= allowSpawn
    if (await this.isReachable()) return
    if (await this.listening()) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await this.isReachable(1000)) {
          // The daemon another command spawned may have written the token
          // after these settings were read.
          if (this.settings.authToken === '' && this.settings.login === undefined) {
            this.settings.authToken = readTokenFile(defaultTokenFile()) ?? ''
          }
          return
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      throw new DaemonUnreachable(
        `daemon at ${this.settings.url} accepts connections but did not answer /v1/health within ${String(timeoutMs)}ms`,
      )
    }
    if (!allowSpawn) {
      throw new DaemonUnreachable(
        `daemon not reachable at ${this.settings.url}; run \`mirage workspace create CONFIG.yaml\` to spawn one`,
      )
    }
    const daemon = this.spawnDaemon()
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await this.isReachable(300)) return
      // Gone without answering: a crash, or a bind lost to a daemon another
      // command spawned, which holds the port and is waited for.
      const code = daemon.exitCode ?? daemon.signalCode
      if (code !== null && !(await this.listening())) {
        throw new DaemonUnreachable(
          `daemon exited with code ${String(code)} before answering /v1/health; see ${join(mirageHome(), 'daemon.log')}`,
        )
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new DaemonUnreachable(
      `daemon spawned but did not answer /v1/health within ${String(timeoutMs)}ms`,
    )
  }

  /** Whether anything accepts a connection on the daemon's port. */
  private listening(): Promise<boolean> {
    return new Promise((resolve) => {
      const sock = connect({ host: new URL(this.settings.url).hostname, port: this.portFromUrl() })
      const done = (up: boolean): void => {
        sock.destroy()
        resolve(up)
      }
      sock.setTimeout(300)
      sock.once('connect', () => {
        done(true)
      })
      sock.once('timeout', () => {
        done(false)
      })
      sock.once('error', (err) => {
        logger.debug("nothing accepts on the daemon's port: %s", err)
        done(false)
      })
    })
  }

  private spawnDaemon(): ChildProcess {
    const table = readDaemonTable(mirageHome())
    validateDaemonTable(table)
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') env[k] = v
    }
    env[ENV_DAEMON_PORT] = String(this.resolvePort(table))
    if ((env[ENV_IDLE_GRACE_SECONDS] ?? '') === '') {
      env[ENV_IDLE_GRACE_SECONDS] = String(this.settings.idleGraceSeconds)
    }
    if (this.settings.authToken === '') {
      this.settings.authToken = ensureTokenFile(defaultTokenFile())
    }
    env[ENV_AUTH_TOKEN] = this.settings.authToken
    if ((env[ENV_AUTH_MODE] ?? '') === '' && (table.auth_mode ?? '') === '') {
      env[ENV_AUTH_MODE] = AuthMode.Local
    }
    const logDir = mirageHome()
    mkdirSync(logDir, { recursive: true })
    const out = openSync(join(logDir, 'daemon.log'), 'a')
    const daemonEntry = createRequire(import.meta.url).resolve(
      '@struktoai/mirage-server/bin/daemon',
    )
    if (!existsSync(daemonEntry)) {
      throw new Error(
        `daemon binary not found at ${daemonEntry}; reinstall @struktoai/mirage-server`,
      )
    }
    const child = spawn(process.execPath, [daemonEntry], {
      env,
      detached: true,
      stdio: ['ignore', out, out],
    })
    child.on('error', (err) => {
      console.error('failed to spawn daemon:', err)
    })
    child.unref()
    return child
  }

  private resolvePort(table: Record<string, string>): number {
    const envPort = process.env[ENV_DAEMON_PORT]
    if (envPort !== undefined && envPort !== '') return Number(envPort)
    const configPort = table.port
    if (configPort !== undefined && configPort !== '') return Number(configPort)
    return this.portFromUrl()
  }

  private portFromUrl(): number {
    const u = new URL(this.settings.url)
    return Number(u.port) || 8765
  }
}

export function makeClient(): DaemonClient {
  return new DaemonClient(loadDaemonSettings())
}
