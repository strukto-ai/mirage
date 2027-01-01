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

import type {
  CallToolResult,
  Client,
  ClientOptions,
  DiscoverResult,
  FetchLike,
  GetPromptResult,
  JSONRPCMessage,
  PriorDiscovery,
  Prompt,
  ReadResourceResult,
  Resource,
  ResourceTemplateType,
  StreamableHTTPClientTransport,
  Tool,
  Transport,
  TransportSendOptions,
} from '@modelcontextprotocol/client'
import { GrantTokenManager } from '../../auth/oauth/grant.ts'
import type { MCPConfig } from './config.ts'
import {
  CANCEL_NOTICE_SECONDS,
  CLOSE_TIMEOUT,
  DISCOVER_SECONDS,
  MAX_PAGES,
  MAX_REPLY,
  REPLY_ENCODING,
  REPLY_TOO_LARGE,
  SKILLS_EXTENSION,
  TIMEOUT,
} from './constants.ts'
import { ListSkillsResult, type ListSkillsRequest, type Skill } from './types.ts'
import type { MachineHandle } from '../../machine/handle.ts'
import { isPipeTransport, type PipeTransport } from '../../machine/mixin.ts'
import type { MachinePipe } from '../../machine/types.ts'
import { failOperation, operationSpan } from '../../observe/trace.ts'
import { shellJoin } from '../../shell/join.ts'
import type { JsonValue } from '../../types.ts'
import { ABORT_JOIN_MS } from '../../utils/constants.ts'
import { authHeaders } from '../../auth/http.ts'
import { concat } from '../../stdlib/bytes.ts'
import { isRecord } from '../../utils/records.ts'
import { VERSION } from '../../version.ts'
import { BackendClient } from '../api/base.ts'
import { getLogger } from '../../utils/log.ts'
import { abortable, settledWithin } from '../../stdlib/asyncio.ts'

const logger = getLogger('mirage.core.mcp.client')

/**
 * Whether the server read the request and refused it, which says nothing
 * against the connection: a JSON-RPC error outside the codes the SDK spends
 * on transport, timeout and session faults. Mirrors Python's `answered`.
 */
export async function answered(error: unknown): Promise<boolean> {
  const { INVALID_PARAMS, METHOD_NOT_FOUND, ProtocolError } =
    await import('@modelcontextprotocol/client')
  if (!(error instanceof ProtocolError)) return false
  const code = error.code
  return code === INVALID_PARAMS || code === METHOD_NOT_FOUND || code < -32768 || code > -32000
}

/**
 * Whether the SDK gave up waiting for the server's answer, or a deadline ran
 * out. Mirrors Python's `timed_out`.
 */
export async function timedOut(error: unknown): Promise<boolean> {
  if (error instanceof Error && error.name === 'TimeoutError') return true
  const { SdkError, SdkErrorCode } = await import('@modelcontextprotocol/client')
  return error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout
}

// The HTTP statuses an older server has for a request that is in no session.
const TURNED_AWAY = new Set<unknown>([400, 404, 405, 406, 415, 422])

/**
 * What the server turned a request away with for the protocol it is in: one of
 * those statuses and the words it came with, without an error under the
 * request's own id, or the error for a version it does not speak. Undefined for
 * anything else, which a tool may have run and raised, whatever its status.
 */
async function turnedAway(error: unknown): Promise<string | undefined> {
  const { ProtocolError, ProtocolErrorCode, SdkHttpError } =
    await import('@modelcontextprotocol/client')
  if (error instanceof SdkHttpError)
    return TURNED_AWAY.has(error.status)
      ? `${String(error.status)} ${String(error.data.text)}`
      : undefined
  const unsupported: number = ProtocolErrorCode.UnsupportedProtocolVersion
  return error instanceof ProtocolError && error.code === unsupported
    ? String(unsupported)
    : undefined
}

/**
 * Whether the server has no such method: the error that says so, or, in the
 * newest protocol, the 404 it comes with, which the SDK does not read.
 */
async function missing(error: unknown, client: Client): Promise<boolean> {
  const { METHOD_NOT_FOUND, ProtocolError, SdkHttpError } =
    await import('@modelcontextprotocol/client')
  if (error instanceof SdkHttpError)
    return error.status === 404 && client.getProtocolEra() === 'modern'
  return error instanceof ProtocolError && error.code === METHOD_NOT_FOUND
}

/**
 * Which reply refusal a call failed with, `REPLY_TOO_LARGE` or
 * `REPLY_ENCODING`, found through any aggregate error; undefined for any
 * other failure. Mirrors Python's `refusal`.
 */
export function refusal(error: unknown): string | undefined {
  if (error instanceof AggregateError) {
    return error.errors.map(refusal).find((reason) => reason !== undefined)
  }
  if (!(error instanceof Error)) return undefined
  return [REPLY_TOO_LARGE, REPLY_ENCODING].find((reason) => error.message.includes(reason))
}

/**
 * A fetch that cuts each response body at `MAX_REPLY` bytes, or every body
 * together when `shared`, as a listing's pages share one cap. Past the cap
 * an SSE answer to a request ends with that request's JSON-RPC error, since
 * the SDK leaves a request whose stream broke unanswered until the timeout;
 * any other body fails. fetch inflates a body before it is counted. Mirrors
 * Python's `reply_cap`, whose SDK answers a broken stream itself.
 */
export function replyCap(shared: boolean): FetchLike {
  const listing = { left: MAX_REPLY }
  return async (url, init) => {
    const response = await fetch(url, init)
    if (
      init?.redirect === 'manual' &&
      (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400))
    ) {
      await response.body?.cancel()
      throw new Error('MCP server redirected an authenticated request')
    }
    if (response.body === null) return response
    const left = shared ? listing : { left: MAX_REPLY }
    const sse = (response.headers.get('content-type') ?? '')
      .toLowerCase()
      .startsWith('text/event-stream')
    const request =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as { id?: unknown }) : {}
    const { INTERNAL_ERROR } = await import('@modelcontextprotocol/client')
    const refusal =
      sse && request.id !== undefined
        ? new TextEncoder().encode(
            `\n\nevent: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: request.id,
              error: { code: INTERNAL_ERROR, message: REPLY_TOO_LARGE },
            })}\n\n`,
          )
        : null
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          left.left -= chunk.byteLength
          if (left.left >= 0) {
            controller.enqueue(chunk)
          } else if (refusal === null) {
            controller.error(new Error(REPLY_TOO_LARGE))
          } else {
            controller.enqueue(refusal)
            controller.terminate()
          }
        },
      }),
    )
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
}

/**
 * A fetch that carries a grant's access token on every request, renewed and
 * sent once more when the server answers 401. Mirrors Python's `GrantAuth`.
 */
export function withGrant(inner: FetchLike, grant: GrantTokenManager): FetchLike {
  return async (url, init) => {
    const headers = new Headers(init?.headers)
    const signal = init?.signal ?? undefined
    const [bearer, generation] = await grant.bearer(signal)
    headers.set('Authorization', bearer)
    const response = await inner(url, { ...init, headers })
    if (response.status !== 401) return response
    await response.body?.cancel()
    grant.expire(generation)
    const [renewed] = await grant.bearer(signal)
    headers.set('Authorization', renewed)
    return inner(url, { ...init, headers })
  }
}

/**
 * A fetch that ends, with `headers`, the session a server opens for a request
 * it refuses, as some older ones do for any that is in none: no client is told
 * of it, and the server may keep it for as long as it runs.
 */
export function endRefused(inner: FetchLike, headers: Record<string, string>): FetchLike {
  return async (url, init) => {
    const response = await inner(url, init)
    const opened = response.headers.get('mcp-session-id')
    if (response.ok || opened === null || new Headers(init?.headers).has('mcp-session-id'))
      return response
    try {
      const signal = AbortSignal.timeout(CLOSE_TIMEOUT * 1000)
      const said = { method: 'DELETE', headers: { ...headers, 'mcp-session-id': opened }, signal }
      const { redirect } = init ?? {}
      await (await inner(url, { ...said, ...(redirect && { redirect }) })).body?.cancel()
    } catch (error) {
      logger.debug?.(`MCP session end failed: ${String(error)}`)
    }
    return response
  }
}

/**
 * Make `transport` close the POST of a request the SDK cancels. Before the
 * 2026 protocol the SDK only posts `notifications/cancelled`, and a server
 * that ignores it holds the request open. So each request gets the SDK's own
 * `requestSignal`, fired once the notice is answered or `ABORT_JOIN_MS` have
 * passed; from then on the SDK reports no error for it and does not reconnect.
 * Call it before a client connects, which chains onto `onmessage`.
 */
export function closeCancelled(transport: Transport): void {
  // Without it (browsers before 2024) the SDK leaves a listener behind for every
  // request that has a signal, until the client closes.
  if (typeof AbortSignal.any !== 'function') return
  const open = new Map<number, AbortController>()
  const send = transport.send.bind(transport)
  const cancel = async (
    message: JSONRPCMessage,
    request: AbortController,
    options?: TransportSendOptions,
  ): Promise<void> => {
    const limit = new AbortController()
    const notice = send(message, { ...options, requestSignal: limit.signal })
    const answered = await settledWithin(notice, ABORT_JOIN_MS / 1000)
    request.abort()
    if (answered || (await settledWithin(notice, CANCEL_NOTICE_SECONDS))) return notice
    // Given up on, so neither awaited nor reported: a token refresh it waits on may outlast it.
    limit.abort()
  }
  transport.onmessage = (message) => {
    if ('id' in message && !('method' in message)) open.delete(Number(message.id))
  }
  transport.send = async (message, options) => {
    if (!('method' in message)) return send(message, options)
    if (!('id' in message)) {
      if (message.method !== 'notifications/cancelled') return send(message, options)
      const id = Number(message.params?.requestId)
      const request = open.get(id)
      if (request === undefined) return send(message, options)
      open.delete(id)
      return cancel(message, request, options)
    }
    if (options?.requestSignal !== undefined) return send(message, options)
    const id = Number(message.id)
    const request = new AbortController()
    open.set(id, request)
    try {
      await send(message, { ...options, requestSignal: request.signal })
    } catch (error) {
      open.delete(id)
      throw error
    }
  }
}

/**
 * How a client opens: on the answer in `discover` where there is one, by asking
 * the server for it anew, or with the handshake of an older server.
 */
type Opens = 'known' | 'asked' | 'handshake'

// What the newest protocol has a server say how long to keep.
const KEPT_RESULTS = ['tools', 'prompts', 'resources', 'resourceTemplates', 'contents']

// What a tool's result may have beside its `content`.
const TOOL_RESULT = ['structuredContent', 'isError', 'resultType', '_meta']

// In the `_meta` of a tool's result, until `callTool` has it: it has no
// `resultType`, as an older protocol's has none, in which the server itself puts
// under `result` what is no object.
const OLDER_RESULT = 'mirage/older-result'

/**
 * Make `transport` take a result without what only the newest protocol has in
 * one: as complete, which the protocol asks of a client and the SDK does not
 * do, and as not to be kept. A server that has gone back to an older protocol
 * and keeps no session ran the call and answers so, and one on the newest may
 * leave them out. Call it before a client connects, which chains onto
 * `onmessage`. Mirrors Python's `completed`.
 */
function completeResults(transport: Transport): void {
  const heard = transport.onmessage
  transport.onmessage = (message, extra) => {
    if ('result' in message) {
      const { result } = message
      if ('structuredContent' in result && result.resultType === undefined)
        result._meta = { ...result._meta, [OLDER_RESULT]: true }
      result.resultType ??= 'complete'
      if (KEPT_RESULTS.some((key) => key in result)) {
        result.ttlMs ??= 0
        result.cacheScope ??= 'private'
      }
      if (Object.keys(result).every((key) => TOOL_RESULT.includes(key))) result.content ??= []
    }
    heard?.(message, extra)
  }
}

/**
 * MCP's stdio transport over a command a machine runs: one JSON-RPC message
 * a line each way, each line, or with `shared` every line together, held to
 * `MAX_REPLY` bytes. Past that, every request still unanswered fails with
 * `REPLY_TOO_LARGE` and the transport ends. The command starts with the
 * transport, opening at most until `signal` fires (one that opens later is
 * stopped), and stops when the transport closes or its output ends; every
 * close waits for that one stop, and output that ends reports the close once
 * the stop is done or `TIMEOUT` has passed. The command runs in `env`, its
 * merged environment, from `cwd`, or where the machine starts a command when
 * null. Only the machine pipe takes a shell line, so quote `argv` there
 * together with the `exec` that replaces the shell. Mirrors Python's `stdio`.
 */
export function stdio(
  machine: PipeTransport,
  argv: readonly [string, ...string[]],
  env: Record<string, string> = {},
  cwd: string | null = null,
  shared = false,
  signal?: AbortSignal,
): Transport {
  let pipe: MachinePipe | null = null
  let stopping: Promise<void> | undefined
  const asked = new Set<string | number>()
  const transport: Transport = {
    async start() {
      const sdk = await import('@modelcontextprotocol/client')
      const opening = machine.openPipe(shellJoin(['exec', ...argv]), env, cwd)
      let opened: MachinePipe
      try {
        opened = await abortable(opening, signal)
      } catch (error) {
        if (signal?.aborted === true) {
          void opening
            .then((late) => late.stop())
            .catch((failure: unknown) => {
              logger.debug?.(`MCP server opened past its deadline: ${String(failure)}`)
            })
        }
        throw error
      }
      pipe = opened
      const reader = opened.reader.getReader()
      const decoder = new TextDecoder('utf-8', { fatal: true })
      const deliver = (line: Uint8Array): void => {
        let message: JSONRPCMessage
        try {
          const text = decoder.decode(line)
          if (text.trim() === '') return
          message = sdk.deserializeMessage(text)
        } catch (error) {
          logger.debug?.('MCP server wrote a line that is not JSON-RPC')
          transport.onerror?.(error as Error)
          return
        }
        if (sdk.isJSONRPCResultResponse(message) || sdk.isJSONRPCErrorResponse(message)) {
          asked.delete(message.id ?? '')
        }
        transport.onmessage?.(message)
      }
      const refuse = (): void => {
        for (const id of asked) {
          transport.onmessage?.({
            jsonrpc: '2.0',
            id,
            error: { code: sdk.INTERNAL_ERROR, message: REPLY_TOO_LARGE },
          })
        }
        asked.clear()
      }
      void (async () => {
        let held: Uint8Array[] = []
        let size = 0
        let spent = 0
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) return
            let chunk = value
            for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10)) {
              if (spent + size + end > MAX_REPLY) {
                refuse()
                return
              }
              deliver(concat([...held, chunk.subarray(0, end)]))
              if (shared) spent += size + end + 1
              held = []
              size = 0
              chunk = chunk.subarray(end + 1)
            }
            held.push(chunk)
            size += chunk.byteLength
            if (spent + size > MAX_REPLY) {
              refuse()
              return
            }
          }
        } catch (error) {
          transport.onerror?.(error as Error)
        } finally {
          reader.releaseLock()
          try {
            await abortable(transport.close(), AbortSignal.timeout(TIMEOUT * 1000))
          } catch (error) {
            logger.debug?.(`MCP server did not stop in time: ${String(error)}`)
          }
          transport.onclose?.()
        }
      })()
    },
    async send(message) {
      if (pipe === null) throw new Error('the MCP server is not running')
      const { isJSONRPCRequest, serializeMessage } = await import('@modelcontextprotocol/client')
      if (isJSONRPCRequest(message)) asked.add(message.id)
      pipe.writer.write(new TextEncoder().encode(serializeMessage(message)))
      await pipe.writer.drain()
    },
    async close() {
      if (pipe !== null) {
        stopping = pipe.stop().catch((error: unknown) => {
          logger.debug?.(`MCP server did not stop: ${String(error)}`)
        })
        pipe = null
      }
      await stopping
    },
  }
  return transport
}

/**
 * Every resource template a connected client's server lists; none from a
 * server that does not implement the listing.
 */
async function resourceTemplates(
  client: Client,
  options: { timeout: number; signal?: AbortSignal },
): Promise<ResourceTemplateType[]> {
  try {
    return (await client.listResourceTemplates({}, options)).resourceTemplates
  } catch (error) {
    if (!(await missing(error, client))) throw error
    logger.debug?.('the server lists no resource templates')
    return []
  }
}

/**
 * Every skill a connected client's server lists with the skills extension,
 * page by page; none from a server that does not declare it.
 */
async function skills(
  client: Client,
  options: { timeout: number; signal?: AbortSignal },
): Promise<Skill[]> {
  const declared = client.getServerCapabilities()?.extensions ?? {}
  if (!(SKILLS_EXTENSION in declared)) return []
  const page = (cursor: string | null) => {
    const request: ListSkillsRequest = {
      method: 'skills/list',
      ...(cursor === null ? {} : { params: { cursor } }),
    }
    return client.request(request, ListSkillsResult, options)
  }
  let current = await page(null)
  const found = [...current.skills]
  let pages = 1
  while (current.nextCursor) {
    if (pages === MAX_PAGES) {
      throw new Error(`the skill list did not end within ${String(MAX_PAGES)} pages`)
    }
    const cursor = current.nextCursor
    const previous = current
    current = await page(cursor)
    if (
      current.nextCursor === cursor &&
      JSON.stringify(current.skills) === JSON.stringify(previous.skills)
    ) {
      break
    }
    found.push(...current.skills)
    pages += 1
  }
  return found
}

/**
 * A streamable-HTTP MCP server, or a command a machine runs that serves MCP
 * over stdio, one client kept per install.
 *
 * The client opens on first use and stays open until the CLI is removed. A
 * call that fails drops it, unless the server answered it with an error: the
 * next call reopens one, and the dropped one closes once the calls running on
 * it end. A cancelled call leaves it open. Unlike Python, every caller shares it: each request's
 * fetch goes through its caller's pool, so its rule and policies judge it.
 * The SDK loads on the first request, so building or restoring an MCP CLI
 * never imports it.
 *
 * A server on the 2026-07-28 protocol says once, as its tools are listed,
 * that it speaks it. A client that is handed that answer opens without a
 * request, so a host that makes one for a single call sends only the call. Any
 * other server gets the initialize handshake, and so does one that has gone
 * back to an older protocol since.
 */
export class MCPClient extends BackendClient {
  private opening: Promise<Client> | null = null
  /** A call failed in the newest protocol, so each later client asks the server whether it still speaks it. */
  private doubted = false
  private openingAbort: AbortController | null = null
  private readonly calls = new Map<Promise<Client>, number>()
  private readonly dropped = new Set<Promise<Client>>()
  private readonly closing = new Set<Promise<void>>()

  readonly grant: GrantTokenManager | null

  /**
   * @param config the server's URL and auth, or its command.
   * @param machine the machine that runs `config.command`.
   * @param discover the versions and capabilities the server answered
   *   `server/discover` with, if it did before; `listTools` asks for them.
   */
  constructor(
    readonly config: MCPConfig,
    public machine: MachineHandle | null = null,
    public discover: Readonly<Record<string, JsonValue>> | null = null,
  ) {
    super()
    this.grant =
      config.oauth === undefined || config.oauth === null || typeof config.url !== 'string'
        ? null
        : new GrantTokenManager(config.oauth, config.url)
  }

  /** The configured headers with the server credential applied. */
  headers(): Record<string, string> {
    return authHeaders(this.config.headers, this.config.auth)
  }

  /**
   * An initialized client, which the caller closes. `shared` holds every reply
   * to one cap. `signal` stops the opening. On failure, `ending` bounds the
   * cleanup wait, which otherwise lasts up to `CLOSE_TIMEOUT`. A server that
   * doesn't clearly answer what it speaks gets the handshake, as a command's
   * always does.
   */
  async connect(
    signal?: AbortSignal,
    shared = false,
    ending?: AbortSignal,
    opens: Opens = 'known',
  ): Promise<Client> {
    const { discover } = this
    if (typeof this.config.command === 'string' || (discover === null && opens === 'known')) {
      return this.open(signal, shared, ending)
    }
    try {
      if (opens === 'known') {
        const kept = discover as unknown as DiscoverResult
        return await this.open(signal, shared, ending, {}, { kind: 'modern', discover: kept })
      }
      if (opens === 'asked') {
        const probe = { timeoutMs: DISCOVER_SECONDS * 1000 }
        const versionNegotiation = { mode: 'auto', probe } as const
        const client = await this.open(signal, shared, ending, { versionNegotiation })
        const answer = client.getDiscoverResult()
        // The rest of it may differ each time it is asked, as a time to live does.
        this.discover = answer
          ? {
              supportedVersions: answer.supportedVersions,
              capabilities: answer.capabilities as JsonValue,
            }
          : null
        return client
      }
    } catch (error) {
      if (signal?.aborted === true) throw error
      logger.debug?.(`MCP client did not open without a handshake: ${String(error)}`)
    }
    const client = await this.open(signal, shared, ending)
    // Only a handshake that worked says so: a server that is down may still speak it.
    this.discover = null
    return client
  }

  /** One client, connected with `options`, or on the `prior` answer without a request. */
  private async open(
    signal: AbortSignal | undefined,
    shared: boolean,
    ending: AbortSignal | undefined,
    options: ClientOptions = {},
    prior?: PriorDiscovery,
  ): Promise<Client> {
    const { Client } = await import('@modelcontextprotocol/client')
    const transport = await this.transport(signal, shared)
    if (prior !== undefined || options.versionNegotiation !== undefined) completeResults(transport)
    const client = new Client(
      { name: 'mirage', version: VERSION },
      { listMaxPages: MAX_PAGES, ...options },
    )
    const connected = client.connect(transport, {
      timeout: TIMEOUT * 1000,
      ...(signal ? { signal } : {}),
      ...(prior ? { prior } : {}),
    })
    try {
      await abortable(connected, signal)
    } catch (error) {
      await this.shut(client, ending)
      // A client stopped while it asked what the server speaks has not taken the transport yet.
      if (typeof this.config.command !== 'string') await transport.close()
      signal?.throwIfAborted()
      throw error
    }
    return client
  }

  /** The way to the server, with `shared` every reply of it held to one cap. */
  private async transport(signal: AbortSignal | undefined, shared: boolean): Promise<Transport> {
    const command = this.config.command
    if (typeof command === 'string') {
      const machine = this.machine
      if (machine === null || !isPipeTransport(machine)) {
        throw new Error(`machine '${this.config.machine ?? ''}' cannot run an MCP server's command`)
      }
      try {
        await machine.ensureConnected(signal)
      } catch (error) {
        signal?.throwIfAborted()
        throw error
      }
      const argv = [command, ...(this.config.args ?? [])] as const
      const env = { ...machine.config.env, ...this.config.env }
      return stdio(machine, argv, env, this.config.cwd ?? null, shared, signal)
    }
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
    const headers = this.headers()
    // A redirect can forward custom credentials to a different server.
    const authenticated = this.grant !== null || Object.keys(headers).length > 0
    const capped = replyCap(shared)
    const granted = this.grant === null ? capped : withGrant(capped, this.grant)
    const transport = new StreamableHTTPClientTransport(new URL(this.config.url ?? ''), {
      requestInit: { headers, ...(authenticated ? { redirect: 'manual' } : {}) },
      fetch: endRefused(granted, headers),
    })
    closeCancelled(transport)
    return transport
  }

  /**
   * End the server's MCP session, then close the client, which aborts a
   * session end still in flight; or close the client of a command, which
   * stops it. Wait at most `CLOSE_TIMEOUT` for the session end or command
   * stop, and never past `signal`.
   */
  private async shut(client: Client, signal?: AbortSignal): Promise<void> {
    const command = typeof this.config.command === 'string'
    let ending: Promise<void> | undefined
    if (command) {
      ending = client.close().catch((error: unknown) => {
        logger.debug?.(`MCP client close failed: ${String(error)}`)
      })
    } else if (signal?.aborted !== true) {
      ending = (client.transport as StreamableHTTPClientTransport | undefined)?.terminateSession()
    }
    if (ending !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await abortable(
          Promise.race([
            ending,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                reject(new Error('the server did not end the session in time'))
              }, CLOSE_TIMEOUT * 1000)
            }),
          ]),
          signal,
        )
      } catch (error) {
        logger.debug?.(`MCP session end failed: ${String(error)}`)
      } finally {
        clearTimeout(timer)
      }
    }
    if (!command) {
      try {
        await client.close()
      } catch (error) {
        logger.debug?.(`MCP client close failed: ${String(error)}`)
      }
    }
  }

  /** Shut `opening` in the background, kept in `closing` so `close` joins it. */
  private shutting(opening: Promise<Client>): Promise<void> {
    const done: Promise<void> = opening
      .then((client) => this.shut(client))
      .catch((error: unknown) => {
        logger.debug?.(`MCP client close failed: ${String(error)}`)
      })
      .finally(() => {
        this.closing.delete(done)
      })
    this.closing.add(done)
    return done
  }

  /**
   * Run `use` on an initialized client, closed when it settles; `signal`
   * stops the connect, `ending` (`signal` when undefined) bounds ending the
   * session, and `shared` holds every reply to one cap.
   */
  async session<T>(
    use: (client: Client) => Promise<T>,
    signal?: AbortSignal,
    shared = false,
    ending: AbortSignal | undefined = signal,
    opens: Opens = 'known',
  ): Promise<T> {
    const client = await this.connect(signal, shared, ending, opens)
    try {
      return await use(client)
    } finally {
      await this.shut(client, ending)
    }
  }

  /** The kept client's opening, started when there is none, with a handshake where the server has gone `back`. */
  private kept(back = false): Promise<Client> {
    if (this.opening === null) {
      this.openingAbort = new AbortController()
      const ask = this.doubted && this.discover !== null
      const how = back ? 'handshake' : ask ? 'asked' : 'known'
      const opening = this.connect(this.openingAbort.signal, false, undefined, how)
      this.opening = opening
      opening.catch(() => {
        if (this.opening === opening) this.opening = null
      })
    }
    return this.opening
  }

  /** Stop handing out `opening`; it closes once the calls running on it end. */
  private drop(opening: Promise<Client>): void {
    if (this.opening === opening) this.opening = null
    this.dropped.add(opening)
  }

  /**
   * Count a call off `opening`, and start closing it if dropped and that was
   * its last; the call does not wait for the close, which may hang.
   */
  private release(opening: Promise<Client>): void {
    const left = (this.calls.get(opening) ?? 1) - 1
    if (left > 0) {
      this.calls.set(opening, left)
      return
    }
    this.calls.delete(opening)
    if (this.dropped.delete(opening)) void this.shutting(opening)
  }

  /**
   * The server's title, every tool it lists, and the capabilities it declares
   * among `tools`, `resources` and `prompts`; a server that declares resources
   * or prompts but no tools lists none. The SDK reads every page, all held to
   * one reply cap and one `TIMEOUT`, and stops when `signal` aborts.
   * Even on caller abort, allow up to `CLOSE_TIMEOUT` to end the session
   * or stop the command, within the original listing deadline. It asks for
   * `discover` first, so the tools are those the server lists in the protocol
   * they are called in; where the server then fails to list them in it, it gets
   * the handshake instead.
   */
  async listTools(signal?: AbortSignal): Promise<[string, Tool[], ReadonlySet<string>]> {
    const timeout = AbortSignal.timeout(TIMEOUT * 1000)
    const deadline = signal === undefined ? timeout : AbortSignal.any([timeout, signal])
    const list = (opens: Opens) =>
      this.session<[string, Tool[], ReadonlySet<string>]>(
        async (client) => {
          const declared = client.getServerCapabilities() ?? {}
          const offers = new Set(
            (['tools', 'resources', 'prompts'] as const).filter(
              (name) => declared[name] !== undefined,
            ),
          )
          const tools =
            offers.has('tools') || offers.size === 0
              ? (await client.listTools({}, { timeout: TIMEOUT * 1000, signal: deadline })).tools
              : []
          const info = client.getServerVersion()
          if (info === undefined) return ['', tools, offers]
          return [
            info.title === undefined || info.title === '' ? info.name : info.title,
            tools,
            offers,
          ]
        },
        deadline,
        true,
        timeout,
        opens,
      )
    try {
      return await list('asked')
    } catch (error) {
      if (this.discover === null || deadline.aborted) throw error
      logger.debug?.(`MCP server did not list its tools without a handshake: ${String(error)}`)
    }
    return list('handshake')
  }

  /** Every resource the server lists; the SDK reads every page. */
  async listResources(signal?: AbortSignal): Promise<Resource[]> {
    return this.use(
      async (client, options) => (await client.listResources({}, options)).resources,
      signal,
    )
  }

  /** Every resource template the server lists; none from a server that does not implement the listing. */
  async listResourceTemplates(signal?: AbortSignal): Promise<ResourceTemplateType[]> {
    return this.use(resourceTemplates, signal)
  }

  /**
   * Every skill the server lists with the skills extension (SEP-2640), page
   * by page, ending where a page names no next cursor or repeats the page
   * before it; none from a server that does not declare it.
   */
  async listSkills(signal?: AbortSignal): Promise<Skill[]> {
    return this.use(skills, signal)
  }

  /** Read one resource by its URI. */
  async readResource(uri: string, signal?: AbortSignal): Promise<ReadResourceResult> {
    return this.use((client, options) => client.readResource({ uri }, options), signal)
  }

  /** Every prompt the server lists; the SDK reads every page. */
  async listPrompts(signal?: AbortSignal): Promise<Prompt[]> {
    return this.use(
      async (client, options) => (await client.listPrompts({}, options)).prompts,
      signal,
    )
  }

  /** Fill one prompt with its arguments, each a string. */
  async getPrompt(
    name: string,
    args: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<GetPromptResult> {
    return this.use(
      (client, options) => client.getPrompt({ name, arguments: args }, options),
      signal,
    )
  }

  /**
   * Call one tool on the kept client, abandoned when `signal` aborts. Its result
   * is the same in any protocol: what the newest has a server say of itself in
   * each is left out of it, and an answer that is no object is under `result`,
   * as is any answer of a tool whose `schema` says it need not be one. A null
   * from any other tool is no answer, and is left out too.
   */
  callTool(
    name: string,
    args: Record<string, JsonValue>,
    signal?: AbortSignal,
    schema?: JsonValue,
  ): Promise<CallToolResult> {
    return this.use(
      (client, options) =>
        operationSpan('mcp.call', {}, async (span) => {
          const result = await client.callTool({ name, arguments: args }, options)
          if (result.isError === true) failOperation(span)
          const { SERVER_INFO_META_KEY } = await import('@modelcontextprotocol/client')
          const {
            [SERVER_INFO_META_KEY]: server,
            [OLDER_RESULT]: older,
            ...meta
          } = result._meta ?? {}
          const value = result.structuredContent
          const newest = client.getProtocolEra() === 'modern'
          const other = newest && isRecord(schema) && schema.type !== 'object'
          const there =
            older !== undefined && isRecord(value) && Object.keys(value).join() === 'result'
          if (value === null && !other) delete result.structuredContent
          else if (value !== undefined && !there && (other || !isRecord(value)))
            result.structuredContent = { result: value }
          if (server === undefined && older === undefined) return result
          if (Object.keys(meta).length > 0) result._meta = meta
          else delete result._meta
          return result
        }),
      signal,
    )
  }

  /**
   * Whether the server still speaks the newest protocol, having failed a request
   * in it on `client` with `error`. It no longer does where it turns the question
   * away in the words it had for the request, or answers with older versions
   * alone: it then ran neither. Undefined where the failure, or no answer, says
   * nothing of it.
   */
  private async speaks(
    client: Client,
    error: unknown,
    signal?: AbortSignal,
  ): Promise<boolean | undefined> {
    const how = await turnedAway(error)
    if (how === undefined) return undefined
    try {
      const { supportedVersions } = await client.discover({
        timeout: DISCOVER_SECONDS * 1000,
        ...(signal ? { signal } : {}),
      })
      return supportedVersions.includes(client.getNegotiatedProtocolVersion() ?? '')
    } catch (refusal) {
      signal?.throwIfAborted()
      return (await turnedAway(refusal)) === how ? false : undefined
    }
  }

  /**
   * Run `use` on the kept client, abandoned when `signal` aborts. A request of
   * the 2026-07-28 protocol that the server turned away is sent once more, in
   * the handshake's, only if it no longer speaks that one (`speaks`); `back`
   * says so.
   */
  private async use<T>(
    use: (client: Client, options: { timeout: number; signal?: AbortSignal }) => Promise<T>,
    signal?: AbortSignal,
    back = false,
  ): Promise<T> {
    const opening = this.kept(back)
    this.calls.set(opening, (this.calls.get(opening) ?? 0) + 1)
    let newest: Client | null = null
    try {
      const client = await abortable(opening, signal)
      if (client.getProtocolEra() === 'modern') newest = client
      if (newest === null || !back)
        return await use(client, { timeout: TIMEOUT * 1000, ...(signal ? { signal } : {}) })
      // Another call opened it meanwhile, on the answer that no longer holds.
      this.drop(opening)
    } catch (error) {
      if (signal?.aborted === true) throw error
      const still = newest === null ? undefined : await this.speaks(newest, error, signal)
      if (newest !== null && still === undefined) this.doubted = true
      const holds = newest === null ? await answered(error) : still === true
      if (!holds) this.drop(opening)
      // Nobody would close what a call on a client closed meanwhile opens.
      if (still !== false || this.openingAbort === null) throw error
    } finally {
      this.release(opening)
    }
    return this.use(use, signal, true)
  }

  /** Close the kept client and any dropped one. */
  override async close(): Promise<void> {
    const openings = [...(this.opening === null ? [] : [this.opening]), ...this.dropped]
    this.opening = null
    this.openingAbort?.abort(new Error('the MCP client closed'))
    this.openingAbort = null
    this.dropped.clear()
    for (const opening of openings) void this.shutting(opening)
    while (this.closing.size > 0) await Promise.allSettled([...this.closing])
  }
}
