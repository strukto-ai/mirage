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

import { refused } from '../metrics.ts'
import {
  createMcpHandler,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  type McpHttpHandler,
} from '@modelcontextprotocol/server'
import { ioToStr } from '@struktoai/mirage-core/workspace/agent/io_text'
import type { ToolResult } from '@struktoai/mirage-core/workspace/agent/operations'
import { Session } from '@struktoai/mirage-core/workspace/workspace/workspace'
import type { SessionState } from '@struktoai/mirage-core/workspace/session/session'
import type { JsonValue } from '@struktoai/mirage-core/types'
import { HttpError } from '../errors.ts'
import { InFlight, rpcMessages } from '../inflight.ts'
import { ioResultToDict } from '../io_serde.ts'
import type { RequestTable } from '../requests.ts'
import type { WorkspaceEntry } from '../registry.ts'
import {
  addWorkspaceTools,
  removeWorkspaceTool,
  type WorkspaceRoutesDeps,
} from '../routers/workspaces.ts'
import type { RouteApp, RouteReply, RouteRequest } from '../routes.ts'
import { McpToolOperations, collectExecution, type OutputProgress } from './progress.ts'
import { createMirageMcpServer, ToolNotifications } from './server.ts'

const MCP_PATH = '/v1/workspaces/:workspaceId/mcp'
const CALLS: Readonly<Record<string, boolean>> = { tools: false, all: true }
/**
 * The tool table as the daemon serves it: through its own API.
 *
 * `shell` is a job, submitted to the daemon's request table the way
 * `POST /shell` submits one, so an MCP command drains at shutdown and is
 * recorded like any other. The caller's `signal` (an MCP client's cancel)
 * cancels the job too. The other tools run through the session's own
 * table (`session.tools`), so a read through any entry point guards a
 * write through another.
 */
export class DaemonToolOperations extends McpToolOperations {
  constructor(
    private readonly entry: WorkspaceEntry,
    private readonly jobs: RequestTable,
    private readonly sessionId: string,
  ) {
    super(entry.runner.ws, sessionId)
  }

  override async call(
    name: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (name === 'shell') return super.call(name, args, signal)
    return new Session(this.entry.runner.ws, this.sessionId).tools.call(name, args, signal)
  }

  override async list(): ReturnType<McpToolOperations['list']> {
    return new Session(this.entry.runner.ws, this.sessionId).tools.list()
  }

  override async search(
    query: string,
    options: Parameters<McpToolOperations['search']>[1] = {},
  ): ReturnType<McpToolOperations['search']> {
    return new Session(this.entry.runner.ws, this.sessionId).tools.search(query, options)
  }

  protected override async runShell(
    command: string,
    signal?: AbortSignal,
    progress?: OutputProgress,
  ): Promise<ToolResult> {
    const ws = this.entry.runner.ws
    let answer: ToolResult | undefined
    if (this.jobs.draining) {
      refused('shutting_down')
      return { content: [{ type: 'text', text: 'server is shutting down' }], isError: true }
    }
    if (!this.entry.acceptingJobs) {
      return { content: [{ type: 'text', text: 'workspace not found' }], isError: true }
    }
    const submitted = this.jobs.submit(
      this.entry.id,
      command,
      async (signal, lineHandle) => {
        const execution = await ws.shell(command, {
          sessionId: this.sessionId,
          lineHandle,
          signal,
          stream: true,
        })
        const io = await collectExecution(execution, progress)
        const payload = ioResultToDict(io)
        answer = { content: [{ type: 'text', text: ioToStr(io) }] }
        if (io.exitCode !== 0) answer.isError = true
        return payload
      },
      this.sessionId,
    )
    const job = await this.jobs.join(submitted.id, signal)
    if (job.line.record.signal !== null) {
      return { content: [{ type: 'text', text: 'job canceled' }], isError: true }
    }
    if (job.error !== null || answer === undefined) {
      return { content: [{ type: 'text', text: job.error ?? 'shell failed' }], isError: true }
    }
    return answer
  }
}

/**
 * Serves every workspace's tools over MCP's streamable HTTP.
 *
 * The endpoint is stateless: each request runs in the workspace's default
 * session, or the one `?session_id=` names, as `/shell` picks its
 * session. `?calls=all` also serves the VFS calls and explain; `tools`,
 * the default, serves the agent tools alone. One tool table per
 * workspace and live session outlives the requests,
 * so the read one request stamps guards the edit the next one makes; the
 * SDK builds a server per request around it.
 */
export class McpEndpoint {
  private readonly served = new Map<
    string,
    {
      entry: WorkspaceEntry
      session: SessionState
      operations: DaemonToolOperations
      handlers: Map<string, McpHttpHandler>
    }
  >()

  /** Tool calls still running, so a client's cancel reaches them. */
  readonly inflight = new InFlight()

  constructor(private readonly deps: WorkspaceRoutesDeps) {}

  private async fetch(
    request: Request,
    parsedBody: unknown,
    account: string | null,
  ): Promise<Response> {
    const url = new URL(request.url)
    const manage = url.searchParams.getAll('manage_tools')
    if (manage.length > 1 || !['true', 'false'].includes(manage[0] ?? 'false')) {
      const refused = new HttpError('invalid_value', 'manage_tools must be true or false', {
        param: 'manage_tools',
      })
      return Response.json(refused.body(), { status: refused.status })
    }
    if (!Object.hasOwn(CALLS, url.searchParams.get('calls') ?? 'tools')) {
      const refused = new HttpError('invalid_value', 'calls must be one of tools, all', {
        param: 'calls',
      })
      return Response.json(refused.body(), { status: refused.status })
    }
    const target = await this.target(url, account)
    if (typeof target === 'string') {
      const missing = new HttpError('not_found', target)
      return Response.json(missing.body(), { status: missing.status })
    }
    const { handler, workspaceId, sessionId } = target
    const options = parsedBody === undefined ? {} : { parsedBody }
    const calls: string[] = []
    for (const message of rpcMessages(parsedBody)) {
      const params = message.params as { requestId?: JsonValue } | undefined
      if (message.method === 'subscriptions/listen' && this.deps.registry.draining) {
        refused('shutting_down')
        throw new HttpError('shutting_down', 'server is shutting down')
      }
      if (message.method === 'notifications/cancelled') {
        this.inflight.cancel(InFlight.key(workspaceId, sessionId, params?.requestId))
      } else if (message.method === 'tools/call' && 'id' in message) {
        calls.push(InFlight.key(workspaceId, sessionId, message.id as JsonValue))
      }
    }
    if (calls.length === 0) return handler.fetch(request, options)
    const stop = new AbortController()
    const abort = (): void => {
      stop.abort()
    }
    for (const call of calls) this.inflight.add(call, abort)
    const settle = (): void => {
      for (const call of calls) this.inflight.discard(call, abort)
    }
    const signal = AbortSignal.any([request.signal, stop.signal])
    let response: Response
    try {
      response = await handler.fetch(new Request(request, { signal }), options)
    } catch (error) {
      settle()
      throw error
    }
    if (response.body === null) {
      settle()
      return response
    }
    const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader()
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await reader.read()
          if (next.done) {
            settle()
            controller.close()
          } else {
            controller.enqueue(next.value)
          }
        } catch (error) {
          settle()
          throw error
        }
      },
      cancel(reason: unknown) {
        settle()
        return reader.cancel(reason)
      },
    })
    return new Response(body, response)
  }

  async handle(req: RouteRequest, reply: RouteReply): Promise<RouteReply> {
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(name, value)
    }
    const request = new Request(`http://${req.headers.host ?? 'localhost'}${req.url}`, {
      method: req.method,
      headers,
      signal: req.closed,
    })
    return reply.send(await this.fetch(request, req.body, req.account))
  }

  /** End subscription streams before Fastify waits for HTTP connections to close. */
  async close(): Promise<void> {
    const handlers = [...this.served.values()].flatMap((s) => [...s.handlers.values()])
    this.served.clear()
    await Promise.all(handlers.map((h) => h.close()))
  }

  /**
   * The tool table a workspace session is served by, or why there is
   * none: the workspace or the session does not exist. One table per
   * workspace and live session, shared by every entry point that serves the
   * tools (this endpoint, the HTTP tool routes, the RPC endpoint and the
   * CLI through them), so a read through one entry point stamps the file for an
   * edit through another. No session is the workspace's default; another
   * account's workspace is not found.
   */
  async tools(
    workspaceId: string,
    sessionId: string | null,
    account: string | null,
  ): Promise<DaemonToolOperations | string> {
    const served = await this.servedFor(workspaceId, sessionId ?? '', account)
    return typeof served === 'string' ? served : served.operations
  }

  /**
   * The handler a request's URL is for, by its workspace, session and
   * `?calls=`, or why there is none: the workspace or the session does
   * not exist.
   */
  private async target(
    url: URL,
    account: string | null,
  ): Promise<{ handler: McpHttpHandler; workspaceId: string; sessionId: string } | string> {
    const match = /^\/v1\/workspaces\/([^/]+)\/mcp$/.exec(url.pathname)
    if (match === null) return 'not found'
    const workspaceId = decodeURIComponent(match[1] ?? '')
    const served = await this.servedFor(
      workspaceId,
      url.searchParams.get('session_id') ?? '',
      account,
    )
    if (typeof served === 'string') return served
    const { sessionId } = served.session
    const allCalls = CALLS[url.searchParams.get('calls') ?? 'tools'] === true
    const manage = url.searchParams.get('manage_tools') === 'true'
    const key = JSON.stringify([allCalls, manage, account])
    let handler = served.handlers.get(key)
    if (!handler) {
      const workspace = served.entry.runner.ws
      const bus = new ToolNotifications(
        workspace,
        served.operations,
        () => endpoint.close(),
        () =>
          this.deps.registry.visible(workspaceId, account) === served.entry &&
          workspace.listSessions().includes(served.session),
      )
      const endpoint: McpHttpHandler = createMcpHandler(
        () =>
          createMirageMcpServer(workspace, {
            operations: served.operations,
            sessionId,
            allCalls,
            manageTools: manage && {
              addTools: (tools) => addWorkspaceTools(this.deps, workspaceId, account, { tools }),
              removeTool: (name) => removeWorkspaceTool(this.deps, workspaceId, account, name),
            },
          }),
        { bus },
      )
      handler = endpoint
      served.handlers.set(key, handler)
    }
    return { handler, workspaceId, sessionId }
  }

  private async servedFor(
    workspaceId: string,
    named: string,
    account: string | null,
  ): Promise<
    | {
        entry: WorkspaceEntry
        session: SessionState
        operations: DaemonToolOperations
        handlers: Map<string, McpHttpHandler>
      }
    | string
  > {
    await this.dropStale()
    const entry = this.deps.registry.visible(workspaceId, account)
    if (entry === null) return 'workspace not found'
    const ws = entry.runner.ws
    await ws.ensureSessionsLoaded()
    const sessionId = named === '' ? ws.defaultSessionId : named
    const key = `${workspaceId}\u0000${sessionId}`
    const session = ws.listSessions().find((s) => s.sessionId === sessionId)
    if (session === undefined) {
      await this.forget(key)
      return 'session not found'
    }
    const current = this.served.get(key)
    if (current?.session === session) return current
    await this.forget(key)
    const operations = new DaemonToolOperations(entry, this.deps.registry.jobs, sessionId)
    const handlers = new Map<string, McpHttpHandler>()
    const served = { entry, session, operations, handlers }
    this.served.set(key, served)
    return served
  }

  private async dropStale(): Promise<void> {
    for (const [key, served] of [...this.served]) {
      const id = served.entry.id
      const live =
        this.deps.registry.has(id) &&
        this.deps.registry.get(id) === served.entry &&
        served.entry.runner.ws.listSessions().includes(served.session)
      if (!live) await this.forget(key)
    }
  }

  private async forget(key: string): Promise<void> {
    const served = this.served.get(key)
    if (served === undefined) return
    this.served.delete(key)
    await Promise.all([...served.handlers.values()].map((h) => h.close()))
  }
}

/**
 * Serve MCP at `/v1/workspaces/:workspaceId/mcp`, behind the app's host
 * check and auth as every other route is.
 */
export function registerMcpRoutes(app: RouteApp, deps: WorkspaceRoutesDeps): McpEndpoint {
  const endpoint = new McpEndpoint(deps)
  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: MCP_PATH,
    bodyLimit: DEFAULT_MAX_REQUEST_BODY_SIZE,
    handler: (req, reply) => endpoint.handle(req, reply),
  })
  return endpoint
}
