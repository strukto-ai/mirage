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
  DROPBOX_API_BASE,
  DROPBOX_CONTENT_BASE,
  DROPBOX_TOKEN_URL,
  TOKEN_BUFFER_SECONDS,
  RESULT_HEADER,
  UPLOAD_CHUNK,
} from './constants.ts'
import { callerSignal } from '../../context/session_context.ts'
import {
  type ApiResponse,
  type ReadMode,
  apiRequest,
  loweredHeaders,
  stallTimeout,
} from '../api/client.ts'
import { TokenManager as OAuthTokenManager } from '../api/oauth.ts'
import { chunks } from '../../io/cooperative.ts'
import type { ByteSource } from '../../io/types.ts'
import { concat } from '../../utils/bytes.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { type ByteWindow } from '../../utils/ranges.ts'
import type { JsonValue } from '../../types.ts'
import { ApiError } from '../api/errors.ts'
import type { DropboxConfig } from '../../vfs/dropbox/config.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.core.dropbox.client')

// The Dropbox-API-Arg header carries JSON, and a header is a ByteString:
// a path with a character past U+00FF makes fetch refuse the request.
// Dropbox reads JSON escapes there, so every non-ASCII character goes as
// \uXXXX, which is what python's json.dumps sends by default.
function headerJson(arg: Record<string, JsonValue>): string {
  return JSON.stringify(arg).replace(
    /[\u007f-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

export class DropboxApiError extends ApiError {
  declare readonly status: number
  /** Dropbox `error_summary` (e.g. "path/not_found/..", "path/conflict/folder/.."). */
  readonly summary: string
  constructor(message: string, status: number, summary = '') {
    super(message, status)
    this.summary = summary
    this.name = 'DropboxApiError'
  }
}

/** An error body's `error_summary`, or '' when it carries no string. */
function summaryOf(text: string): string {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return ''
  }
  if (typeof body !== 'object' || body === null) return ''
  const summary = (body as Record<string, unknown>).error_summary
  return typeof summary === 'string' ? summary : ''
}

function errorOf(label: string): (r: Response, text: string) => DropboxApiError {
  return (r, text) =>
    new DropboxApiError(`Dropbox ${label} → ${String(r.status)} ${text}`, r.status, summaryOf(text))
}

function tokenUrlOf(config: DropboxConfig): string {
  if (config.endpoint === undefined || config.endpoint === '') return DROPBOX_TOKEN_URL
  return `${rstripSlash(config.endpoint)}/oauth2/token`
}

async function refreshAccessToken(config: DropboxConfig): Promise<[string, number]> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: config.refreshToken ?? '',
    client_id: config.clientId ?? '',
  })
  if (config.clientSecret !== undefined && config.clientSecret !== '') {
    body.set('client_secret', config.clientSecret)
  }
  const data = (await apiRequest('POST', tokenUrlOf(config), {
    timeout: config.timeout,
    errorOf: (r, text) =>
      new DropboxApiError(`Dropbox token refresh → ${String(r.status)} ${text}`, r.status),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })) as { access_token: string; expires_in: number }
  return [data.access_token, data.expires_in]
}

export class DropboxTokenManager extends OAuthTokenManager {
  readonly apiBase: string
  readonly contentBase: string
  private readonly config: DropboxConfig

  constructor(config: DropboxConfig) {
    super(TOKEN_BUFFER_SECONDS, undefined, config.timeout)
    this.config = config
    if (config.endpoint !== undefined && config.endpoint !== '') {
      const base = `${rstripSlash(config.endpoint)}/2`
      this.apiBase = base
      this.contentBase = base
    } else {
      this.apiBase = DROPBOX_API_BASE
      this.contentBase = DROPBOX_CONTENT_BASE
    }
    if (config.accessToken) {
      this.seed(config.accessToken, Number.POSITIVE_INFINITY)
    } else if (!config.clientId || !config.refreshToken) {
      throw new Error('DropboxTokenManager: provide accessToken, or clientId and refreshToken')
    }
  }

  protected async refreshPair(): Promise<[string, number]> {
    if (this.config.refreshFn !== undefined) {
      const result = await this.config.refreshFn(this.config.refreshToken ?? '')
      return [result.accessToken, result.expiresIn]
    }
    return refreshAccessToken(this.config)
  }
}

async function dropboxAuthHeaders(tm: DropboxTokenManager): Promise<Record<string, string>> {
  const token = await tm.getToken(callerSignal())
  return { Authorization: `Bearer ${token}` }
}

export async function dropboxRpc(
  tm: DropboxTokenManager,
  endpoint: string,
  body: unknown,
): Promise<unknown> {
  const headers = await dropboxAuthHeaders(tm)
  return apiRequest('POST', `${tm.apiBase}${endpoint}`, {
    timeout: tm.timeout,
    errorOf: errorOf(`POST ${endpoint}`),
    headers: { ...headers, 'Content-Type': 'application/json' },
    json: body,
  })
}

/**
 * Upload one file as its bytes are read, overwriting, and return the reply
 * as decoded. Given a `rev`, the upload goes in `update` mode: Dropbox stores
 * it only while the file is still that revision, and answers a 409
 * `path/conflict` otherwise. With `add` it goes in `add` mode, strictly:
 * Dropbox stores it only while nothing is at the path, the same bytes
 * included, and answers that 409 otherwise.
 *
 * One `UPLOAD_CHUNK` is held at a time. A payload that ends within it goes in
 * one files/upload; a longer one through an upload session, whose first chunk
 * opens it, each later one appends to it and the last finishes it on those
 * terms, so a source that fails midway leaves the session unfinished and
 * nothing lands. `signal` stops the read.
 *
 * The reply is the stored FileMetadata; it is not checked here, since the
 * upload has landed once the call returns and the writer's `uploadToken`
 * reads it without throwing.
 */
export async function dropboxUpload(
  tm: DropboxTokenManager,
  path: string,
  data: ByteSource,
  rev: string | null = null,
  add = false,
  signal?: AbortSignal,
): Promise<unknown> {
  const commit: Record<string, JsonValue> =
    rev !== null
      ? { path, mode: { '.tag': 'update', update: rev }, mute: true, autorename: false }
      : add
        ? { path, mode: 'add', mute: true, autorename: false, strict_conflict: true }
        : { path, mode: 'overwrite', mute: true }
  let held: Uint8Array[] = []
  let used = 0
  let session: string | null = null
  let offset = 0
  for await (const piece of chunks(data, signal)) {
    // Copied: the producer may write into what it handed on once pulled again.
    held.push(new Uint8Array(piece))
    used += piece.byteLength
    while (used > UPLOAD_CHUNK) {
      const joined = concat(held)
      const body = joined.subarray(0, UPLOAD_CHUNK)
      held = [joined.slice(UPLOAD_CHUNK)]
      used -= UPLOAD_CHUNK
      if (session === null) {
        const opened = (await sessionRequest(tm, path, 'start', { close: false }, body)) as {
          session_id: string
        }
        session = opened.session_id
      } else {
        const cursor = { session_id: session, offset }
        await sessionRequest(tm, path, 'append_v2', { cursor, close: false }, body)
      }
      offset += UPLOAD_CHUNK
    }
  }
  const rest = concat(held)
  if (session !== null) {
    const cursor = { session_id: session, offset }
    const finished = (await sessionRequest(
      tm,
      path,
      'finish',
      { cursor, commit },
      rest,
      'response',
    )) as ApiResponse
    return finished.data
  }
  const resp = (await apiRequest('POST', `${tm.contentBase}/files/upload`, {
    timeout: tm.timeout,
    errorOf: errorOf(`upload ${path}`),
    headers: {
      ...(await dropboxAuthHeaders(tm)),
      'Dropbox-API-Arg': headerJson(commit),
      'Content-Type': 'application/octet-stream',
    },
    body: rest as unknown as BodyInit,
    read: 'response',
  })) as ApiResponse
  return resp.data
}

/**
 * Download a file, or a byte range of it, with its result header: the raw
 * `Dropbox-API-Result`, or null when the response carries none
 * (`fingerprint.resultOf` reads it).
 */
export async function dropboxDownload(
  tm: DropboxTokenManager,
  path: string,
  window?: ByteWindow,
): Promise<[Uint8Array, string | null]> {
  const headers = await dropboxAuthHeaders(tm)
  const resp = (await apiRequest('POST', `${tm.contentBase}/files/download`, {
    timeout: tm.timeout,
    errorOf: errorOf(`download ${path}`),
    headers: { ...headers, 'Dropbox-API-Arg': headerJson({ path }) },
    read: 'bytes_response',
    window,
  })) as ApiResponse
  return [resp.data as Uint8Array, resp.headers[RESULT_HEADER.toLowerCase()] ?? null]
}

/**
 * Stream a file's bytes; `onResponse` is handed its headers, lower-cased as
 * `bytes_response` hands them, before the first chunk.
 */
export async function* dropboxDownloadStream(
  tm: DropboxTokenManager,
  path: string,
  onResponse?: (headers: Record<string, string>) => void,
): AsyncIterable<Uint8Array> {
  const headers = await dropboxAuthHeaders(tm)
  const url = `${tm.contentBase}/files/download`
  const r = await stallTimeout(tm.timeout)(url, {
    method: 'POST',
    headers: { ...headers, 'Dropbox-API-Arg': headerJson({ path }) },
  })
  if (!r.ok) {
    const text = await r.text().catch(() => '')
    throw new DropboxApiError(
      `Dropbox download ${path} → ${String(r.status)} ${text}`,
      r.status,
      summaryOf(text),
    )
  }
  try {
    onResponse?.(loweredHeaders(r.headers))
  } catch (err) {
    await r.body?.cancel().catch((cancelErr: unknown) => {
      logger.debug?.(`Dropbox download ${path}: body cancel failed ${String(cancelErr)}`)
    })
    throw err
  }
  if (r.body === null) return
  const reader = r.body.getReader()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    yield value
  }
}

async function sessionRequest(
  tm: DropboxTokenManager,
  path: string,
  action: string,
  arg: Record<string, JsonValue>,
  data: Uint8Array,
  read: ReadMode = 'json',
): Promise<unknown> {
  return apiRequest('POST', `${tm.contentBase}/files/upload_session/${action}`, {
    timeout: tm.timeout,
    errorOf: errorOf(`upload ${path}`),
    headers: {
      ...(await dropboxAuthHeaders(tm)),
      'Content-Type': 'application/octet-stream',
      'Dropbox-API-Arg': headerJson(arg),
    },
    body: data as unknown as BodyInit,
    read,
  })
}
