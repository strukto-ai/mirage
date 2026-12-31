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

import type { Connection } from '@struktoai/mirage-core/auth/types'
import type { configToWorkspaceArgs, WorkspaceConfig } from '@struktoai/mirage-core/config'
import type { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import type { ResolvedSource } from '@struktoai/mirage-core/secrets/types'
import type { VFS } from '@struktoai/mirage-core/vfs/base'
import type { ConfigSchemaLoader } from '@struktoai/mirage-core/vfs/registry'
import type { MountBackend } from '@struktoai/mirage-core/types'
import type { WorkspaceStateStore } from '@struktoai/mirage-core/workspace/store/base'
import type { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RouteHandlerMethod,
} from 'fastify'
import { escape } from '@struktoai/mirage-core/stdlib/re'

/**
 * The slice of an HTTP framework the routers use, so one set of routes runs
 * on every host: Fastify on Node (`app.ts` adapts it) and the web
 * `Request`/`Response` of an edge runtime with no Node
 * (`@struktoai/mirage-cloudflare`). A router imports nothing from a host:
 * what a host must supply it gets through its deps.
 */
export interface RouteShape {
  Body?: unknown
  Querystring?: unknown
  Params?: unknown
}

export interface RouteRequest<S extends RouteShape = RouteShape> {
  readonly body: S['Body']
  readonly query: S['Querystring']
  readonly params: S['Params']
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly url: string
  readonly method: string
  readonly ip: string
  readonly protocol: string
  readonly host: string
  /** Who the request runs as; null when the auth mode names no account. */
  account: string | null
  /** The body as it arrives, for a route that reads it unparsed. */
  readonly raw: AsyncIterable<Uint8Array>
  /** Aborted when the client goes away before its answer has finished. */
  readonly closed: AbortSignal
}

export interface RouteReply {
  status(code: number): RouteReply
  code(code: number): RouteReply
  header(name: string, value: string | number): RouteReply
  type(contentType: string): RouteReply
  /** An object answers as JSON; bytes and a web `ReadableStream` as themselves. */
  send(payload?: unknown): RouteReply
  readonly sent: boolean
  readonly statusCode: number
}

/** A handler answers by returning a value (200, as JSON) or through `reply`. */
export type RouteHandler<S extends RouteShape = RouteShape> = (
  req: RouteRequest<S>,
  reply: RouteReply,
) => unknown

/** A JSON body's shape, as far as the routes check one: an object's fields. */
export interface BodySchema {
  type: 'object'
  required?: readonly string[]
  properties: Readonly<Record<string, { type: string | readonly string[] }>>
  additionalProperties?: boolean
}

/**
 * Per-route settings a host honours: the largest body it reads, in bytes,
 * the shape the body must have, refused with 400 before the handler, and
 * the answer to a JSON body that does not parse, in place of the host's own.
 */
export interface RouteConfig {
  /** Leave the body unread, so the handler can apply its own lifetime and size limit. */
  rawBody?: boolean
  bodyLimit?: number
  schema?: { body?: BodySchema }
  invalidJson?: unknown
}

export interface RouteOptions<S extends RouteShape = RouteShape> extends RouteConfig {
  method: string | readonly string[]
  url: string
  handler: RouteHandler<S>
}

export interface RouteMethod {
  <S extends RouteShape = RouteShape>(path: string, handler: RouteHandler<S>): void
  <S extends RouteShape = RouteShape>(
    path: string,
    config: RouteConfig,
    handler: RouteHandler<S>,
  ): void
}

export interface RouteApp {
  get: RouteMethod
  post: RouteMethod
  put: RouteMethod
  patch: RouteMethod
  delete: RouteMethod
  route<S extends RouteShape = RouteShape>(options: RouteOptions<S>): void
}

/**
 * What the routes need from the host they run on: its workspace class (each
 * host rebuilds a saved mount from its own VFS table), the mounts and options
 * a config names, the config schema of each VFS it builds, its CLIs, a
 * profile's policy files, the store the server
 * keeps workspaces' state in, and the network watch a rule needs. Node
 * builds these from `@struktoai/mirage-node`; Cloudflare from core.
 */
export interface ServerHost {
  readonly Workspace: typeof Workspace
  workspaceArgs(
    cfg: WorkspaceConfig,
    connections?: Readonly<Record<string, Connection>>,
  ): ReturnType<typeof configToWorkspaceArgs>
  buildVfs(
    name: string,
    config: Record<string, unknown>,
    sources?: Readonly<Record<string, ResolvedSource>>,
  ): Promise<VFS>
  /** The config schema of each VFS this host builds, by name: a saved VFS's fields. */
  readonly vfsSchemas: Readonly<Record<string, ConfigSchemaLoader>>
  loadProfile(profile: SessionProfile): SessionProfile
  /**
   * A fresh handle on the store workspaces keep their state in, or on the
   * one `cfg`'s `store:` block names; the caller closes it.
   */
  stateStore(cfg?: WorkspaceConfig): WorkspaceStateStore
  /**
   * This daemon's id, which the lease of each workspace it runs names; a host
   * that keeps it on disk holds its workspaces again after a restart.
   */
  daemonId(): Promise<string>
  /** The ids no workspace may take. */
  readonly reservedIds: ReadonlySet<string>
  watchNetwork(): void
  /** Mount `prefix` at a kernel mountpoint (FUSE, FSKit); a host with no kernel refuses. */
  mountKernel(
    ws: Workspace,
    prefix: string,
    mountpoint: string | undefined,
    backend: MountBackend,
  ): Promise<void>
}

/**
 * A web stream of what `source` yields, for a reply on any host. A reader
 * that cancels calls `stop` first: the iterator's return waits behind a
 * read still pending (a line that has printed nothing yet), so `stop` is
 * what ends that read rather than the source's own end.
 */
export function streamOf(
  source: AsyncIterable<Uint8Array>,
  stop?: () => void,
): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next()
      if (next.done === true) controller.close()
      else controller.enqueue(next.value)
    },
    async cancel(reason) {
      stop?.()
      await iterator.return?.(reason)
    },
  })
}

/** A `RouteApp`'s method for `name`, which registers through `route`. */
function verb(name: string, route: (options: RouteOptions) => void): RouteMethod {
  return (path: string, configOrHandler: RouteConfig | RouteHandler, handler?: RouteHandler) => {
    const [config, run] =
      handler === undefined
        ? [{}, configOrHandler as RouteHandler]
        : [configOrHandler as RouteConfig, handler]
    route({ method: name, url: path, ...config, handler: run })
  }
}

/**
 * Fastify as a `RouteApp`: its request and reply already carry what the
 * contract names (`closed` is set by the app's first hook), so each route
 * registers as written.
 */
export function fastifyRoutes(app: FastifyInstance): RouteApp {
  const register = (options: RouteOptions): void => {
    const { invalidJson, rawBody, ...rest } = options
    const route = {
      ...rest,
      method: options.method as string | string[],
      handler: options.handler as unknown as RouteHandlerMethod,
      ...(invalidJson === undefined
        ? {}
        : {
            errorHandler: (error: FastifyError, _req: FastifyRequest, reply: FastifyReply) => {
              const parse =
                error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
                error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY'
              if (!parse) throw error
              void reply.code(400).send(invalidJson)
            },
          }),
    }
    if (rawBody !== true) {
      app.route(route)
      return
    }
    void app.register((scope, _opts, done) => {
      scope.removeAllContentTypeParsers()
      scope.addContentTypeParser('*', (_req, _payload, parse) => {
        parse(null)
      })
      scope.route(route)
      done()
    })
  }
  return {
    get: verb('GET', register),
    post: verb('POST', register),
    put: verb('PUT', register),
    patch: verb('PATCH', register),
    delete: verb('DELETE', register),
    route: (options) => {
      register(options as RouteOptions)
    },
  }
}

/** One route of a `RouteTable`; `keys` names the parameters `pattern` captures. */
export interface TableRoute {
  readonly method: string
  readonly url: string
  readonly pattern: RegExp
  readonly keys: readonly string[]
  readonly config: RouteConfig
  readonly handler: RouteHandler
}

function compile(path: string): { pattern: RegExp; keys: string[] } {
  const keys: string[] = []
  const source = path
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return escape(segment)
      keys.push(segment.slice(1))
      return '([^/]+)'
    })
    .join('/')
  return { pattern: new RegExp(`^${source}$`), keys }
}

/** The routes of a web `Request`/`Response` host, which matches a path itself. */
export abstract class RouteTable implements RouteApp {
  protected readonly routes: TableRoute[] = []
  private readonly register = (options: RouteOptions): void => {
    this.route(options)
  }

  readonly get = verb('GET', this.register)
  readonly post = verb('POST', this.register)
  readonly put = verb('PUT', this.register)
  readonly patch = verb('PATCH', this.register)
  readonly delete = verb('DELETE', this.register)

  route<S extends object>(options: RouteOptions<S>): void {
    const { method, url, handler, ...config } = options
    const { pattern, keys } = compile(url)
    for (const name of typeof method === 'string' ? [method] : method) {
      this.routes.push({
        method: name,
        url,
        pattern,
        keys,
        config,
        handler: handler as RouteHandler,
      })
    }
  }

  /** The route a path takes, a static segment winning over a parameter as Fastify's does. */
  protected match(method: string, path: string): [TableRoute, Record<string, string>] | null {
    let best: [TableRoute, Record<string, string>] | null = null
    for (const route of this.routes) {
      if (route.method !== method) continue
      const hit = route.pattern.exec(path)
      if (hit === null) continue
      if (best !== null && best[0].keys.length <= route.keys.length) continue
      const params: Record<string, string> = {}
      route.keys.forEach((key, i) => {
        params[key] = decodeURIComponent(hit[i + 1] ?? '')
      })
      best = [route, params]
    }
    return best
  }
}

export function headersOf(request: Request): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, value] of request.headers) headers[name] = value
  return headers
}

function queryOf(params: URLSearchParams): Record<string, string | string[]> {
  const query: Record<string, string | string[]> = {}
  for (const [key, value] of params) {
    const held = query[key]
    if (held === undefined) query[key] = value
    else if (Array.isArray(held)) held.push(value)
    else query[key] = [held, value]
  }
  return query
}

/** A web request as the routers read one, but for its parsed body and the client's address. */
export function webRequest(
  request: Request,
  url: URL,
  params: Record<string, string>,
  account: string | null,
): Omit<RouteRequest, 'body'> {
  return {
    query: queryOf(url.searchParams),
    params,
    headers: headersOf(request),
    url: url.pathname + url.search,
    method: request.method,
    ip: '',
    protocol: url.protocol.slice(0, -1),
    host: url.host,
    account,
    raw: (request.body ??
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close()
        },
      })) as unknown as AsyncIterable<Uint8Array>,
    closed: request.signal,
  }
}

/** The reply of a web `Request`/`Response` host. */
export class WebReply implements RouteReply {
  statusCode = 200
  sent = false
  readonly headers: Headers = new Headers()
  payload: unknown = undefined

  status(code: number): this {
    this.statusCode = code
    return this
  }

  code(code: number): this {
    return this.status(code)
  }

  header(name: string, value: string | number): this {
    this.headers.set(name, String(value))
    return this
  }

  type(contentType: string): this {
    return this.header('content-type', contentType)
  }

  send(payload?: unknown): this {
    this.payload = payload
    this.sent = true
    return this
  }

  /**
   * The answer as a web Response, serialized the way Fastify serializes it.
   * `Connection` is the daemon's hint to drop a socket with an unread body; a
   * web host owns its connections, so it goes.
   */
  response(): Response {
    const { payload, headers, statusCode: status } = this
    if (payload instanceof Response) return payload
    headers.delete('connection')
    if (payload === undefined || status === 204 || status === 304) {
      return new Response(null, { status, headers })
    }
    if (payload instanceof ReadableStream) return new Response(payload, { status, headers })
    let bytes: Uint8Array
    if (payload instanceof Uint8Array) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream')
      bytes = payload
    } else if (typeof payload === 'string') {
      if (!headers.has('content-type')) headers.set('content-type', 'text/plain; charset=utf-8')
      bytes = new TextEncoder().encode(payload)
    } else {
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json; charset=utf-8')
      }
      bytes = new TextEncoder().encode(JSON.stringify(payload))
    }
    headers.set('content-length', String(bytes.byteLength))
    return new Response(bytes as Uint8Array<ArrayBuffer>, { status, headers })
  }
}
