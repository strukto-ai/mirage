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

import { rangeReply, route } from '../../engine/index.ts'
import type { Ctx, JsonValue, Route, Reply } from '../../engine/index.ts'
import { ALLOCATED_BYTES, LIST_LIMIT, SEARCH_LIMIT } from './config.ts'
import {
  addFolder,
  changesSince,
  copyTree,
  dropSession,
  growSession,
  itemAt,
  listChildren,
  maxItemSeq,
  openSession,
  putFile,
  remove,
  saveCursor,
  scopedItems,
  sessionOf,
  takeCursor,
} from './store.ts'
import {
  apiError,
  basename,
  entryFor,
  headerJson,
  malformed,
  deletedEntry,
  matchTag,
  searchMatch,
  wholeWordHit,
} from './wire.ts'

interface ListCursorMeta {
  path: string
  recursive: boolean
  seq: number
}

const DEC = new TextDecoder()

function obj(v: JsonValue | undefined): Record<string, JsonValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {}
}

function str(v: JsonValue | undefined, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function num(v: JsonValue | undefined, fallback: number): number {
  return typeof v === 'number' ? v : fallback
}

// The vendor takes its arguments in a header on its content endpoints, not in
// the body, because the body IS the file.
function apiArg(ctx: Ctx): Record<string, JsonValue> {
  const raw = ctx.headers['dropbox-api-arg']
  const one = Array.isArray(raw) ? raw[0] : raw
  return one === undefined ? {} : obj(JSON.parse(one) as JsonValue)
}

// The rev an update-mode commit names, or null for an add/overwrite commit.
function updateRev(commit: Record<string, JsonValue>): string | null {
  const mode = commit.mode
  if (typeof mode !== 'object' || mode === null || Array.isArray(mode)) return null
  return str(obj(mode)['.tag']) === 'update' ? str(obj(mode).update) : null
}

// An add-mode commit's strict_conflict, or null for an update or overwrite
// commit. The mode comes as a bare tag or as {".tag": ...}, and a commit
// that names none adds, Dropbox's default.
function addMode(commit: Record<string, JsonValue>): { strict: boolean } | null {
  const mode = typeof commit.mode === 'string' ? commit.mode : str(obj(commit.mode)['.tag'], 'add')
  return mode === 'add' ? { strict: commit.strict_conflict === true } : null
}

// A session's cursor: the session, and the bytes the caller has sent it.
function cursorOf(arg: Record<string, JsonValue>): { id: string; offset: number } {
  const cursor = obj(arg.cursor)
  return { id: str(cursor.session_id), offset: num(cursor.offset, -1) }
}

// The rev a file is at, as entryFor renders it, or null for a folder.
function revOf(item: Parameters<typeof entryFor>[0]): string | null {
  const rev = obj(entryFor(item)).rev
  return typeof rev === 'string' ? rev : null
}

function formField(body: Buffer, name: string): string {
  return new URLSearchParams(body.toString('utf8')).get(name) ?? ''
}

// The access token IS the account. Echoing the caller's refresh token back is
// what lets tenantFromBearer read the account off the Authorization header the
// RPC layer already sends, so one process serves the several isolated accounts
// a target mounts. A caller that sent no refresh token gets the shared default,
// which is the single-account case every existing corpus line expects.
function token(ctx: Ctx): Reply {
  const refresh = formField(ctx.body, 'refresh_token')
  return {
    status: 200,
    body: { access_token: refresh === '' ? 'integ-token' : refresh, expires_in: 14400 },
  }
}

function page(entries: JsonValue[], cursor: string | null, hasMore: boolean): JsonValue {
  const out: Record<string, JsonValue> = { entries, has_more: hasMore }
  if (cursor !== null) out.cursor = cursor
  return out
}

// Takes RENDERED entries, not rows, because the tail is parked in a cursor as
// JSON: an Item carries `content` as a Uint8Array, which JSON.stringify writes
// out as a numeric-keyed object and JSON.parse hands back as one, so the
// continuation then fed a plain object to createHash and answered 500. Search
// already paginates over rendered matches; list is the one that did not.
async function listPage(
  ctx: Ctx,
  entries: JsonValue[],
  limit: number,
  meta: ListCursorMeta,
): Promise<Reply> {
  const head = entries.slice(0, limit)
  const tail = entries.slice(limit)
  // A cursor is always handed out, even for a complete listing, because the
  // vendor always does. Once the page tail is empty the cursor becomes a
  // delta watermark: later continue calls return writes and deletes since seq.
  const payload =
    tail.length > 0
      ? JSON.stringify({ kind: 'page', entries: tail, ...meta })
      : JSON.stringify({ kind: 'delta', ...meta })
  const cursor = await saveCursor(ctx.sql, ctx.tenant, 'list', payload, ctx.minter)
  return {
    status: 200,
    body: page(head, cursor, tail.length > 0),
  }
}

async function listFolder(ctx: Ctx): Promise<Reply> {
  const body = obj(ctx.json())
  const path = str(body.path)
  const recursive = body.recursive === true
  // The watermark is read BEFORE the rows, not after. A read does not join
  // the engine's write queue, so an upload can land between these two awaits;
  // taking the watermark first re-reports that write on the next continue,
  // where taking it last would swallow the row the listing had already
  // passed and leave the file invisible until something else touched it.
  const seq = await maxItemSeq(ctx.sql, ctx.tenant)
  const items = await listChildren(ctx.sql, ctx.tenant, path, recursive)
  if (items === null) return apiError('path/not_found/...')
  return listPage(ctx, items.map(entryFor), num(body.limit, LIST_LIMIT), {
    path,
    recursive,
    seq,
  })
}

// A cursor at the folder's present: a delta watermark with no listing, so the
// next continue answers only what changed after this call.
async function latestCursor(ctx: Ctx): Promise<Reply> {
  const body = obj(ctx.json())
  const path = str(body.path)
  const recursive = body.recursive === true
  const seq = await maxItemSeq(ctx.sql, ctx.tenant)
  if ((await listChildren(ctx.sql, ctx.tenant, path, false)) === null) {
    return apiError('path/not_found/...')
  }
  const payload = JSON.stringify({ kind: 'delta', path, recursive, seq })
  const cursor = await saveCursor(ctx.sql, ctx.tenant, 'list', payload, ctx.minter)
  return { status: 200, body: { cursor } }
}

async function listContinue(ctx: Ctx): Promise<Reply> {
  const payload = await takeCursor(ctx.sql, ctx.tenant, str(obj(ctx.json()).cursor), 'list')
  if (payload === null) return apiError('reset/...')
  const parsed = JSON.parse(payload) as {
    kind?: string
    entries?: JsonValue[]
    path?: string
    recursive?: boolean
    seq?: number
  }
  const meta: ListCursorMeta = {
    path: str(parsed.path),
    recursive: parsed.recursive === true,
    seq: num(parsed.seq, 0),
  }
  if (parsed.kind === 'page' && Array.isArray(parsed.entries)) {
    return listPage(ctx, parsed.entries, LIST_LIMIT, meta)
  }
  if (parsed.kind === 'delta') {
    const seq = await maxItemSeq(ctx.sql, ctx.tenant)
    const changed = await changesSince(ctx.sql, ctx.tenant, meta.path, meta.recursive, meta.seq)
    const entries = changed.map((row) =>
      row.kind === 'item' ? entryFor(row.item) : deletedEntry(row.path),
    )
    return listPage(ctx, entries, LIST_LIMIT, { ...meta, seq })
  }
  return apiError('reset/...')
}

async function getMetadata(ctx: Ctx): Promise<Reply> {
  const item = await itemAt(ctx.sql, ctx.tenant, str(obj(ctx.json()).path))
  if (item === null) return apiError('path/not_found/...')
  return { status: 200, body: entryFor(item) }
}

// The Range arm is the reason this sim had to stop existing twice: its python
// twin served 206/416 here and this one served 200 with the whole file, so a
// windowed read was a full transfer on the TypeScript host and the push-down
// was never exercised. rangeReply is the engine's, so neither can drift again.
// Dropbox-API-Result carries the file's metadata, content_hash included, on
// a full download and on a ranged one (206), as the real service sends it;
// a read stamps that hash.
async function download(ctx: Ctx): Promise<Reply> {
  const item = await itemAt(ctx.sql, ctx.tenant, str(apiArg(ctx).path))
  if (item === null) return apiError('path/not_found/...')
  if (item.isFolder) return apiError('path/not_file/...')
  const reply = rangeReply(ctx.headers, item.content ?? new Uint8Array(0))
  if (reply.status === 416) return reply
  return {
    ...reply,
    headers: { ...reply.headers, 'Dropbox-API-Result': headerJson(entryFor(item)) },
  }
}

// Where a file lands and on what terms, as files/upload takes it in its arg
// and a session's finish under the arg's `commit`.
async function commit(
  ctx: Ctx,
  info: Record<string, JsonValue>,
  content: Uint8Array,
): Promise<Reply> {
  const path = str(info.path)
  if (path === '') return malformed()
  const at = await itemAt(ctx.sql, ctx.tenant, path)
  if (at !== null && at.isFolder) return apiError('path/conflict/folder/...')
  // Update mode stores the upload only while the file is still the rev it
  // names, and answers path/conflict otherwise (measured 2026-10-05). The rev
  // here is content-derived, so any change of bytes moves it.
  const want = updateRev(info)
  if (want !== null && (at === null || revOf(at) !== want)) {
    return apiError('path/conflict/file/...')
  }
  // Add mode never overwrites: a file at the path is a conflict, unless it
  // holds the same bytes and strict_conflict is off, which answers the file
  // as it is (Dropbox's files/upload reference).
  const add = addMode(info)
  if (add !== null && at !== null) {
    const same = Buffer.compare(Buffer.from(at.content ?? []), content) === 0
    if (add.strict || !same) return apiError('path/conflict/file/...')
    return { status: 200, body: entryFor(at) }
  }
  // Uploads stamp the run clock, which is anchored at /reset rather than
  // pinned in the past, so `find -mtime -1` sees a just-written file as fresh
  // exactly as it does against MinIO in the s3 targets.
  const item = await putFile(
    ctx.sql,
    ctx.tenant,
    path,
    content,
    ctx.clock.nowIso(false),
    ctx.minter,
  )
  return { status: 200, body: entryFor(item) }
}

async function upload(ctx: Ctx): Promise<Reply> {
  return commit(ctx, apiArg(ctx), new Uint8Array(ctx.body))
}

// upload_session/start: a session holding the first bytes, which may be none.
async function sessionStart(ctx: Ctx): Promise<Reply> {
  const close = apiArg(ctx).close === true
  const id = await openSession(ctx.sql, ctx.tenant, new Uint8Array(ctx.body), close, ctx.minter)
  return { status: 200, body: { session_id: id } }
}

// upload_session/append_v2: the next bytes, taken only at the offset the
// session holds, and never once a close ended its appends. Its answer is
// JSON null.
async function sessionAppend(ctx: Ctx): Promise<Reply> {
  const arg = apiArg(ctx)
  const { id, offset } = cursorOf(arg)
  const session = await sessionOf(ctx.sql, ctx.tenant, id)
  if (session === null) return apiError('not_found/...')
  if (session.closed) return apiError('closed/...')
  if (offset !== session.content.length) return apiError('incorrect_offset/...')
  const content = new Uint8Array(Buffer.concat([session.content, ctx.body]))
  await growSession(ctx.sql, ctx.tenant, id, content, arg.close === true)
  return { status: 200, body: null }
}

// upload_session/finish: the last bytes, which may be none, and the commit
// that lands the whole file on the terms files/upload takes. A committed
// session is gone; a refused commit leaves it as it was.
async function sessionFinish(ctx: Ctx): Promise<Reply> {
  const arg = apiArg(ctx)
  const { id, offset } = cursorOf(arg)
  const session = await sessionOf(ctx.sql, ctx.tenant, id)
  if (session === null) return apiError('lookup_failed/not_found/...')
  if (offset !== session.content.length) return apiError('lookup_failed/incorrect_offset/...')
  const content = new Uint8Array(Buffer.concat([session.content, ctx.body]))
  const reply = await commit(ctx, obj(arg.commit), content)
  if (reply.status === 200) await dropSession(ctx.sql, ctx.tenant, id)
  return reply
}

async function createFolder(ctx: Ctx): Promise<Reply> {
  const path = str(obj(ctx.json()).path)
  if (path === '') return malformed()
  if ((await itemAt(ctx.sql, ctx.tenant, path)) !== null) {
    return apiError('path/conflict/folder/...')
  }
  const item = await addFolder(ctx.sql, ctx.tenant, path, ctx.minter)
  return { status: 200, body: { metadata: entryFor(item) } }
}

async function deleteItem(ctx: Ctx): Promise<Reply> {
  const path = str(obj(ctx.json()).path)
  if (path === '') return malformed()
  const item = await itemAt(ctx.sql, ctx.tenant, path)
  if (item === null) return apiError('path_lookup/not_found/...')
  // parent_rev deletes only while the file is still that rev (measured
  // 2026-10-08).
  const parentRev = obj(ctx.json()).parent_rev
  if (typeof parentRev === 'string' && revOf(item) !== parentRev) {
    return apiError('path_write/conflict/file/...')
  }
  await remove(ctx.sql, ctx.tenant, path, ctx.minter)
  return { status: 200, body: { metadata: entryFor(item) } }
}

// move_v2 and copy_v2 differ by one line, which is the vendor's own framing:
// the argument shape, the conflict rules and the response are identical.
function relocate(isMove: boolean) {
  return async (ctx: Ctx): Promise<Reply> => {
    const body = obj(ctx.json())
    const from = str(body.from_path)
    const to = str(body.to_path)
    if (from === '' || to === '') return malformed()
    const src = await itemAt(ctx.sql, ctx.tenant, from)
    if (src === null) return apiError('from_lookup/not_found/...')
    const dst = await itemAt(ctx.sql, ctx.tenant, to)
    if (dst !== null) {
      return apiError(dst.isFolder ? 'to/conflict/folder/...' : 'to/conflict/file/...')
    }
    await copyTree(ctx.sql, ctx.tenant, from, to, ctx.minter)
    if (isMove) await remove(ctx.sql, ctx.tenant, from, ctx.minter)
    const moved = await itemAt(ctx.sql, ctx.tenant, to)
    return { status: 200, body: { metadata: moved === null ? null : entryFor(moved) } }
  }
}

interface SearchState {
  matches: JsonValue[]
  start: number
  limit: number
}

async function searchPage(ctx: Ctx, state: SearchState): Promise<Reply> {
  const { matches, start, limit } = state
  const slice = matches.slice(start, start + limit)
  const hasMore = start + limit < matches.length
  const out: Record<string, JsonValue> = { matches: slice, has_more: hasMore }
  if (hasMore) {
    out.cursor = await saveCursor(
      ctx.sql,
      ctx.tenant,
      'search',
      JSON.stringify({ matches, start: start + limit, limit }),
      ctx.minter,
    )
  }
  return { status: 200, body: out }
}

async function search(ctx: Ctx): Promise<Reply> {
  const body = obj(ctx.json())
  const query = str(body.query)
  if (query === '') return { status: 400, body: { error_summary: 'invalid_argument' } }
  const options = obj(body.options)
  const items = await scopedItems(ctx.sql, ctx.tenant, str(options.path))
  if (items === null) return apiError('path/not_found/...')
  const q = query.toLowerCase()
  const filenameOnly = options.filename_only === true
  const matches: JsonValue[] = []
  for (const item of items) {
    const nameHit = basename(item.path).toLowerCase().includes(q)
    const contentHit =
      !filenameOnly &&
      !item.isFolder &&
      item.content !== null &&
      wholeWordHit(q, DEC.decode(item.content).toLowerCase())
    if (!nameHit && !contentHit) continue
    matches.push(searchMatch(item, matchTag(nameHit, contentHit)))
  }
  return searchPage(ctx, { matches, start: 0, limit: num(options.max_results, SEARCH_LIMIT) })
}

async function searchContinue(ctx: Ctx): Promise<Reply> {
  const payload = await takeCursor(ctx.sql, ctx.tenant, str(obj(ctx.json()).cursor), 'search')
  if (payload === null) return apiError('reset/...')
  return searchPage(ctx, JSON.parse(payload) as SearchState)
}

// The account's space, the bytes every stored file holds against a Basic
// account's allocation.
async function spaceUsage(ctx: Ctx): Promise<Reply> {
  const items = (await scopedItems(ctx.sql, ctx.tenant, '')) ?? []
  const used = items.reduce((n, item) => n + (item.content?.length ?? 0), 0)
  return {
    status: 200,
    body: { used, allocation: { '.tag': 'individual', allocated: ALLOCATED_BYTES } },
  }
}

export function dropboxRoutes(): Route[] {
  return [
    route('POST', '/oauth2/token', token),
    route('POST', '/2/files/list_folder', listFolder),
    route('POST', '/2/files/list_folder/continue', listContinue, { write: true }),
    route('POST', '/2/files/list_folder/get_latest_cursor', latestCursor, { write: true }),
    route('POST', '/2/files/get_metadata', getMetadata),
    route('POST', '/2/files/download', download),
    route('POST', '/2/files/upload', upload, { write: true }),
    route('POST', '/2/files/upload_session/start', sessionStart, { write: true }),
    route('POST', '/2/files/upload_session/append_v2', sessionAppend, { write: true }),
    route('POST', '/2/files/upload_session/finish', sessionFinish, { write: true }),
    route('POST', '/2/files/create_folder_v2', createFolder, { write: true }),
    route('POST', '/2/files/delete_v2', deleteItem, { write: true }),
    route('POST', '/2/files/move_v2', relocate(true), { write: true }),
    route('POST', '/2/files/copy_v2', relocate(false), { write: true }),
    route('POST', '/2/files/search_v2', search, { write: true }),
    route('POST', '/2/files/search/continue_v2', searchContinue, { write: true }),
    route('POST', '/2/users/get_space_usage', spaceUsage),
  ]
}
