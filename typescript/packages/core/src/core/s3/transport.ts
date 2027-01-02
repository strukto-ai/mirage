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

import { concat } from '../../stdlib/bytes.ts'
import { DEFAULT_TIMEOUT } from '../api/constants.ts'
import type { S3Client } from '@aws-sdk/client-s3'
import { missingPeer } from '../../utils/optional_peer.ts'
import * as kp from '../../utils/key_prefix.ts'
import type { S3Connections } from './client.ts'
import type { S3Config } from '../../vfs/s3/config.ts'
import type { S3Module } from './types.ts'
import { CONDITION_LOST_CODES, DENIED_CODES } from './constants.ts'

export function s3Key(path: string, config: S3Config): string {
  return kp.apply(config.keyPrefix ?? '', path)
}

let cachedModule: Promise<S3Module> | null = null

/**
 * Load the S3 "command module" (GetObjectCommand etc.). When `config`
 * has a presignedUrlProvider — the browser runtime path — skip the AWS
 * SDK entirely and return a set of tagged data-only shim classes that
 * the browser-side client knows how to dispatch via fetch().
 *
 * Mirrors Python's `async_session(config)` abstraction: one seam,
 * two implementations (boto3 vs. presigner+fetch), same call surface.
 */
export async function loadS3Module(config?: S3Config): Promise<S3Module> {
  if (config?.presignedUrlProvider !== undefined) {
    const { BROWSER_S3_MODULE } = await import('./client_browser.ts')
    return BROWSER_S3_MODULE
  }
  cachedModule ??= import('@aws-sdk/client-s3').catch(
    missingPeer({
      feature: 'S3VFS',
      packageName: '@aws-sdk/client-s3',
      docsUrl: 'https://docs.mirage.strukto.ai/typescript/install',
    }),
  ) as unknown as Promise<S3Module>
  return cachedModule
}

/** @param connections send over these rather than ones the client opens. */
export async function createS3Client(
  config: S3Config,
  connections?: S3Connections,
): Promise<S3Client> {
  if (config.presignedUrlProvider !== undefined) {
    const { createBrowserS3Client } = await import('./client_browser.ts')
    return createBrowserS3Client(config) as unknown as S3Client
  }
  const mod = await loadS3Module()
  const options: Record<string, unknown> = {}
  if (config.region !== undefined) options.region = config.region
  if (config.endpoint !== undefined) options.endpoint = config.endpoint
  if (config.forcePathStyle === true) options.forcePathStyle = true
  // The SDK treats `profile` as a per-client AWS_PROFILE: the default
  // credential chain resolves from that profile in the shared credentials
  // file. Explicit keys below still win, which is the precedence Python
  // gets from `aioboto3.Session(profile_name=...)` plus client kwargs.
  if (config.profile !== undefined) options.profile = config.profile
  if (config.accessKeyId !== undefined && config.secretAccessKey !== undefined) {
    options.credentials = {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      ...(config.sessionToken !== undefined ? { sessionToken: config.sessionToken } : {}),
    }
  }
  const seconds = config.timeout ?? DEFAULT_TIMEOUT
  const timedFetch = async (request: Request): Promise<Response> => {
    const late = new AbortController()
    const timer = setTimeout(() => {
      late.abort(new DOMException(`no answer for ${String(seconds)}s`, 'TimeoutError'))
    }, seconds * 1000)
    try {
      return await fetch(request, { signal: AbortSignal.any([request.signal, late.signal]) })
    } finally {
      clearTimeout(timer)
    }
  }
  options.requestHandler = connections ?? {
    connectionTimeout: seconds * 1000,
    requestTimeout: seconds * 1000,
    customFetch: timedFetch,
    ...(config.httpAgentProvider !== undefined ? await config.httpAgentProvider() : {}),
  }
  const client = new mod.S3Client(options)
  // The SDK's fetch handler, which alone names no protocol, leaves the timer
  // of its requestTimeout running after the answer, and a Durable Object with
  // a timer set stays awake, and billed, until it fires. There `timedFetch`
  // times the request, and its timer ends with the answer.
  const handler = client.config.requestHandler as S3Connections & {
    updateHttpClientConfig(key: 'requestTimeout', value: number): void
  }
  if (connections === undefined && handler.metadata === undefined)
    handler.updateHttpClientConfig('requestTimeout', 0)
  return client
}

/**
 * The SDK's HTTP handler, with no limit on its connections. It makes its plain
 * HTTP agent on the first request, one for each that runs together, and closes
 * only the last; a request already aborted has it made now and sends nothing.
 */
async function openHandler(config: S3Config, keepAlive: boolean): Promise<S3Connections> {
  const agent = { keepAlive, maxSockets: Infinity }
  const client = await createS3Client({
    ...config,
    httpAgentProvider: () => ({ httpAgent: agent, httpsAgent: agent }),
  })
  const handler = client.config.requestHandler as S3Connections
  try {
    await handler.handle({ protocol: 'http:' } as never, { abortSignal: AbortSignal.abort() })
  } catch (err) {
    if (!(err instanceof Error && err.name === 'AbortError')) throw err
  }
  return handler
}

/** Whether a connection ended before its request was answered. */
function isConnectionReset(err: unknown): boolean {
  const { code } = err as { code?: string }
  return code === 'ECONNRESET' || code === 'EPIPE'
}

/**
 * Whether a request is a read's own. The ones the SDK sends over the same
 * handler for credentials are POSTs; its SSO client's GETs use another.
 */
function isRead(request: unknown): boolean {
  return (request as { method: string }).method === 'GET'
}

/**
 * Connections that reads share. A server may close a kept one just as a read
 * takes it, so a read that finds its connection reset goes out once more on a
 * new one, which is not kept. Any other request takes a new connection and is
 * not repeated.
 */
export async function openReadConnections(config: S3Config): Promise<S3Connections> {
  const [kept, fresh] = await Promise.all([openHandler(config, true), openHandler(config, false)])
  return {
    ...(kept.metadata === undefined ? {} : { metadata: kept.metadata }),
    async handle(request: Parameters<S3Connections['handle']>[0], options) {
      if (!isRead(request)) return fresh.handle(request, options)
      try {
        return await kept.handle(request, options)
      } catch (err) {
        if (!isConnectionReset(err)) throw err
        return fresh.handle(request, options)
      }
    },
    destroy() {
      kept.destroy()
      fresh.destroy()
    },
  }
}

export function isNotFound(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number }; Code?: string }
  if (e.name === 'NoSuchKey' || e.name === 'NotFound') return true
  if (e.Code === 'NoSuchKey' || e.Code === '404') return true
  return e.$metadata?.httpStatusCode === 404
}

/**
 * Whether an S3 error means the key refuses this caller (403). Keyed on the
 * error's code; a bodiless reply (named Unknown) is judged on its status. A
 * HEAD carries no body, so a credential failure behind one reads as a
 * refusal, as does any 403 the browser client's presigned fetch answers.
 * Mirrors Python's `is_denied`.
 */
export function isDenied(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } }
  if (e.name !== undefined && DENIED_CODES.has(e.name)) return true
  const status = e.$metadata?.httpStatusCode
  return e.name === 'Unknown' && status !== undefined && DENIED_CODES.has(String(status))
}

/**
 * Whether a conditional request lost: the object changed since the version
 * sent (412), or another conditional write is in flight (409). Keyed on the
 * error's code, so any other 409 or 412, and auth, missing-key and transport
 * failures, keep their own meaning; a bodiless reply (named Unknown) is
 * judged on its status. Mirrors Python's `is_condition_lost`.
 */
export function isConditionLost(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } }
  if (e.name !== undefined && CONDITION_LOST_CODES.has(e.name)) return true
  const status = e.$metadata?.httpStatusCode
  return e.name === 'Unknown' && status !== undefined && CONDITION_LOST_CODES.has(String(status))
}

/**
 * Cancel a GET body that won't be read, so the rest of the object stops
 * downloading. Handles Node streams (`destroy()`), web streams (`cancel()`)
 * and the browser client's generator (`return()`).
 */
export async function discardBody(body: unknown): Promise<void> {
  const b = body as {
    destroy?: () => void
    cancel?: () => Promise<void>
    return?: () => Promise<unknown>
  } | null
  if (typeof b?.destroy === 'function') b.destroy()
  else if (typeof b?.cancel === 'function') await b.cancel()
  else if (typeof b?.return === 'function') await b.return()
}

export async function streamToBuffer(stream: unknown): Promise<Uint8Array> {
  if (stream === null || stream === undefined) return new Uint8Array()
  const s = stream as {
    transformToByteArray?: () => Promise<Uint8Array>
    [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>
  }
  if (typeof s.transformToByteArray === 'function') {
    return s.transformToByteArray()
  }
  if (typeof s[Symbol.asyncIterator] === 'function') {
    const chunks: Uint8Array[] = []
    for await (const chunk of s as AsyncIterable<Uint8Array>) {
      chunks.push(chunk)
    }
    return concat(chunks)
  }
  throw new Error('S3 response Body is not a readable stream')
}
