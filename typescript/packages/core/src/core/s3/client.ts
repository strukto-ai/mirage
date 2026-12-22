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

import { concat } from '../../utils/bytes.ts'
import { DEFAULT_TIMEOUT } from '../api/constants.ts'
import type { S3Client } from '@aws-sdk/client-s3'
import { missingPeer } from '../../utils/optional_peer.ts'
import * as kp from '../../utils/key_prefix.ts'
import type { S3Config } from '../../vfs/s3/config.ts'
import type { S3Module } from './types.ts'
import { CONDITION_LOST_CODES, DENIED_CODES } from './constants.ts'

export function s3Key(path: string, config: S3Config): string {
  return kp.apply(config.keyPrefix ?? '', path)
}

let cachedModule: Promise<S3Module> | null = null

function copyOf<T extends object>(value: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(value) as object) as T, value)
}

/**
 * Give each request the retries a client of its own would have. The SDK draws
 * a client's retries from one allowance, and in adaptive mode one rate, which
 * many throttled requests at once would use up. The client's own strategy is
 * only copied, so it stays as the SDK made it.
 */
function retryRequestsApart(client: S3Client): void {
  const { config } = client
  const shared = config.retryStrategy
  config.retryStrategy = async () => {
    const strategy = copyOf(await shared())
    for (const [name, part] of Object.entries(strategy)) {
      if (typeof part === 'object' && part !== null)
        Object.assign(strategy, { [name]: copyOf(part as object) })
    }
    return strategy
  }
}

/**
 * Have the SDK make its plain HTTP agent now, by handing it a request that is
 * already aborted, so nothing is sent. Otherwise each of the first requests
 * running together makes one, and `destroy()` closes only the last.
 */
async function openHttpAgent(client: S3Client): Promise<void> {
  const request = { protocol: 'http:', method: 'GET', path: '/', headers: {} }
  try {
    await client.config.requestHandler.handle(request as never, {
      abortSignal: AbortSignal.abort(),
    })
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    client.destroy()
    throw err
  }
}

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

export async function createS3Client(config: S3Config): Promise<S3Client> {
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
  options.requestHandler = {
    connectionTimeout: (config.timeout ?? DEFAULT_TIMEOUT) * 1000,
    requestTimeout: (config.timeout ?? DEFAULT_TIMEOUT) * 1000,
    // Operations share a client, and each may hold a connection open.
    ...(config.httpAgentProvider !== undefined
      ? await config.httpAgentProvider()
      : { httpAgent: { maxSockets: Infinity }, httpsAgent: { maxSockets: Infinity } }),
  }
  const client = new mod.S3Client(options)
  retryRequestsApart(client)
  await openHttpAgent(client)
  return client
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
