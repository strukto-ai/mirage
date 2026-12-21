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
import {
  DEFAULT_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  MAX_ITEMS_LIMIT,
  MAX_SEARCH_LIMIT,
  ROOT_ID,
  SPACE_BYTES,
} from './config.ts'
import { readMultipart } from './multipart.ts'
import {
  addFile,
  addFolder,
  addWebLink,
  allItems,
  ancestors,
  childByName,
  children,
  copyTree,
  eventsAfter,
  folderItem,
  itemById,
  moveItem,
  recordEvent,
  removeTree,
  streamHead,
  typedItem,
  updateFile,
} from './store.ts'
import {
  DEFAULT_ITEMS_FIELDS,
  DEFAULT_ITEM_INFO_FIELDS,
  boxError,
  compareSortKeys,
  decodeMarker,
  encodeMarker,
  etagOf,
  eventEntry,
  listOrder,
  nameInUse,
  notFound,
  parseFields,
  pathCollection,
  projectItem,
  render,
  sortKey,
  unauthorized,
  wholeWordHit,
  type Item,
  type ItemSortKey,
} from './wire.ts'

const DEC = new TextDecoder()

function obj(v: JsonValue | undefined): Record<string, JsonValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {}
}

function str(v: JsonValue | undefined, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

// The tenant is resolved from this same header by the engine, but a MISSING one
// still has to be the vendor's 401 rather than a silent fall back to the
// default account: a client that forgot to authenticate must be told.
function authed(ctx: Ctx): boolean {
  const raw = ctx.headers.authorization
  const one = Array.isArray(raw) ? raw[0] : raw
  return one !== undefined && one.startsWith('Bearer ') && one.length > 'Bearer '.length
}

// Kept for /2.0/events whose clamping semantics are outside read pagination.
function intQuery(ctx: Ctx, name: string, fallback: number): number {
  const raw = ctx.query.get(name)
  if (raw === null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

const UINT_RE = /^\d+$/

type Parsed<T> = { ok: true; value: T } | { ok: false; reply: Reply }

function parseIntParam(
  ctx: Ctx,
  name: string,
  opts: { fallback: number; min: number; max: number },
): Parsed<number> {
  const raw = ctx.query.get(name)
  if (raw === null || raw === '') return { ok: true, value: opts.fallback }
  if (!UINT_RE.test(raw)) {
    return { ok: false, reply: boxError(400, 'bad_request', `${name}: ${raw}`) }
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < opts.min || n > opts.max) {
    return { ok: false, reply: boxError(400, 'bad_request', `${name}: ${raw}`) }
  }
  return { ok: true, value: n }
}

function parseUseMarker(ctx: Ctx): Parsed<boolean> {
  const raw = ctx.query.get('usemarker')
  if (raw === null || raw === 'false') return { ok: true, value: false }
  if (raw === 'true') return { ok: true, value: true }
  return { ok: false, reply: boxError(400, 'bad_request', `usemarker: ${raw}`) }
}

// The vendor's token endpoint. Echoing the incoming credential back keeps the
// developer-token path (accessToken set directly on the config, never
// exchanged) and the refresh path pointed at the SAME account, so a mount that
// uses either one lands on the same tenant.
function token(ctx: Ctx): Reply {
  const form = new URLSearchParams(ctx.body.toString('utf8'))
  const grant = form.get('grant_type') ?? ''
  if (grant !== 'client_credentials' && grant !== 'refresh_token') {
    return boxError(400, 'unsupported_grant_type', `grant: ${grant}`)
  }
  const access = form.get('refresh_token') ?? form.get('client_id') ?? 'integ-box-token'
  const body: Record<string, JsonValue> = { access_token: access, expires_in: 3600 }
  if (grant === 'refresh_token') body.refresh_token = access
  return { status: 200, body }
}

async function listItems(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const useMarker = parseUseMarker(ctx)
  if (!useMarker.ok) return useMarker.reply
  const offset = parseIntParam(ctx, 'offset', {
    fallback: 0,
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  })
  if (!offset.ok) return offset.reply
  const limit = parseIntParam(ctx, 'limit', {
    fallback: DEFAULT_LIMIT,
    min: 1,
    max: MAX_ITEMS_LIMIT,
  })
  if (!limit.ok) return limit.reply

  const folder = await folderItem(
    ctx.sql,
    ctx.tenant,
    ctx.params.folder_id ?? '',
    ctx.clock.nowIso(false),
  )
  if (folder === null) return notFound('folder')

  let cursor: ItemSortKey | null = null
  if (useMarker.value) {
    const rawMarker = ctx.query.get('marker')
    if (rawMarker !== null && rawMarker !== '') {
      cursor = decodeMarker(rawMarker, folder.id)
      if (cursor === null) return boxError(400, 'bad_request', 'invalid marker')
    }
  }

  const kids = await children(ctx.sql, ctx.tenant, folder.id)
  const fields = parseFields(ctx.query.getAll('fields')) ?? DEFAULT_ITEMS_FIELDS

  let page: Item[]
  let nextMarker: string | null = null
  if (useMarker.value) {
    const remaining =
      cursor === null ? kids : kids.filter((item) => compareSortKeys(sortKey(item), cursor) > 0)
    page = remaining.slice(0, limit.value)
    const last = page.at(-1)
    if (remaining.length > limit.value && last !== undefined) {
      nextMarker = encodeMarker(folder.id, last)
    }
  } else {
    page = kids.slice(offset.value, offset.value + limit.value)
  }

  const placement =
    fields.has('path_collection') && page.length > 0
      ? pathCollection([...(await ancestors(ctx.sql, ctx.tenant, folder)), folder])
      : undefined
  const entries = page.map((item) => projectItem(item, fields, { pathCollection: placement }))

  if (useMarker.value) {
    return {
      status: 200,
      body: {
        entries,
        limit: limit.value,
        next_marker: nextMarker,
      },
    }
  }
  return {
    status: 200,
    body: {
      total_count: kids.length,
      entries,
      offset: offset.value,
      limit: limit.value,
    },
  }
}

async function folderInfo(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const item = await folderItem(
    ctx.sql,
    ctx.tenant,
    ctx.params.folder_id ?? '',
    ctx.clock.nowIso(false),
  )
  if (item === null) return notFound('folder')
  // The vendor places a folder with its live ancestry and status, as it does
  // a file, which is what a check by id confirms before a change.
  const fields = parseFields(ctx.query.getAll('fields')) ?? DEFAULT_ITEM_INFO_FIELDS
  const placement = fields.has('path_collection')
    ? pathCollection(await ancestors(ctx.sql, ctx.tenant, item))
    : undefined
  return { status: 200, body: projectItem(item, fields, { pathCollection: placement }) }
}

// The user's storage: the bytes every stored file holds against a Personal
// account's amount.
async function me(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const items = await allItems(ctx.sql, ctx.tenant)
  const used = items.reduce((n, item) => n + (item.content?.length ?? 0), 0)
  return {
    status: 200,
    body: { type: 'user', id: '1', space_amount: SPACE_BYTES, space_used: used },
  }
}

async function fileInfo(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const item = await typedItem(ctx.sql, ctx.tenant, ctx.params.file_id ?? '', 'file')
  if (item === null) return notFound('file')
  // The vendor places a file with its live ancestry and status, which is
  // what a fresh check by id confirms before trusting the sha1 beside them.
  const fields = parseFields(ctx.query.getAll('fields')) ?? DEFAULT_ITEM_INFO_FIELDS
  const placement = fields.has('path_collection')
    ? pathCollection(await ancestors(ctx.sql, ctx.tenant, item))
    : undefined
  let representations: JsonValue | undefined
  if (fields.has('representations')) {
    // Real Box transcodes many formats server-side; the sim advertises
    // extracted_text only when a fixture attached one.
    const entries: JsonValue[] =
      item.extractedText === null
        ? []
        : [
            {
              representation: 'extracted_text',
              status: { state: 'success' },
              content: {
                url_template: `${ctx.url.origin}${ctx.runPrefix}/rep/${item.id}/extracted_text{+asset_path}`,
              },
            },
          ]
    representations = { entries }
  }
  return {
    status: 200,
    body: projectItem(item, fields, { pathCollection: placement, representations }),
  }
}

// Real Box 302s to dl.boxcloud.com and clients follow the redirect, so the
// bytes never come from the API host. The origin is read off the request
// rather than off a field the server set at listen time: that is the host the
// caller actually reached, which is what its redirect has to point back at.
async function download(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const item = await typedItem(ctx.sql, ctx.tenant, ctx.params.file_id ?? '', 'file')
  if (item === null) return notFound('file')
  return { status: 302, headers: { Location: `${ctx.url.origin}${ctx.runPrefix}/dl/${item.id}` } }
}

// The redirect target. Unauthenticated, like the vendor's signed download
// host, so the tenant rides the query string the redirect carried.
async function dl(ctx: Ctx): Promise<Reply> {
  const item = await typedItem(ctx.sql, ctx.tenant, ctx.params.file_id ?? '', 'file')
  if (item === null) return notFound('file')
  return rangeReply(ctx.headers, item.content ?? new Uint8Array(0))
}

async function repText(ctx: Ctx): Promise<Reply> {
  const item = await itemById(ctx.sql, ctx.tenant, ctx.params.file_id ?? '')
  if (item === null || item.extractedText === null) return notFound('representation')
  return {
    status: 200,
    body: Buffer.from(item.extractedText, 'utf8'),
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  }
}

interface Placement {
  parentId: string
  name: string
}

// Every create endpoint refuses the same three ways, in the same order, so the
// checks live here rather than three times over.
async function placement(ctx: Ctx, parentId: string, name: string): Promise<Placement | Reply> {
  const parent = await folderItem(ctx.sql, ctx.tenant, parentId, ctx.clock.nowIso(false))
  if (parent === null) return notFound('parent folder')
  if (name === '') return boxError(400, 'bad_request', 'name is required')
  const taken = await childByName(ctx.sql, ctx.tenant, parentId, name)
  if (taken !== null) return nameInUse(taken)
  return { parentId, name }
}

function isReply(v: Placement | Reply): v is Reply {
  return 'status' in v
}

async function createFolder(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const body = obj(ctx.json())
  const at = await placement(ctx, str(obj(body.parent).id), str(body.name))
  if (isReply(at)) return at
  const item = await addFolder(
    ctx.sql,
    ctx.tenant,
    at.parentId,
    at.name,
    ctx.clock.nowIso(false),
    ctx.minter,
  )
  await recordEvent(ctx.sql, ctx.tenant, 'ITEM_CREATE', item, ctx.clock.lastIso(false))
  return { status: 201, body: render(item) }
}

async function createWebLink(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const body = obj(ctx.json())
  const at = await placement(ctx, str(obj(body.parent).id), str(body.name))
  if (isReply(at)) return at
  const item = await addWebLink(
    ctx.sql,
    ctx.tenant,
    at.parentId,
    at.name,
    str(body.url),
    ctx.clock.nowIso(false),
    ctx.minter,
  )
  await recordEvent(ctx.sql, ctx.tenant, 'ITEM_CREATE', item, ctx.clock.lastIso(false))
  return { status: 201, body: render(item) }
}

// Real Box hosts uploads on upload.box.com as multipart with an `attributes`
// JSON part and a `file` part; the sim serves the same shape from the API
// host, which is what the endpoint override in the config points at.
async function upload(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const parts = await readMultipart(ctx)
  const attributes = obj(
    parts.attributes === undefined ? null : (JSON.parse(parts.attributes.text) as JsonValue),
  )
  const at = await placement(ctx, str(obj(attributes.parent).id), str(attributes.name))
  if (isReply(at)) return at
  const item = await addFile(
    ctx.sql,
    ctx.tenant,
    at.parentId,
    at.name,
    parts.file?.bytes ?? new Uint8Array(0),
    ctx.clock.nowIso(false),
    ctx.minter,
  )
  await recordEvent(ctx.sql, ctx.tenant, 'ITEM_UPLOAD', item, ctx.clock.lastIso(false))
  return { status: 201, body: { total_count: 1, entries: [render(item)] } }
}

// If-Match names the etag (the item's version) a request was based on; Box
// answers 412 when the file moved on since (measured 2026-10-05 for uploads,
// 2026-10-08 for deletes). It is checked against the etag the item renders.
function staleIfMatch(ctx: Ctx, item: Item): Reply | null {
  const want = ctx.headers['if-match']
  if (want === undefined || want === etagOf(item)) return null
  return boxError(412, 'precondition_failed', 'the resource has been modified')
}

async function uploadVersion(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const item = await typedItem(ctx.sql, ctx.tenant, ctx.params.file_id ?? '', 'file')
  if (item === null) return notFound('file')
  const refused = staleIfMatch(ctx, item)
  if (refused !== null) return refused
  const parts = await readMultipart(ctx)
  const next = await updateFile(
    ctx.sql,
    ctx.tenant,
    item,
    parts.file?.bytes ?? new Uint8Array(0),
    ctx.clock.nowIso(false),
  )
  await recordEvent(ctx.sql, ctx.tenant, 'ITEM_UPLOAD', next, ctx.clock.lastIso(false))
  return { status: 200, body: { total_count: 1, entries: [render(next)] } }
}

function deleteOf(kind: string, param: string) {
  return async (ctx: Ctx): Promise<Reply> => {
    if (!authed(ctx)) return unauthorized()
    const item = await typedItem(ctx.sql, ctx.tenant, ctx.params[param] ?? '', kind)
    if (item === null) return notFound(kind)
    const refused = staleIfMatch(ctx, item)
    if (refused !== null) return refused
    if (kind === 'folder' && ctx.query.get('recursive') !== 'true') {
      if ((await children(ctx.sql, ctx.tenant, item.id)).length > 0) {
        return boxError(409, 'folder_not_empty', 'folder is not empty')
      }
    }
    // One event for the item and none for what was inside it, as the vendor
    // sends.
    await recordEvent(ctx.sql, ctx.tenant, 'ITEM_TRASH', item, ctx.clock.lastIso(false))
    await removeTree(ctx.sql, ctx.tenant, item.id)
    return { status: 204 }
  }
}

// PUT on an item is the vendor's rename AND its move: both are stated as a
// name and/or a new parent on the same call. It honours If-Match as uploads
// and deletes do (the vendor's reference for updating a file and a folder).
function updateOf(kind: string, param: string) {
  return async (ctx: Ctx): Promise<Reply> => {
    if (!authed(ctx)) return unauthorized()
    const item = await typedItem(ctx.sql, ctx.tenant, ctx.params[param] ?? '', kind)
    if (item === null) return notFound(kind)
    const refused = staleIfMatch(ctx, item)
    if (refused !== null) return refused
    const body = obj(ctx.json())
    const name = str(body.name, item.name)
    const parentId = str(obj(body.parent).id, item.parentId ?? '')
    const other = await childByName(ctx.sql, ctx.tenant, parentId, name)
    if (other !== null && other.id !== item.id) return nameInUse(other)
    const moved = await moveItem(
      ctx.sql,
      ctx.tenant,
      item.id,
      name,
      parentId,
      ctx.clock.nowIso(false),
    )
    await recordEvent(
      ctx.sql,
      ctx.tenant,
      parentId === item.parentId ? 'ITEM_RENAME' : 'ITEM_MOVE',
      moved,
      ctx.clock.lastIso(false),
    )
    return { status: 200, body: render(moved) }
  }
}

function copyOf(kind: string, param: string) {
  return async (ctx: Ctx): Promise<Reply> => {
    if (!authed(ctx)) return unauthorized()
    const item = await typedItem(ctx.sql, ctx.tenant, ctx.params[param] ?? '', kind)
    if (item === null) return notFound(kind)
    const body = obj(ctx.json())
    const parentId = str(obj(body.parent).id)
    const name = str(body.name, item.name)
    if ((await folderItem(ctx.sql, ctx.tenant, parentId, ctx.clock.nowIso(false))) === null) {
      return notFound('parent folder')
    }
    const taken = await childByName(ctx.sql, ctx.tenant, parentId, name)
    if (taken !== null) return nameInUse(taken)
    const made = await copyTree(
      ctx.sql,
      ctx.tenant,
      item,
      parentId,
      name,
      ctx.clock.nowIso(false),
      ctx.minter,
    )
    await recordEvent(ctx.sql, ctx.tenant, 'ITEM_COPY', made, ctx.clock.lastIso(false))
    return { status: 201, body: render(made) }
  }
}

async function search(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const offset = parseIntParam(ctx, 'offset', {
    fallback: 0,
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  })
  if (!offset.ok) return offset.reply
  const limit = parseIntParam(ctx, 'limit', {
    fallback: DEFAULT_SEARCH_LIMIT,
    min: 1,
    max: MAX_SEARCH_LIMIT,
  })
  if (!limit.ok) return limit.reply
  const query = (ctx.query.get('query') ?? '').toLowerCase()
  const wanted = ctx.query.get('type')
  const contentTypes = ctx.query.get('content_types') ?? 'name,file_content'
  const ancestorIds = ctx.query.get('ancestor_folder_ids')
  const fields = parseFields(ctx.query.getAll('fields')) ?? DEFAULT_ITEM_INFO_FIELDS
  const scope =
    ancestorIds === null || ancestorIds === ''
      ? null
      : ancestorIds.split(',').filter((s) => s !== '')
  const matchName = contentTypes.includes('name')
  const matchContent = contentTypes.includes('file_content')
  // Every item is already read, so ancestry walks these rather than the store:
  // isDescendant and ancestors queried once per level, per item, which made
  // one search some 4,000 queries.
  const items = await allItems(ctx.sql, ctx.tenant)
  const byId = new Map(items.map((item) => [item.id, item]))
  const under = (item: Item, folderId: string): boolean => {
    let cur: Item | undefined = item
    while (cur !== undefined && cur.parentId !== null) {
      if (cur.parentId === folderId) return true
      cur = byId.get(cur.parentId)
    }
    return false
  }
  const chainOf = (item: Item): Item[] => {
    const chain: Item[] = []
    let cur = item
    while (cur.parentId !== null) {
      const parent = byId.get(cur.parentId)
      if (parent === undefined) break
      chain.push(parent)
      cur = parent
    }
    return chain.reverse()
  }
  const hits: Item[] = []
  for (const item of items) {
    if (item.id === ROOT_ID) continue
    if (wanted !== null && item.type !== wanted) continue
    if (scope !== null && !scope.some((sid) => under(item, sid))) continue
    let matched = matchName && item.name.toLowerCase().includes(query)
    if (!matched && matchContent && item.type === 'file' && item.content !== null) {
      matched = wholeWordHit(query, DEC.decode(item.content).toLowerCase())
    }
    if (matched) hits.push(item)
  }
  hits.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )
  const page = hits.slice(offset.value, offset.value + limit.value)
  const needPath = fields.has('path_collection')
  const entries = page.map((item) =>
    projectItem(item, fields, {
      pathCollection: needPath ? pathCollection(chainOf(item)) : undefined,
    }),
  )
  return {
    status: 200,
    body: { total_count: hits.length, entries, offset: offset.value, limit: limit.value },
  }
}

// The user event stream. Only tree changes are recorded, so `all`, `changes`
// and `sync` read the same rows; a short read is not the end of the stream
// and the client keeps going until a page comes back empty, as on the vendor.
async function events(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const head = await streamHead(ctx.sql, ctx.tenant)
  const raw = ctx.query.get('stream_position')
  if (raw === 'now') {
    return { status: 200, body: { chunk_size: 0, next_stream_position: String(head), entries: [] } }
  }
  const from = raw === null || raw === '' ? 0 : Number(raw)
  if (!Number.isInteger(from) || from < 0) {
    return boxError(400, 'bad_request', `stream_position: ${raw ?? ''}`)
  }
  const limit = Math.min(intQuery(ctx, 'limit', 100), 500)
  const rows = await eventsAfter(ctx.sql, ctx.tenant, from, limit)
  return {
    status: 200,
    body: {
      chunk_size: rows.length,
      next_stream_position: String(rows.at(-1)?.seq ?? from),
      entries: rows.map((row) => eventEntry(row.seq, row.eventType, row.source, row.createdAt)),
    },
  }
}

// Where a client long-polls for a change, as the vendor answers it. The sim
// serves no long poll at that URL: nothing in Mirage follows it, only a
// consumer of the event stream would.
function realtime(ctx: Ctx): Reply {
  if (!authed(ctx)) return unauthorized()
  return {
    status: 200,
    body: {
      chunk_size: 1,
      entries: [
        {
          type: 'realtime_server',
          url: `${ctx.url.origin}${ctx.runPrefix}/subscribe?channel=fake&stream_type=all`,
          ttl: '10',
          max_retries: '10',
          retry_timeout: 610,
        },
      ],
    },
  }
}

export function boxRoutes(): Route[] {
  return [
    route('POST', '/oauth2/token', token),
    route('GET', '/2.0/folders/:folder_id/items', listItems),
    route('GET', '/2.0/folders/:folder_id', folderInfo),
    route('POST', '/2.0/folders', createFolder, { write: true }),
    route('POST', '/2.0/web_links', createWebLink, { write: true }),
    route('GET', '/2.0/files/:file_id', fileInfo),
    route('GET', '/2.0/files/:file_id/content', download),
    route('POST', '/2.0/files/content', upload, { write: true }),
    route('POST', '/2.0/files/:file_id/content', uploadVersion, { write: true }),
    route('POST', '/2.0/files/:file_id/copy', copyOf('file', 'file_id'), { write: true }),
    route('POST', '/2.0/folders/:folder_id/copy', copyOf('folder', 'folder_id'), { write: true }),
    route('PUT', '/2.0/files/:file_id', updateOf('file', 'file_id'), { write: true }),
    route('PUT', '/2.0/folders/:folder_id', updateOf('folder', 'folder_id'), { write: true }),
    route('DELETE', '/2.0/files/:file_id', deleteOf('file', 'file_id'), { write: true }),
    route('DELETE', '/2.0/folders/:folder_id', deleteOf('folder', 'folder_id'), { write: true }),
    route('DELETE', '/2.0/web_links/:web_link_id', deleteOf('web_link', 'web_link_id'), {
      write: true,
    }),
    route('GET', '/2.0/search', search),
    route('GET', '/2.0/users/me', me),
    route('GET', '/2.0/events', events),
    route('OPTIONS', '/2.0/events', realtime),
    route('GET', '/dl/:file_id', dl),
    route('GET', '/rep/:file_id/extracted_text', repText),
  ]
}

export { listOrder }
