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

import { conditionBasis, conditionVersion, stale } from '../../cache/context.ts'
import type { WriteCondition } from '../../cache/types.ts'
import { enoent } from '../../errors/fs.ts'
import type { StaleWriteError } from '../../errors/types.ts'
import { ByteSpool, sizeOf } from '../../io/spool.ts'
import type { PathSpec } from '../../types.ts'
import type { ByteWindow } from '../../utils/ranges.ts'
import type { BoxTokenManager } from './transport.ts'
import {
  BoxApiError,
  boxDelete,
  boxGet,
  boxGetBytes,
  boxGetStream,
  boxOptions,
  boxPostJson,
  boxPutJson,
  boxUploadMultipart,
  boxUploadSession,
} from './transport.ts'
import { CONFLICT_STATUS, GONE_STATUS, LOST_STATUS, UPLOAD_SESSION_MIN } from './constants.ts'

/**
 * The refusal an `If-Match` request met (412 changed, 404 gone), null for any
 * other or a request that went plain. Mirrors Python's `refused`.
 */
export async function refused(
  path: PathSpec,
  err: unknown,
  cond: WriteCondition | null,
  etag: string | null,
): Promise<StaleWriteError | null> {
  if (cond?.kind === 'absent') {
    if (!(err instanceof BoxApiError) || err.status !== CONFLICT_STATUS) return null
    return stale(path, { version: conditionBasis(cond) })
  }
  if (etag === null || etag === '' || !(err instanceof BoxApiError)) return null
  if (err.status !== LOST_STATUS && err.status !== GONE_STATUS) return null
  return stale(path, { version: conditionVersion(cond) })
}

/** The header that conditions a request on `etag`, empty to go plain. */
export function ifMatch(etag: string | null): Record<string, string> {
  return etag !== null && etag !== '' ? { 'If-Match': etag } : {}
}

// Box answers a folder id that has been deleted, or was never reachable,
// with 404, and BoxApiError carries only an HTTP status. Stamping that one
// status as ENOENT here keeps a single definition of absence: stat, readdir
// and du's walk all read the POSIX code instead of sniffing a status, so a
// 401/429/5xx stays a failure rather than reading back as a missing path.
export async function absentOn404<T>(virtual: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (err) {
    if (err instanceof BoxApiError && err.status === 404) throw enoent(virtual)
    throw err
  }
}

export interface BoxItem {
  type: 'file' | 'folder' | 'web_link'
  id: string
  name: string
  size?: number
  modified_at?: string
  etag?: string
  sha1?: string
  parent?: { id: string; type: 'folder' } | null
}

const LIST_FIELDS = 'id,name,type,size,modified_at,etag,sha1,parent'
const SEARCH_FIELDS = 'id,name,type,path_collection'
const ITEM_FIELDS = 'type,id,name,size,modified_at,etag,sha1,path_collection,item_status'
const SEARCH_PAGE = 200
// Box search serves at most 10,000 matches across all pages; a result set
// that reaches the ceiling may be incomplete and must not narrow a scan.
const MAX_SEARCH_MATCHES = 10_000
const EVENTS_PAGE = 500

export interface BoxSearchItem extends Pick<BoxItem, 'type' | 'id' | 'name'> {
  path_collection?: {
    total_count: number
    entries: { type: 'folder'; id: string; name: string }[]
  }
}

/**
 * List every item in a Box folder, following offset pagination: `pageSize`
 * items per request, and no request past the one that brings `limit` items
 * other than web links (bookmarks no listing names). Mirrors Python's
 * `list_folder_items`.
 */
export async function listFolderItems(
  tm: BoxTokenManager,
  folderId: string,
  opts: { pageSize?: number; limit?: number } = {},
): Promise<BoxItem[]> {
  const pageSize = opts.pageSize ?? 1000
  const out: BoxItem[] = []
  let offset = 0
  let named = 0
  for (;;) {
    const data = (await boxGet(tm, `${tm.apiBase}/folders/${folderId}/items`, {
      fields: LIST_FIELDS,
      limit: pageSize,
      offset,
    })) as {
      total_count: number
      entries: BoxItem[]
      offset: number
      limit: number
    }
    for (const item of data.entries) out.push(item)
    offset += data.entries.length
    named += data.entries.filter((item) => item.type !== 'web_link').length
    if (offset >= data.total_count || data.entries.length === 0) {
      break
    }
    if (opts.limit !== undefined && named >= opts.limit) break
  }
  return out
}

/** One user event from `GET /events`; `source` is the item it is about. */
export interface BoxEvent {
  type?: string
  event_id?: string
  event_type?: string
  created_at?: string
  source?: unknown
}

interface EventsResponse {
  chunk_size?: number
  next_stream_position?: string | number | null
  entries?: BoxEvent[]
}

/** A `realtime_server` entry from `OPTIONS /events`. */
export interface BoxRealtimeServer {
  type: 'realtime_server'
  url: string
  ttl?: string | number
  max_retries?: string | number
  retry_timeout?: number
}

function nextPosition(data: EventsResponse): string | null {
  const value = data.next_stream_position
  return value === undefined || value === null || value === '' ? null : String(value)
}

// Box spells a stream position as a JSON number near 1.15e18, past the 2**53
// a JavaScript number holds exactly, so the position is kept as the digits
// Box sent rather than parsed into one. Mirrors Python's `_events_page`.
async function eventsPage(
  tm: BoxTokenManager,
  params: Record<string, string | number>,
): Promise<EventsResponse> {
  const text = (await boxGet(tm, `${tm.apiBase}/events`, params, 'text')) as string
  const quoted = text.replace(/("next_stream_position"\s*:\s*)(-?\d+)/g, '$1"$2"')
  return JSON.parse(quoted) as EventsResponse
}

/** The current head of the user's event stream. */
export async function eventsNow(tm: BoxTokenManager, streamType: string): Promise<string> {
  const data = await eventsPage(tm, { stream_type: streamType, stream_position: 'now' })
  const position = nextPosition(data)
  if (position === null) throw new Error('Box GET /events returned no next_stream_position')
  return position
}

/**
 * Every user event after `streamPosition`, and the new position.
 *
 * Box may answer with fewer events than `limit` while more remain, so only an
 * empty page ends the read. A page of events that does not move the position
 * on is refused: reading it again would return the same page for as long as
 * the server keeps answering that way.
 */
export async function eventsSince(
  tm: BoxTokenManager,
  streamPosition: string,
  streamType: string,
  opts: { limit?: number } = {},
): Promise<{ entries: BoxEvent[]; position: string }> {
  const limit = opts.limit ?? EVENTS_PAGE
  const out: BoxEvent[] = []
  let position = streamPosition
  for (;;) {
    const data = await eventsPage(tm, {
      stream_type: streamType,
      stream_position: position,
      limit,
    })
    const entries = data.entries ?? []
    const advanced = nextPosition(data)
    if (entries.length === 0) return { entries: out, position: advanced ?? position }
    if (advanced === null || advanced === position) {
      throw new Error('Box GET /events returned events but did not advance next_stream_position')
    }
    for (const item of entries) out.push(item)
    position = advanced
  }
}

/**
 * The long-poll server for the user's event stream.
 *
 * `OPTIONS /events` hands back a `realtime_server` entry; a GET on its `url`
 * with `&stream_position=<position>` blocks until Box answers `new_change`
 * (read the events) or `reconnect` (ask for a new server). The loop is the
 * caller's.
 */
export async function realtimeServer(tm: BoxTokenManager): Promise<BoxRealtimeServer> {
  const data = (await boxOptions(tm, `${tm.apiBase}/events`)) as {
    entries?: BoxRealtimeServer[]
  }
  const server = data.entries?.[0]
  if (server === undefined) throw new Error('Box OPTIONS /events returned no realtime server')
  return server
}

export async function getFolderInfo(tm: BoxTokenManager, folderId: string): Promise<BoxItem> {
  return (await boxGet(tm, `${tm.apiBase}/folders/${folderId}`)) as BoxItem
}

/** `GET /files/{id}`: a file's live metadata, with its ancestry and status. */
export interface BoxFileInfo extends BoxItem, Pick<BoxSearchItem, 'path_collection'> {
  item_status?: string
}

/** One file's live metadata: its sha1, name, ancestry and status. */
export async function getFileInfo(tm: BoxTokenManager, fileId: string): Promise<BoxFileInfo> {
  return (await boxGet(tm, `${tm.apiBase}/files/${fileId}`, {
    fields: ITEM_FIELDS,
  })) as BoxFileInfo
}

export async function downloadFile(
  tm: BoxTokenManager,
  fileId: string,
  window?: ByteWindow,
): Promise<Uint8Array> {
  return boxGetBytes(tm, `${tm.apiBase}/files/${fileId}/content`, undefined, window)
}

export async function* downloadFileStream(
  tm: BoxTokenManager,
  fileId: string,
): AsyncIterable<Uint8Array> {
  for await (const chunk of boxGetStream(tm, `${tm.apiBase}/files/${fileId}/content`)) {
    yield chunk
  }
}

/**
 * Name+content search scoped to a folder subtree. Pages Box `/search` with
 * `ancestor_folder_ids` scoping and `content_types=name,file_content` so the
 * query matches file names and the server-indexed body text. Each returned
 * item carries `path_collection` (its ancestor chain) for mount-relative path
 * reconstruction. The boolean is true when the result reached the
 * 10,000-match ceiling (a truncated set is not a trustworthy superset).
 */
export async function searchContent(
  tm: BoxTokenManager,
  query: string,
  ancestorFolderId: string,
): Promise<{ items: BoxSearchItem[]; truncated: boolean }> {
  const out: BoxSearchItem[] = []
  let offset = 0
  for (;;) {
    const data = (await boxGet(tm, `${tm.apiBase}/search`, {
      query,
      ancestor_folder_ids: ancestorFolderId,
      content_types: 'name,file_content',
      type: 'file',
      fields: SEARCH_FIELDS,
      limit: SEARCH_PAGE,
      offset,
    })) as {
      total_count: number
      entries: BoxSearchItem[]
    }
    for (const item of data.entries) out.push(item)
    offset += data.entries.length
    if (out.length >= MAX_SEARCH_MATCHES) return { items: out, truncated: true }
    if (offset >= data.total_count || data.entries.length === 0) {
      return { items: out, truncated: false }
    }
  }
}

export async function uploadNewFile(
  tm: BoxTokenManager,
  parentId: string,
  name: string,
  data: Uint8Array | ByteSpool,
): Promise<unknown> {
  if (sizeOf(data) >= UPLOAD_SESSION_MIN)
    return boxUploadSession(
      tm,
      `${tm.uploadBase}/files/upload_sessions`,
      { folder_id: parentId, file_name: name },
      data,
    )
  if (data instanceof ByteSpool) data = await data.read(0, data.size)
  return boxUploadMultipart(
    tm,
    `${tm.uploadBase}/files/content`,
    { name, parent: { id: parentId } },
    name,
    data,
  )
}

export async function uploadFileVersion(
  tm: BoxTokenManager,
  fileId: string,
  name: string,
  data: Uint8Array | ByteSpool,
  etag: string | null = null,
): Promise<unknown> {
  if (sizeOf(data) >= UPLOAD_SESSION_MIN)
    return boxUploadSession(
      tm,
      `${tm.uploadBase}/files/${fileId}/upload_sessions`,
      { file_name: name },
      data,
      etag,
    )
  if (data instanceof ByteSpool) data = await data.read(0, data.size)
  return boxUploadMultipart(
    tm,
    `${tm.uploadBase}/files/${fileId}/content`,
    { name },
    name,
    data,
    ifMatch(etag),
  )
}

export async function createFolder(
  tm: BoxTokenManager,
  parentId: string,
  name: string,
): Promise<BoxItem> {
  return (await boxPostJson(tm, `${tm.apiBase}/folders`, {
    name,
    parent: { id: parentId },
  })) as BoxItem
}

export async function deleteFile(
  tm: BoxTokenManager,
  fileId: string,
  etag: string | null = null,
): Promise<void> {
  await boxDelete(tm, `${tm.apiBase}/files/${fileId}`, undefined, ifMatch(etag))
}

export async function deleteWebLink(tm: BoxTokenManager, linkId: string): Promise<void> {
  await boxDelete(tm, `${tm.apiBase}/web_links/${linkId}`)
}

export async function deleteFolder(
  tm: BoxTokenManager,
  folderId: string,
  recursive = true,
): Promise<void> {
  await boxDelete(tm, `${tm.apiBase}/folders/${folderId}`, {
    recursive: recursive ? 'true' : 'false',
  })
}

export async function updateFile(
  tm: BoxTokenManager,
  fileId: string,
  opts: { name?: string; parentId?: string; etag?: string | null },
): Promise<BoxItem> {
  const body: Record<string, unknown> = {}
  if (opts.name !== undefined) body.name = opts.name
  if (opts.parentId !== undefined) body.parent = { id: opts.parentId }
  return (await boxPutJson(
    tm,
    `${tm.apiBase}/files/${fileId}`,
    body,
    ifMatch(opts.etag ?? null),
  )) as BoxItem
}

export async function updateFolder(
  tm: BoxTokenManager,
  folderId: string,
  opts: { name?: string; parentId?: string; etag?: string | null },
): Promise<BoxItem> {
  const body: Record<string, unknown> = {}
  if (opts.name !== undefined) body.name = opts.name
  if (opts.parentId !== undefined) body.parent = { id: opts.parentId }
  return (await boxPutJson(
    tm,
    `${tm.apiBase}/folders/${folderId}`,
    body,
    ifMatch(opts.etag ?? null),
  )) as BoxItem
}

export async function copyFile(
  tm: BoxTokenManager,
  fileId: string,
  parentId: string,
  name?: string,
): Promise<BoxItem> {
  const body: Record<string, unknown> = { parent: { id: parentId } }
  if (name !== undefined) body.name = name
  return (await boxPostJson(tm, `${tm.apiBase}/files/${fileId}/copy`, body)) as BoxItem
}

export async function copyFolder(
  tm: BoxTokenManager,
  folderId: string,
  parentId: string,
  name?: string,
): Promise<BoxItem> {
  const body: Record<string, unknown> = { parent: { id: parentId } }
  if (name !== undefined) body.name = name
  return (await boxPostJson(tm, `${tm.apiBase}/folders/${folderId}/copy`, body)) as BoxItem
}
