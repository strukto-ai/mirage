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

import {
  EXPECTATION,
  errorOf,
  errorResponse,
  HttpError,
  paramOf,
  WorkspaceMissing,
} from '@struktoai/mirage-server/errors'
import {
  type BodySchema,
  type RouteConfig,
  RouteTable,
  type TableRoute,
  WebReply,
  webRequest,
} from '@struktoai/mirage-server/routes'

/** Fastify's default: the largest body a route reads unless it names its own. */
const BODY_LIMIT = 1024 * 1024
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const RAW_BODIES = ['multipart/', 'application/octet-stream']

class RouteError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

/**
 * Check `body` against `schema` as Fastify's validator does for the shapes
 * the routes declare: the required fields, each field's type, and then a
 * field past `properties`, refused when `additionalProperties` is false.
 */
function validate(body: unknown, schema: BodySchema): unknown {
  if (typeOf(body) !== 'object')
    throw new HttpError('invalid_request', 'body must be a JSON object')
  const given = body as Record<string, unknown>
  for (const field of schema.required ?? []) {
    if (!Object.hasOwn(given, field)) {
      const param = paramOf([field])
      throw new HttpError('missing_field', `${param} is required`, { param })
    }
  }
  const record: Record<string, unknown> = {}
  let unknown: string | undefined
  for (const [field, value] of Object.entries(given)) {
    const declared = Object.hasOwn(schema.properties, field) ? schema.properties[field] : undefined
    if (declared === undefined) {
      if (schema.additionalProperties !== false) record[field] = value
      else unknown ??= field
      continue
    }
    const types: readonly string[] =
      typeof declared.type === 'string' ? [declared.type] : declared.type
    const actual = typeOf(value)
    if (!types.includes(actual) && !(actual === 'integer' && types.includes('number'))) {
      const param = paramOf([field])
      const must = EXPECTATION[types[0] ?? '']
      throw new HttpError(
        'invalid_value',
        must === undefined ? `${param} is not valid` : `${param} must be ${must}`,
        { param },
      )
    }
    record[field] = value
  }
  if (unknown !== undefined) {
    const param = paramOf([unknown])
    throw new HttpError('unknown_field', `${param} is not a known field`, { param })
  }
  return record
}

/** The body as text, refused once it passes `limit` bytes, before the rest is read. */
async function readBody(request: Request, limit: number): Promise<string> {
  const tooLarge = new RouteError(413, 'FST_ERR_CTP_BODY_TOO_LARGE', 'Request body is too large')
  if (Number(request.headers.get('content-length') ?? 0) > limit) throw tooLarge
  if (request.body === null) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = request.body.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    size += next.value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw tooLarge
    }
    chunks.push(next.value)
  }
  const bytes = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

/**
 * The body read as JSON whatever its Content-Type says, save a multipart or
 * raw byte upload, which a route reads as sent. An empty body is none.
 * Mirrors the Node server's `lenientJson`.
 */
async function parseBody(request: Request, config: RouteConfig): Promise<unknown> {
  if (config.rawBody === true || !BODY_METHODS.has(request.method) || request.body === null) {
    return undefined
  }
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
  if (RAW_BODIES.some((raw) => contentType.startsWith(raw))) return undefined
  const text = await readBody(request, config.bodyLimit ?? BODY_LIMIT)
  if (text === '') return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new RouteError(400, 'FST_ERR_CTP_INVALID_JSON_BODY', 'Body is not valid JSON')
  }
}

function failure(error: unknown, config: RouteConfig): WebReply {
  const reply = new WebReply()
  if (
    error instanceof RouteError &&
    config.invalidJson !== undefined &&
    error.code === 'FST_ERR_CTP_INVALID_JSON_BODY'
  ) {
    return reply.status(error.statusCode).send(config.invalidJson)
  }
  return errorResponse(reply, errorOf(error))
}

/**
 * The server's routes on a web `Request`/`Response` host: each route
 * registers through the same contract Fastify satisfies on Node, and
 * `fetch` answers a request the way the Node daemon would.
 */
export class WebRoutes extends RouteTable {
  /**
   * @param stopped Whether an account's workspace that is not live is
   *   stopped, so a route that needs it answers 409 rather than 404, as
   *   the Node server's error handler does.
   */
  constructor(private readonly stopped?: (id: string, account: string | null) => Promise<boolean>) {
    super()
  }

  /** Answer `request` as `account` (null when the auth mode names none). */
  async fetch(request: Request, account: string | null): Promise<Response> {
    const url = new URL(request.url)
    let found: [TableRoute, Record<string, string>] | null
    try {
      found = this.match(request.method === 'HEAD' ? 'GET' : request.method, url.pathname)
    } catch (error) {
      if (!(error instanceof URIError)) throw error
      const refused = new HttpError('invalid_request', 'path is not percent-encoded')
      return Response.json(refused.body(), { status: refused.status })
    }
    if (found === null) {
      const missing = new HttpError('not_found', 'not found')
      return Response.json(missing.body(), { status: missing.status })
    }
    const [route, params] = found
    let reply = new WebReply()
    try {
      let body = await parseBody(request, route.config)
      const schema = route.config.schema?.body
      if (schema !== undefined) body = validate(body, schema)
      const req = {
        ...webRequest(request, url, params, account),
        ip: request.headers.get('cf-connecting-ip') ?? '',
        body,
      }
      const answer = await route.handler(req, reply)
      if (!reply.sent && answer !== undefined && answer !== reply) reply.send(answer)
    } catch (error) {
      const stopped =
        error instanceof WorkspaceMissing &&
        this.stopped !== undefined &&
        (await this.stopped(error.workspaceId, account))
      reply = failure(stopped ? error.stopped() : error, route.config)
    }
    return reply.response()
  }
}
