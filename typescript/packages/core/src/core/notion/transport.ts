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

import type { Client, OAuthClientProvider } from '@modelcontextprotocol/client'
import type { JsonObject } from '../../types.ts'
import { maskValues } from '../../secrets/summary.ts'
import { getLogger } from '../../utils/log.ts'
import { asObject, isRecord, pickString, stringOf } from '../../utils/records.ts'
import { CommandAnswers } from '../api/responses.ts'
import { apiRequest, mergeHeaders, type RetryPolicy } from '../api/client.ts'
import { ApiError, errorBody, headerSecrets } from '../api/errors.ts'
import type { NotionConfig } from './config.ts'
import { API_VERSION, DEFAULT_API_BASE_URL } from './constants.ts'

const logger = getLogger('mirage.core.notion.transport')

const RATE_LIMIT_RETRY: RetryPolicy = {
  statuses: new Set([429, 529]),
  maxRetries: 3,
  maxBackoff: Infinity,
  delaySource: 'header',
}

export interface NotionTransport {
  callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>
  /** What the running command has already asked, for a mount's client. */
  readonly answers?: CommandAnswers
}

export class NotionMCPError extends Error {
  readonly code: string | null
  readonly raw: unknown
  constructor(message: string, opts?: { code?: string | null; raw?: unknown }) {
    super(message)
    this.name = 'NotionMCPError'
    this.code = opts?.code ?? null
    this.raw = opts?.raw
  }
}

export interface MCPNotionTransportOptions {
  authProvider: OAuthClientProvider
  serverUrl?: string
}

function firstTextContent(content: unknown): string | null {
  if (!Array.isArray(content) || content.length === 0) return null
  const first: unknown = content[0]
  if (!isRecord(first)) return null
  if (first.type !== 'text') return null
  const text = first.text
  return typeof text === 'string' ? text : null
}

export class MCPNotionTransport implements NotionTransport {
  protected client: Client | null = null
  private connectPromise: Promise<void> | null = null
  private readonly authProvider: OAuthClientProvider
  private readonly serverUrl: string

  constructor(opts: MCPNotionTransportOptions) {
    this.authProvider = opts.authProvider
    this.serverUrl = opts.serverUrl ?? 'https://mcp.notion.com/mcp'
  }

  private async connect(): Promise<void> {
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
    const client = this.client ?? new Client({ name: 'mirage-notion', version: '0.0.0' })
    this.client = client
    const transport = new StreamableHTTPClientTransport(new URL(this.serverUrl), {
      authProvider: this.authProvider,
    })
    try {
      await client.connect(transport)
    } catch (error) {
      try {
        await (client as unknown as { close?: () => Promise<void> }).close?.()
      } catch (closeError) {
        logger.debug?.(`MCP client close failed: ${String(closeError)}`)
      } finally {
        this.client = null
      }
      throw error
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.connectPromise ??= this.connect().catch((error: unknown) => {
      this.connectPromise = null
      throw error
    })
    await this.connectPromise
    if (this.client === null) {
      throw new NotionMCPError('client was not initialized')
    }
    const callable = this.client as unknown as {
      callTool(p: {
        name: string
        arguments: Record<string, unknown>
      }): Promise<{ content?: unknown; isError?: boolean; structuredContent?: unknown }>
    }
    const result = await callable.callTool({ name, arguments: args })
    if (result.isError === true) {
      const text = firstTextContent(result.content) ?? 'tool returned error'
      throw new NotionMCPError(`Notion MCP tool error: ${text}`, { raw: result })
    }
    if (isRecord(result.structuredContent)) return result.structuredContent
    if (!Array.isArray(result.content) || result.content.length === 0) {
      throw new NotionMCPError('empty tool result', { raw: result })
    }
    const text = firstTextContent(result.content)
    if (text === null) {
      throw new NotionMCPError('empty tool result', { raw: result })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new NotionMCPError('failed to parse tool result', { raw: text })
    }
    if (!isRecord(parsed)) {
      throw new NotionMCPError('failed to parse tool result', { raw: text })
    }
    return parsed
  }
}

export class NotionAPIError extends ApiError {
  constructor(
    message: string,
    status: number | null = null,
    public readonly code: string | null = null,
  ) {
    super(message, status)
    this.name = 'NotionAPIError'
  }
}

function errorOf(response: Response, body: string, secrets: string[]): NotionAPIError {
  const payload = errorBody(body)
  const message = stringOf(payload, 'message')
  const code = pickString(payload, 'code')
  return new NotionAPIError(
    message ? maskValues(message, secrets) : `Notion API error: HTTP ${String(response.status)}`,
    response.status,
    code === null ? null : maskValues(code, secrets),
  )
}

/** Refuse a list response Notion marked incomplete. */
export function completePage(page: JsonObject): JsonObject {
  const status = asObject(page.request_status)
  if (status.type === 'incomplete') {
    const reason =
      typeof status.incomplete_reason === 'string' ? status.incomplete_reason : 'unknown'
    throw new NotionAPIError(`Notion query incomplete: ${reason}`, null, reason)
  }
  return page
}

export interface RestCall {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  path: string
  query?: Record<string, unknown>
  /**
   * Any JSON value, not only an object: `ntn api` sends whatever `--data`
   * or the pipe carried, verbatim, with no client-side object check.
   */
  body?: unknown
  /**
   * Per-request headers, which `ntn api` collects from its `Header:Value`
   * inputs. Applied last so a caller can override a default, which is what the
   * real CLI does (probed on the wire against ntn 0.21.9).
   */
  headers?: Record<string, string>
  /** A multipart body, sent in place of JSON with its own content type. */
  form?: FormData
}

function restCallFor(name: string, args: Record<string, unknown>): RestCall {
  if (name === 'API-post-search') {
    return { method: 'POST', path: '/search', body: args }
  }
  if (name === 'API-post-page') {
    return { method: 'POST', path: '/pages', body: args }
  }
  if (name === 'API-retrieve-a-page') {
    const { page_id, ...rest } = args
    return { method: 'GET', path: `/pages/${String(page_id)}`, query: rest }
  }
  if (name === 'API-retrieve-block-children') {
    const { block_id, ...rest } = args
    return { method: 'GET', path: `/blocks/${String(block_id)}/children`, query: rest }
  }
  if (name === 'API-retrieve-a-database') {
    const { database_id, ...rest } = args
    return { method: 'GET', path: `/databases/${String(database_id)}`, query: rest }
  }
  if (name === 'API-retrieve-a-data-source') {
    const { data_source_id, ...rest } = args
    return { method: 'GET', path: `/data_sources/${String(data_source_id)}`, query: rest }
  }
  if (name === 'API-post-data-source-query') {
    const { data_source_id, ...rest } = args
    return { method: 'POST', path: `/data_sources/${String(data_source_id)}/query`, body: rest }
  }
  if (name === 'API-patch-block-children') {
    const { block_id, ...rest } = args
    return { method: 'PATCH', path: `/blocks/${String(block_id)}/children`, body: rest }
  }
  if (name === 'API-patch-page') {
    const { page_id, ...rest } = args
    return { method: 'PATCH', path: `/pages/${String(page_id)}`, body: rest }
  }
  if (name === 'API-create-a-comment') {
    return { method: 'POST', path: '/comments', body: args }
  }
  if (name === 'API-get-self') {
    return { method: 'GET', path: '/users/me' }
  }
  if (name === 'API-retrieve-page-markdown') {
    const { page_id, ...rest } = args
    return { method: 'GET', path: `/pages/${String(page_id)}/markdown`, query: rest }
  }
  if (name === 'API-patch-page-markdown') {
    const { page_id, ...rest } = args
    return { method: 'PATCH', path: `/pages/${String(page_id)}/markdown`, body: rest }
  }
  throw new NotionAPIError(`unsupported Notion tool: ${name}`)
}

export class HttpNotionTransport implements NotionTransport {
  readonly answers = new CommandAnswers()
  // Read on each call, so a client built before the host wraps fetch still
  // sends through the wrapper that judges its network rule and policies.
  protected readonly fetch: typeof fetch = (input, init) => globalThis.fetch(input, init)
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly apiVersion: string
  private readonly timeout: number | undefined

  constructor(opts: NotionConfig) {
    this.apiKey = opts.apiKey
    this.baseUrl = opts.baseUrl ?? DEFAULT_API_BASE_URL
    this.apiVersion = opts.apiVersion ?? API_VERSION
    this.timeout = opts.timeout
  }

  // The one place a request is actually made. `ntn api` is a typed path
  // through the same entry point rather than a second client, so a header or an
  // error shape can never differ between a named verb and a raw call.
  async request(call: RestCall): Promise<Record<string, unknown>> {
    const params: Record<string, string | number | boolean> = {}
    for (const [key, value] of Object.entries(call.query ?? {})) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        params[key] = value
      }
    }
    // GET and DELETE carry no body: the only route DELETE exists on is
    // /v1/blocks/{id}, whose whole payload is the id in the path.
    const withBody = call.method !== 'GET' && call.method !== 'DELETE'
    const send = (read: 'json' | 'text') =>
      apiRequest(call.method, `${this.baseUrl}${call.path}`, {
        fetchFn: this.fetch,
        timeout: this.timeout,
        headers: mergeHeaders(
          {
            Authorization: `Bearer ${this.apiKey}`,
            'Notion-Version': this.apiVersion,
            ...(call.form === undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          call.headers,
        ),
        params,
        ...(call.form !== undefined
          ? { body: call.form }
          : withBody
            ? { json: call.body ?? {} }
            : {}),
        read,
        errorOf: (response, text) =>
          errorOf(response, text, [this.apiKey, ...headerSecrets(call.headers ?? {})]),
        retry: RATE_LIMIT_RETRY,
      })
    // A search and a data source's query are reads sent as a POST.
    const asks =
      call.method === 'GET' ||
      (call.method === 'POST' && (call.path === '/search' || call.path.endsWith('/query')))
    // Overrides can select another account or version. Keep credentials
    // out of the cache key and leave the default answer intact.
    let data: unknown
    if (!asks) data = await this.answers.change(() => send('json'))
    else if (call.form !== undefined || (call.headers && Object.keys(call.headers).length > 0)) {
      data = await send('json')
    } else {
      data = await this.answers.ask([call.method, call.path, params, call.body], send)
    }
    return (data ?? {}) as Record<string, unknown>
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(restCallFor(name, args))
  }
}
