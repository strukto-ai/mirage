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

import { chunks } from '../../io/cooperative.ts'
import { asyncChain, closeQuietly } from '../../io/stream.ts'
import type { ByteSource } from '../../io/types.ts'
import { concat } from '../../utils/bytes.ts'
import { sha256Hex } from '../../utils/hash.ts'
import type { ByteWindow } from '../../utils/ranges.ts'
import { asObject, isRecord, stringOf } from '../../utils/records.ts'
import type { TokenManager } from './client.ts'
import {
  driveBase,
  driveUploadBase,
  googleDelete,
  googleGet,
  googleGetBytes,
  googleGetStream,
  googlePatch,
  googlePost,
  googleResumable,
  googleSendBytes,
} from './client.ts'
import { SIMPLE_UPLOAD_MAX } from './constants.ts'

// md5Checksum and headRevisionId are a file's token (driveFingerprint).
const FIELDS =
  'nextPageToken,' +
  'files(id,name,mimeType,driveId,size,quotaBytesUsed,' +
  'createdTime,modifiedTime,md5Checksum,headRevisionId,' +
  'capabilities/canEdit,parents)'

const DRIVE_FIELDS = 'nextPageToken,drives(id,name)'
const FILE_PAGE_SIZE = 1000

export const MIME_TO_EXT: Readonly<Record<string, string>> = Object.freeze({
  'application/vnd.google-apps.document': '.gdoc.json',
  'application/vnd.google-apps.spreadsheet': '.gsheet.json',
  'application/vnd.google-apps.presentation': '.gslide.json',
})

export interface DriveFile {
  id: string
  name: string
  mimeType?: string
  driveId?: string
  size?: string
  quotaBytesUsed?: string
  createdTime?: string
  modifiedTime?: string
  md5Checksum?: string
  sha1Checksum?: string
  sha256Checksum?: string
  headRevisionId?: string
  trashed?: boolean
  capabilities?: { canEdit?: boolean }
  parents?: string[]
}

interface ListResponse {
  files?: DriveFile[]
  nextPageToken?: string
  incompleteSearch?: boolean
}

export interface SharedDrive {
  id: string
  name: string
}

/** List a folder's untrashed children. */
export function listFiles(
  tm: TokenManager,
  opts: {
    folderId: string
    driveId?: string | null
    /** Stop paging once this many files are in hand. */
    limit?: number
    /** Keep only the items holding one of these exact names; empty keeps every name. */
    names?: readonly string[]
  },
): Promise<DriveFile[]> {
  const { folderId, driveId = null, names = [], limit } = opts
  const parts: string[] = [`'${folderId}' in parents`]
  if (names.length > 0) {
    parts.push(`(${names.map((one) => `name='${escapeQueryValue(one)}'`).join(' or ')})`)
  }
  parts.push('trashed=false')
  return queryFiles(tm, parts.join(' and '), driveId, limit)
}

/**
 * The untrashed children of several folders of one corpus, from one query
 * (`'a' in parents or 'b' in parents`), in the order a listing of each folder
 * returns them, stopping once `limit` files are in hand. Mirrors Python's
 * `list_children`.
 */
export function listChildren(
  tm: TokenManager,
  folderIds: readonly string[],
  driveId: string | null,
  limit?: number,
): Promise<DriveFile[]> {
  const parents = folderIds.map((id) => `'${escapeQueryValue(id)}' in parents`).join(' or ')
  return queryFiles(tm, `(${parents}) and trashed=false`, driveId, limit)
}

/**
 * The files a query names, newest first, a page at a time. Mirrors Python's
 * `_query_files`.
 */
async function queryFiles(
  tm: TokenManager,
  q: string,
  driveId: string | null,
  limit?: number,
): Promise<DriveFile[]> {
  const files: DriveFile[] = []
  const pageSize = limit === undefined ? FILE_PAGE_SIZE : Math.min(FILE_PAGE_SIZE, limit)
  let pageToken = ''
  for (;;) {
    const params: Record<string, string | number> = {
      q,
      fields: FIELDS,
      pageSize,
      orderBy: 'modifiedTime desc',
    }
    if (driveId !== null && driveId !== '') {
      params.corpora = 'drive'
      params.driveId = driveId
      params.includeItemsFromAllDrives = 'true'
      params.supportsAllDrives = 'true'
    }
    if (pageToken !== '') params.pageToken = pageToken
    const url = `${driveBase(tm)}/files`
    const data = (await googleGet(tm, url, params)) as ListResponse
    for (const item of data.files ?? []) files.push(item)
    if (limit !== undefined && files.length >= limit) break
    pageToken = data.nextPageToken ?? ''
    if (pageToken === '') break
  }
  return files
}

export async function listSharedDrives(tm: TokenManager): Promise<SharedDrive[]> {
  const drives: SharedDrive[] = []
  let pageToken = ''
  for (;;) {
    const params: Record<string, string | number> = {
      fields: DRIVE_FIELDS,
      pageSize: 100,
    }
    if (pageToken !== '') params.pageToken = pageToken
    const url = `${driveBase(tm)}/drives`
    const data = (await googleGet(tm, url, params)) as {
      drives?: SharedDrive[]
      nextPageToken?: string
    }
    for (const item of data.drives ?? []) drives.push(item)
    pageToken = data.nextPageToken ?? ''
    if (pageToken === '') break
  }
  return drives
}

/**
 * Ids of the files in `parentIds` Drive full-text search names, and whether
 * Drive searched every corpus it was asked for. Drive sorts no `fullText`
 * query, so none is asked for.
 */
export async function searchFiles(
  tm: TokenManager,
  text: string,
  parentIds: readonly string[],
): Promise<{ ids: string[]; complete: boolean }> {
  const parts = [`fullText contains '${escapeQueryValue(text)}'`, 'trashed=false']
  if (parentIds.length > 0) {
    parts.push(`(${parentIds.map((p) => `'${escapeQueryValue(p)}' in parents`).join(' or ')})`)
  }
  const q = parts.join(' and ')
  const ids: string[] = []
  let complete = true
  let pageToken = ''
  for (;;) {
    const params: Record<string, string | number> = {
      q,
      fields: 'nextPageToken,incompleteSearch,files(id)',
      pageSize: FILE_PAGE_SIZE,
      corpora: 'allDrives',
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
    }
    if (pageToken !== '') params.pageToken = pageToken
    const url = `${driveBase(tm)}/files`
    const data = (await googleGet(tm, url, params)) as ListResponse
    for (const f of data.files ?? []) ids.push(f.id)
    if (data.incompleteSearch === true) complete = false
    pageToken = data.nextPageToken ?? ''
    if (pageToken === '') break
  }
  return { ids, complete }
}

export async function downloadFile(
  tm: TokenManager,
  fileId: string,
  window?: ByteWindow,
): Promise<Uint8Array> {
  return googleGetBytes(tm, mediaUrl(tm, fileId), window)
}

/** Stream a regular file from Drive as it downloads. */
export function downloadFileStream(
  tm: TokenManager,
  fileId: string,
): AsyncGenerator<Uint8Array, void> {
  return googleGetStream(tm, mediaUrl(tm, fileId))
}

function mediaUrl(tm: TokenManager, fileId: string): string {
  return `${driveBase(tm)}/files/${fileId}?alt=media&supportsAllDrives=true`
}

/** A pinned revision's content (binary files only). */
export async function downloadRevision(
  tm: TokenManager,
  fileId: string,
  revisionId: string,
  window?: ByteWindow,
): Promise<Uint8Array> {
  return googleGetBytes(tm, revisionUrl(tm, fileId, revisionId), window)
}

/** Stream a pinned revision's content as it downloads. */
export function downloadRevisionStream(
  tm: TokenManager,
  fileId: string,
  revisionId: string,
): AsyncGenerator<Uint8Array, void> {
  return googleGetStream(tm, revisionUrl(tm, fileId, revisionId))
}

function revisionUrl(tm: TokenManager, fileId: string, revisionId: string): string {
  return `${driveBase(tm)}/files/${fileId}/revisions/${revisionId}?alt=media`
}

export async function deleteFile(tm: TokenManager, fileId: string): Promise<void> {
  const url = `${driveBase(tm)}/files/${fileId}?supportsAllDrives=true`
  await googleDelete(tm, url)
}

export const FOLDER_MIME = 'application/vnd.google-apps.folder'
const ITEM_FIELDS =
  'id,name,mimeType,driveId,size,quotaBytesUsed,createdTime,modifiedTime,md5Checksum,headRevisionId,parents,trashed'
const DEFAULT_UPLOAD_MIME = 'application/octet-stream'

// Escape a value for a Drive API query string literal.
function escapeQueryValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
}

async function multipartRelated(
  metadata: unknown,
  data: Uint8Array,
  mimeType: string,
): Promise<{ body: Uint8Array; contentType: string }> {
  const enc = new TextEncoder()
  const meta = JSON.stringify(metadata)
  const parts = (await sha256Hex(enc.encode(meta))) + (await sha256Hex(data))
  const boundary = (await sha256Hex(enc.encode(parts))).slice(0, 32)
  const head = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${meta}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
  )
  const tail = enc.encode(`\r\n--${boundary}--\r\n`)
  const body = new Uint8Array(head.length + data.length + tail.length)
  body.set(head, 0)
  body.set(data, head.length)
  body.set(tail, head.length + data.length)
  return { body, contentType: `multipart/related; boundary=${boundary}` }
}

// What a change read names of each file: enough to place it on a Drive
// mount and to tell a new file from an edited one.
const CHANGE_FIELDS =
  'nextPageToken,newStartPageToken,changes(changeType,fileId,removed,' +
  'file(id,name,mimeType,driveId,createdTime,modifiedTime,parents,trashed))'

/** One entry of Drive's change feed. */
export interface DriveChange {
  changeType?: string
  fileId?: string
  removed?: boolean
  file?: DriveFile
}

/**
 * The changes page token at the present, which lists nothing. Mirrors Python
 * `start_page_token`.
 */
export async function startPageToken(tm: TokenManager): Promise<string> {
  const url = `${driveBase(tm)}/changes/startPageToken`
  const data = asObject(await googleGet(tm, url, { supportsAllDrives: 'true' }))
  const token = stringOf(data, 'startPageToken')
  if (token === '') throw new Error('gdrive: response missing startPageToken')
  return token
}

/**
 * A bad parent can hide a file while the cursor advances. Roots and
 * unparented files can legitimately have no parents.
 */
function validChange(row: unknown): row is DriveChange {
  if (!isRecord(row)) return false
  if ('removed' in row && typeof row.removed !== 'boolean') return false
  const fileId = stringOf(row, 'fileId')
  if (row.changeType !== 'drive' && fileId === '') return false
  const item = row.file
  if (item == null) return true
  if (!isRecord(item) || ('id' in item && item.id !== fileId)) return false
  if (stringOf(item, 'name') === '' || ('trashed' in item && typeof item.trashed !== 'boolean'))
    return false
  for (const key of ['mimeType', 'driveId', 'createdTime', 'modifiedTime']) {
    if (key in item && typeof item[key] !== 'string') return false
  }
  const { parents = [] } = item
  return (
    Array.isArray(parents) && parents.every((parent) => typeof parent === 'string' && parent !== '')
  )
}

/**
 * Every change since `pageToken` across the account's drives, and the token
 * the next read starts from. Mirrors Python `list_changes`.
 */
export async function listChanges(
  tm: TokenManager,
  pageToken: string,
): Promise<[DriveChange[], string]> {
  const url = `${driveBase(tm)}/changes`
  const found: DriveChange[] = []
  let token = pageToken
  for (;;) {
    const data = await googleGet(tm, url, {
      pageToken: token,
      fields: CHANGE_FIELDS,
      pageSize: 1000,
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
    })
    if (!isRecord(data)) throw new Error('gdrive: malformed changes page')
    const { changes = [] } = data
    if (!Array.isArray(changes)) throw new Error('gdrive: malformed changes page')
    for (const row of changes) {
      if (!validChange(row)) throw new Error('gdrive: malformed change row')
      found.push(row)
    }
    const start = stringOf(data, 'newStartPageToken')
    if (start !== '') return [found, start]
    token = stringOf(data, 'nextPageToken')
    if (token === '') throw new Error('gdrive: response missing newStartPageToken or nextPageToken')
  }
}

/** A file's metadata, the fields a listing names unless `fields` says others. */
export async function getFile(
  tm: TokenManager,
  fileId: string,
  fields: string = ITEM_FIELDS,
): Promise<DriveFile> {
  const url = `${driveBase(tm)}/files/${fileId}`
  return (await googleGet(tm, url, {
    fields,
    supportsAllDrives: 'true',
  })) as DriveFile
}

/** The account's `storageQuota`, empty when Drive gives none. Mirrors Python `storage_quota`. */
export async function storageQuota(tm: TokenManager): Promise<{ limit?: string; usage?: string }> {
  const about = (await googleGet(tm, `${driveBase(tm)}/about`, {
    fields: 'storageQuota',
  })) as { storageQuota?: { limit?: string; usage?: string } | null }
  return about.storageQuota ?? {}
}

export async function createFolder(
  tm: TokenManager,
  name: string,
  parentId: string,
): Promise<DriveFile> {
  const url = `${driveBase(tm)}/files?supportsAllDrives=true&fields=${ITEM_FIELDS}`
  return (await googlePost(tm, url, {
    name,
    mimeType: FOLDER_MIME,
    parents: [parentId],
  })) as DriveFile
}

// Sends a file's bytes as they are read, by the protocol Drive's upload guide
// picks for them: a payload that ends within `SIMPLE_UPLOAD_MAX` goes in one
// request, multipart when there is metadata to send with it and media
// otherwise; a longer one resumable. `signal` stops the read.
async function upload(
  tm: TokenManager,
  method: 'POST' | 'PATCH',
  url: string,
  metadata: Record<string, unknown>,
  data: ByteSource,
  mimeType: string,
  signal?: AbortSignal,
): Promise<DriveFile> {
  const params = { supportsAllDrives: 'true', fields: ITEM_FIELDS }
  const source = chunks(data, signal)
  const head: Uint8Array[] = []
  let size = 0
  while (size <= SIMPLE_UPLOAD_MAX) {
    const next = await source.next()
    if (next.done === true) break
    // Copied: the producer may write into what it handed on once pulled again.
    head.push(new Uint8Array(next.value))
    size += next.value.byteLength
  }
  if (size > SIMPLE_UPLOAD_MAX) {
    const rest = asyncChain([concat(head), source])
    try {
      return (await googleResumable(
        tm,
        method,
        url,
        metadata,
        rest,
        mimeType,
        params,
        signal,
      )) as DriveFile
    } finally {
      // A session that failed to open never read the rest.
      await closeQuietly(rest)
    }
  }
  const whole = concat(head)
  const multipart = Object.keys(metadata).length > 0
  const { body, contentType } = multipart
    ? await multipartRelated(metadata, whole, mimeType)
    : { body: whole, contentType: mimeType }
  return (await googleSendBytes(tm, method, url, body, contentType, {
    uploadType: multipart ? 'multipart' : 'media',
    ...params,
  })) as DriveFile
}

// Creates a Drive file from bytes as they are read; `signal` stops the read.
export async function uploadFile(
  tm: TokenManager,
  name: string,
  parentId: string,
  data: ByteSource,
  mimeType: string = DEFAULT_UPLOAD_MIME,
  signal?: AbortSignal,
): Promise<DriveFile> {
  const metadata = { name, parents: [parentId] }
  return upload(tm, 'POST', `${driveUploadBase(tm)}/files`, metadata, data, mimeType, signal)
}

// Replaces an existing Drive file's content from bytes as they are read;
// `signal` stops the read.
export async function updateFileContent(
  tm: TokenManager,
  fileId: string,
  data: ByteSource,
  mimeType: string = DEFAULT_UPLOAD_MIME,
  signal?: AbortSignal,
): Promise<DriveFile> {
  const url = `${driveUploadBase(tm)}/files/${fileId}`
  return upload(tm, 'PATCH', url, {}, data, mimeType, signal)
}

// Patch file metadata (rename and/or move between parents).
export async function patchFile(
  tm: TokenManager,
  fileId: string,
  opts: { body?: Record<string, unknown>; addParents?: string; removeParents?: string } = {},
): Promise<DriveFile> {
  const params: Record<string, string> = {
    supportsAllDrives: 'true',
    fields: ITEM_FIELDS,
  }
  if (opts.addParents !== undefined) params.addParents = opts.addParents
  if (opts.removeParents !== undefined) params.removeParents = opts.removeParents
  const url = `${driveBase(tm)}/files/${fileId}`
  return (await googlePatch(tm, url, opts.body ?? {}, params)) as DriveFile
}

export async function copyFile(
  tm: TokenManager,
  fileId: string,
  name: string,
  parentId: string,
): Promise<DriveFile> {
  const url = `${driveBase(tm)}/files/${fileId}/copy?supportsAllDrives=true&fields=${ITEM_FIELDS}`
  return (await googlePost(tm, url, { name, parents: [parentId] })) as DriveFile
}
