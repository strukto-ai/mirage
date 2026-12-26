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

import * as z from 'zod'
import type { DatabricksVolumeClient } from './client.ts'
import { ByteSpool } from '../../io/spool.ts'
import type { ByteWindow } from '../../utils/ranges.ts'
import { apiRequest, apiStream, NO_RETRY } from '../api/client.ts'
import { DatabricksVolumeCredentialError, errorOf } from './errors.ts'
import type { DirectoryEntry as DirectoryRow, FileMetadata } from './types.ts'

type Endpoint = 'files' | 'directories'

/** The Files API takes a file in one PUT of at most 5 GiB. */
export const MAX_UPLOAD_SIZE = 5 * 1024 ** 3

const DirectoryEntry = z.object({
  path: z.string(),
  is_directory: z.boolean().default(false),
  file_size: z.number().int().nonnegative().nullish(),
  last_modified: z.number().int().nullish(),
})
const DirectoryPage = z.object({
  contents: z.array(DirectoryEntry).default([]),
  next_page_token: z.string().nullish(),
})

function url(client: DatabricksVolumeClient, endpoint: Endpoint, path: string): string {
  const encoded = path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')
  return `${client.host}/api/2.0/fs/${endpoint}${encoded}`
}

async function headers(client: DatabricksVolumeClient): Promise<Record<string, string>> {
  const credential = client.config.token
  let token: unknown
  try {
    token = typeof credential === 'function' ? await credential() : credential
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause
    throw new DatabricksVolumeCredentialError(cause)
  }
  if (typeof token !== 'string' || token.trim() === '' || /[\r\n]/.test(token)) {
    throw new Error('databricks_volume: token must be a nonblank string without CR or LF')
  }
  return { Authorization: `Bearer ${token}` }
}

async function request(
  client: DatabricksVolumeClient,
  method: string,
  endpoint: Endpoint,
  path: string,
  options: Pick<Parameters<typeof apiRequest>[2], 'read' | 'params' | 'body' | 'window'> = {},
): Promise<unknown> {
  return apiRequest(method, url(client, endpoint, path), {
    ...options,
    headers: {
      ...(await headers(client)),
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/octet-stream' }),
    },
    errorOf,
    retry: NO_RETRY,
    timeout: client.config.timeout,
  })
}

export async function getMetadata(
  client: DatabricksVolumeClient,
  path: string,
): Promise<FileMetadata> {
  const response = z
    .object({ headers: z.record(z.string(), z.string()) })
    .parse(await request(client, 'HEAD', 'files', path, { read: 'response' }))
  const length = response.headers['content-length']
  const parsed = length === undefined || length === '' ? null : Number(length)
  return {
    contentLength: parsed !== null && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null,
    lastModified: response.headers['last-modified'] ?? null,
  }
}

export async function getDirectoryMetadata(
  client: DatabricksVolumeClient,
  path: string,
): Promise<void> {
  await request(client, 'HEAD', 'directories', path, { read: 'none' })
}

/**
 * A directory's entries, a page at a time; no page past the one that
 * brings `limit` entries. Mirrors Python's `list_directory_contents`.
 */
export async function listDirectoryContents(
  client: DatabricksVolumeClient,
  path: string,
  limit?: number,
): Promise<DirectoryRow[]> {
  const entries: DirectoryRow[] = []
  let token: string | null | undefined
  do {
    const page = DirectoryPage.parse(
      await request(client, 'GET', 'directories', path, {
        params: token === undefined || token === null ? {} : { page_token: token },
      }),
    )
    entries.push(
      ...page.contents.map((entry) => ({
        path: entry.path,
        isDirectory: entry.is_directory,
        fileSize: entry.file_size ?? null,
        lastModified: entry.last_modified ?? null,
      })),
    )
    token = page.next_page_token
    if (limit !== undefined && entries.length >= limit) break
  } while (token !== undefined && token !== null && token !== '')
  return entries
}

export async function download(
  client: DatabricksVolumeClient,
  path: string,
  window?: ByteWindow,
): Promise<Uint8Array> {
  return z.instanceof(Uint8Array).parse(
    await request(client, 'GET', 'files', path, {
      read: 'bytes',
      window,
    }),
  )
}

export async function* downloadStream(
  client: DatabricksVolumeClient,
  path: string,
): AsyncIterable<Uint8Array> {
  const requestHeaders = await headers(client)
  yield* apiStream(url(client, 'files', path), {
    headers: requestHeaders,
    errorOf,
    timeout: client.config.timeout,
  })
}

/**
 * Put one file in a single PUT, at most `MAX_UPLOAD_SIZE` bytes; a spool goes
 * up as its fetch body, streamed from where it spilled. Mirrors Python's
 * `upload`.
 */
export async function upload(
  client: DatabricksVolumeClient,
  path: string,
  data: Uint8Array | ByteSpool,
  overwrite: boolean,
): Promise<void> {
  const body = data instanceof ByteSpool ? await data.body('fetch') : new Uint8Array(data)
  await request(client, 'PUT', 'files', path, {
    params: { overwrite },
    body: body as Uint8Array<ArrayBuffer> | Blob,
    read: 'none',
  })
}

export async function createDirectory(client: DatabricksVolumeClient, path: string): Promise<void> {
  await request(client, 'PUT', 'directories', path, { read: 'none' })
}

export async function deleteFile(client: DatabricksVolumeClient, path: string): Promise<void> {
  await request(client, 'DELETE', 'files', path, { read: 'none' })
}

export async function deleteDirectory(client: DatabricksVolumeClient, path: string): Promise<void> {
  await request(client, 'DELETE', 'directories', path, { read: 'none' })
}
