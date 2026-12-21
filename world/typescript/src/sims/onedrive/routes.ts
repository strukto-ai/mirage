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

import { Router, rangeReply, route } from '../../engine/index.ts'
import type { Ctx, Handler, JsonValue, Route, Reply } from '../../engine/index.ts'
import { DEFAULT_DRIVE, DRIVE_BYTES, SITE_ID, SITE_NAME } from './config.ts'
import {
  ConflictError,
  QueryError,
  badRequest,
  canonicalLinkParams,
  compareIsoTime,
  expandedVersions,
  pageSlice,
  paginate,
  parseOrderBy,
  parseSkipToken,
  parseTop,
  pick,
  selected,
  type Json,
  type Order,
} from './odata.ts'
import {
  childItems,
  fileItem,
  folderItem,
  itemAt,
  scopeItems,
  type RenderOptions,
} from './render.ts'
import {
  addDir,
  addDrive,
  changesAfter,
  commitCopy,
  conflictFree,
  createUploadSession,
  dirAt,
  driveByKey,
  driveFiles,
  driveRows,
  fileAt,
  fileById,
  fileId,
  finishUpload,
  folderId,
  folderSize,
  growUpload,
  hasDrive,
  hasSeededSites,
  lastChange,
  monitorPayload,
  patchMove,
  removeAt,
  saveMonitor,
  siteById,
  sitesOf,
  uploadAt,
  versionBytes,
  versionsFor,
  versionsOf,
  writeFile,
} from './store.ts'
import type { Ctx0, SiteRow } from './store.ts'
import {
  baseName,
  dirName,
  joinPath,
  nameExists,
  norm,
  notFound,
  objOf,
  parseItemPath,
  preconditionFailed,
  refDrive,
  refParent,
  strOf,
} from './paths.ts'

function base(ctx: Ctx): Ctx0 {
  return { db: ctx.sql, tenant: ctx.tenant, clock: ctx.clock, minter: ctx.minter }
}

function stamp(ctx: Ctx): string {
  return ctx.clock.nowIso(false)
}

// The drive root's created and modified time: the run's epoch, before the
// first write. Reading it never ticks the clock, so rendering a folder moves
// no later write's time.
function rootStamp(ctx: Ctx): string {
  return new Date(ctx.clock.snapshot().baseMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

// Real Graph defaults to "fail" for copy, move and folder creation. The
// permissive blind-overwrite the sim used to do masked real client bugs.
function conflictBehavior(ctx: Ctx): string {
  return ctx.query.get('@microsoft.graph.conflictBehavior') ?? 'fail'
}

// The origin a minted URL starts from, with the run's path when the caller
// reached the sim under one, so a continuation link it follows later lands in
// the same run rather than the default one.
function baseOf(ctx: Ctx): string {
  return `${ctx.url.origin}${ctx.runPrefix}`
}

// Origin + run path for preauthenticated minted URLs (`@microsoft.graph.downloadUrl`,
// `uploadUrl`, copy monitor `Location`). Always derive from the engine-resolved
// `ctx.run` (not raw query params) so header-vs-query precedence is respected.
function mintBaseOf(ctx: Ctx): string {
  if (ctx.runPrefix !== '') return `${ctx.url.origin}${ctx.runPrefix}`
  if (ctx.run !== 'default') return `${ctx.url.origin}/_run/${encodeURIComponent(ctx.run)}`
  return ctx.url.origin
}

// Three URL shapes the sim MINTS are fetched with no Authorization header, on
// both hosts: the item's `@microsoft.graph.downloadUrl` (graph_get_bytes
// auth=False), an upload session's `uploadUrl` (upload_chunk sends only
// Content-Range) and a copy's monitor Location (poll_monitor sends nothing).
// That is right -- real Graph pre-authenticates all three -- so the account
// they belong to has to be baked into the URL, exactly as the vendor bakes a
// signature into its own. Reading `ctx.tenant` in these handlers would read
// the default account and answer another caller's data. The engine's `_tenant`
// names it too, so a test's request list sees the request under the account
// that minted it.
function minted(ctx: Ctx, kind: string, rest: string): string {
  const tenant = encodeURIComponent(ctx.tenant)
  return `${mintBaseOf(ctx)}/${kind}/${tenant}/${rest}?_tenant=${tenant}`
}

function guarded(handler: Handler): Handler {
  return async (ctx) => {
    try {
      return await handler(ctx)
    } catch (err: unknown) {
      if (err instanceof QueryError) return badRequest(err)
      if (err instanceof ConflictError) return nameExists()
      throw err
    }
  }
}

function defaultSite(): SiteRow {
  return { id: SITE_ID, name: SITE_NAME, displayName: SITE_NAME, webUrl: '', seq: 0 }
}

function siteJson(row: SiteRow): Json {
  return {
    id: row.id,
    name: row.name,
    displayName: row.displayName,
    ...(row.webUrl === '' ? {} : { webUrl: row.webUrl }),
  }
}

async function resolveSite(
  ctx: Ctx,
  siteId: string,
): Promise<{ row: SiteRow; seeded: boolean } | null> {
  const seeded = await hasSeededSites(ctx.sql, ctx.tenant)
  if (seeded) {
    const row = await siteById(ctx.sql, ctx.tenant, siteId)
    return row === null ? null : { row, seeded: true }
  }
  return siteId === SITE_ID ? { row: defaultSite(), seeded: false } : null
}

async function resolveSiteDefaultDrive(ctx: Ctx, siteId: string): Promise<string | null> {
  const resolved = await resolveSite(ctx, siteId)
  if (resolved === null) return null
  if (!resolved.seeded) return DEFAULT_DRIVE
  const rows = await driveRows(ctx.sql, ctx.tenant, siteId)
  const chosen = rows.find((r) => r.isDefault !== 0) ?? rows[0]
  return chosen?.key ?? null
}

async function sites(ctx: Ctx): Promise<Reply> {
  const fields = selected(ctx.query.get('$select'))
  const search = (ctx.query.get('search') ?? '').trim().toLowerCase()
  const seeded = await hasSeededSites(ctx.sql, ctx.tenant)
  const rows = seeded ? await sitesOf(ctx.sql, ctx.tenant) : [defaultSite()]
  const matched =
    search === '' || search === '*'
      ? rows
      : rows.filter(
          (row) =>
            row.displayName.toLowerCase().includes(search) ||
            row.name.toLowerCase().includes(search) ||
            row.webUrl.toLowerCase().includes(search),
        )
  return paginate(ctx, baseOf(ctx), matched.map(siteJson), fields)
}

async function siteDrives(ctx: Ctx): Promise<Reply> {
  const siteId = ctx.params.site ?? ''
  const resolved = await resolveSite(ctx, siteId)
  if (resolved === null) return notFound()
  const fields = selected(ctx.query.get('$select'))
  const rows = await driveRows(ctx.sql, ctx.tenant, siteId)
  const items: Json[] = rows.map((row) => ({
    id: row.key,
    name: row.name === '' ? row.key : row.name,
    driveType: row.driveType,
  }))
  if (!resolved.seeded && !rows.some((row) => row.key === DEFAULT_DRIVE)) {
    items.unshift({ id: DEFAULT_DRIVE, name: DEFAULT_DRIVE, driveType: 'personal' })
  }
  return paginate(ctx, baseOf(ctx), items, fields)
}

// The provisioning channel, and the only route here that is not a vendor one.
// Which drives a SharePoint site has is deployment state: real Graph has no
// endpoint that creates one, and the sim this replaces was configured through
// an in-process `add_drive` the adapter called directly. That call has to
// cross a socket now that the server is shared, so it is a route. It stays a
// declaration rather than becoming implicit-on-touch, because an unknown drive
// answering 404 is the behavior the client is written against.
async function declareDrive(ctx: Ctx): Promise<Reply> {
  const key = ctx.params.drive ?? ''
  if (key === '') return notFound()
  await addDrive(base(ctx), key)
  return { status: 200, body: { id: key, name: key } }
}

// A drive's own resource: its quota facet counts the bytes every stored file
// holds against a Basic account's storage.
async function driveInfo(ctx: Ctx, drive: string): Promise<Reply> {
  if (!(await hasDrive(ctx.sql, ctx.tenant, drive))) return notFound()
  const fields = selected(ctx.query.get('$select'))
  const row = drive === DEFAULT_DRIVE ? null : await driveByKey(ctx.sql, ctx.tenant, drive)
  const needQuota = fields === null || fields.includes('quota')
  const used = needQuota ? await folderSize(ctx.sql, ctx.tenant, drive, '') : 0
  const body: Json = {
    id: drive,
    name: row !== null && row.name !== '' ? row.name : drive,
    driveType: drive === DEFAULT_DRIVE ? 'personal' : (row?.driveType ?? 'documentLibrary'),
    quota: {
      total: DRIVE_BYTES,
      used,
      remaining: DRIVE_BYTES - used,
      deleted: 0,
      state: 'normal',
    },
  }
  return { status: 200, body: pick(body, fields) }
}

async function siteDriveInfo(ctx: Ctx): Promise<Reply> {
  const drive = await resolveSiteDefaultDrive(ctx, ctx.params.site ?? '')
  if (drive === null) return notFound()
  return driveInfo(ctx, drive)
}

async function download(ctx: Ctx): Promise<Reply> {
  const row = await fileAt(
    ctx.sql,
    ctx.params.tenant ?? '',
    ctx.params.drive ?? '',
    ctx.params.path ?? '',
  )
  if (row === null) return notFound()
  return rangeReply(ctx.headers, row.content)
}

async function monitor(ctx: Ctx): Promise<Reply> {
  const payload = await monitorPayload(ctx.sql, ctx.params.tenant ?? '', ctx.params.token ?? '')
  return {
    status: 200,
    body: payload === null ? { status: 'completed' } : (JSON.parse(payload) as JsonValue),
  }
}

// Chunks are assumed sequential; real upload sessions also support a status
// GET, DELETE (cancel), expiration and 416 on overlapping ranges, none of
// which the client exercises.
async function uploadChunk(ctx: Ctx): Promise<Reply> {
  const tenant = ctx.params.tenant ?? ''
  const token = ctx.params.token ?? ''
  const session = await uploadAt(ctx.sql, tenant, token)
  if (session === null) return notFound()
  const buffer = new Uint8Array(session.buffer.length + ctx.body.length)
  buffer.set(session.buffer, 0)
  buffer.set(new Uint8Array(ctx.body), session.buffer.length)
  const raw = ctx.headers['content-range']
  const contentRange = (Array.isArray(raw) ? raw[0] : raw) ?? ''
  const total = contentRange.includes('/')
    ? Number(contentRange.split('/').slice(-1)[0])
    : buffer.length
  if (buffer.length < total) {
    await growUpload(ctx.sql, tenant, token, buffer)
    return { status: 202, body: { nextExpectedRanges: [`${String(buffer.length)}-`] } }
  }
  // Sessions default to "fail": the conflict surfaces on the final chunk,
  // exactly like real Graph. Run drop + conflict check + file write in one
  // store transaction so a refused write keeps the upload session intact.
  const ctx0 = { ...base(ctx), tenant }
  const row = await finishUpload(ctx0, token, session, buffer)
  if (row === null) return nameExists()
  return { status: 201, body: await fileItem(ctx.sql, tenant, mintBaseOf(ctx), row) }
}

async function createUpload(ctx: Ctx, drive: string, path: string): Promise<Reply> {
  const body = ctx.body.length === 0 ? {} : objOf(ctx.json())
  const item = objOf(body.item)
  const token = await createUploadSession(
    base(ctx),
    drive,
    path,
    strOf(item['@microsoft.graph.conflictBehavior'], 'fail'),
  )
  return {
    status: 200,
    body: { uploadUrl: minted(ctx, 'upload', token), expirationDateTime: stamp(ctx) },
  }
}

async function mkdir(ctx: Ctx, drive: string, parent: string): Promise<Reply> {
  const p = norm(parent)
  if (p !== '' && !(await dirAt(ctx.sql, ctx.tenant, drive, p))) return notFound()
  const body = objOf(ctx.json())
  const name = strOf(body.name)
  const behavior = strOf(body['@microsoft.graph.conflictBehavior'], 'fail')
  let target = joinPath(p, name)
  if (!(await conflictFree(ctx.sql, ctx.tenant, drive, target))) {
    if (behavior === 'replace' && (await dirAt(ctx.sql, ctx.tenant, drive, target))) {
      // Real Graph returns the existing folder; children survive.
      return {
        status: 200,
        body: await folderItem(ctx.sql, ctx.tenant, drive, target, rootStamp(ctx)),
      }
    }
    if (behavior !== 'rename') return nameExists()
    // Real Graph inserts the counter before a file extension ("doc 1.pptx");
    // only folders are renamed here, where the plain " N" suffix matches.
    let n = 1
    while (!(await conflictFree(ctx.sql, ctx.tenant, drive, joinPath(p, `${name} ${String(n)}`)))) {
      n += 1
    }
    target = joinPath(p, `${name} ${String(n)}`)
  }
  await addDir(base(ctx), drive, target)
  return { status: 200, body: await folderItem(ctx.sql, ctx.tenant, drive, target, rootStamp(ctx)) }
}

// An update or delete held with If-Match runs only while the file still
// carries the eTag (or cTag) named; Graph answers 412 otherwise. A folder
// renders no eTag here, so none is held.
function staleIfMatch(ctx: Ctx, file: { etag: string; ctag: string } | null): Reply | null {
  const want = ctx.headers['if-match']
  if (want === undefined || file === null || want === file.etag || want === file.ctag) return null
  return preconditionFailed()
}

async function patchItem(ctx: Ctx, drive: string, item: string): Promise<Reply> {
  const p = norm(item)
  if (p === '') {
    return {
      status: 400,
      body: { error: { code: 'invalidRequest', message: 'Cannot modify root' } },
    }
  }
  const file = await fileAt(ctx.sql, ctx.tenant, drive, p)
  const isFile = file !== null
  if (!isFile && !(await dirAt(ctx.sql, ctx.tenant, drive, p))) return notFound()
  const refused = staleIfMatch(ctx, file)
  if (refused !== null) return refused
  const body = objOf(ctx.json())
  const name = strOf(body.name, baseName(p))
  const ref = objOf(body.parentReference)
  const parent = 'path' in ref ? refParent(strOf(ref.path)) : dirName(p)
  const dest = joinPath(parent, name)
  let replaceDest = false
  if (dest !== p) {
    const behavior = conflictBehavior(ctx)
    const free = await conflictFree(ctx.sql, ctx.tenant, drive, dest)
    const replaceable =
      behavior === 'replace' && isFile && (await fileAt(ctx.sql, ctx.tenant, drive, dest)) !== null
    if (!free && !replaceable) return nameExists()
    replaceDest = !free
  }
  const moved = await patchMove(base(ctx), drive, p, dest, isFile, replaceDest)
  if (isFile) {
    if (moved === null) return notFound()
    return { status: 200, body: await fileItem(ctx.sql, ctx.tenant, mintBaseOf(ctx), moved) }
  }
  return { status: 200, body: await folderItem(ctx.sql, ctx.tenant, drive, dest, rootStamp(ctx)) }
}

async function copyItem(ctx: Ctx, drive: string, item: string): Promise<Reply> {
  const p = norm(item)
  if (p === '') {
    return {
      status: 400,
      body: { error: { code: 'invalidRequest', message: 'Cannot copy root' } },
    }
  }
  const src = await fileAt(ctx.sql, ctx.tenant, drive, p)
  const isFile = src !== null
  if (!isFile && !(await dirAt(ctx.sql, ctx.tenant, drive, p))) return notFound()
  const body = objOf(ctx.json())
  const name = strOf(body.name, baseName(p))
  const ref = objOf(body.parentReference)
  const named = strOf(ref.driveId) || (refDrive(strOf(ref.path)) ?? '')
  // A destination drive the account does not have falls back to the source
  // drive, which is what the sim this replaces did: `drives.get(key, g)`.
  const destDrive = named === '' || !(await hasDrive(ctx.sql, ctx.tenant, named)) ? drive : named
  const dest = joinPath(refParent(strOf(ref.path)), name)
  if (!isFile && destDrive === drive && dest.startsWith(`${p}/`)) {
    return {
      status: 400,
      body: {
        error: { code: 'invalidRequest', message: 'Cannot copy a folder into its own subtree' },
      },
    }
  }
  // conflictBehavior on copy models OneDrive for Business / SharePoint; real
  // consumer OneDrive rejects the parameter (the client never sends it and
  // resolves conflicts itself).
  const behavior = conflictBehavior(ctx)
  const free = await conflictFree(ctx.sql, ctx.tenant, destDrive, dest)
  // replace only applies to file-onto-file; a folder conflict always fails,
  // reported through the monitor like real Graph.
  const replaceable =
    behavior === 'replace' &&
    isFile &&
    (await fileAt(ctx.sql, ctx.tenant, destDrive, dest)) !== null
  if (!free && !replaceable) {
    const failed = await saveMonitor(base(ctx), {
      status: 'failed',
      error: { code: 'nameAlreadyExists', message: 'Name already exists' },
    })
    return { status: 202, headers: { Location: minted(ctx, 'monitor', failed) } }
  }
  const token = await commitCopy(base(ctx), drive, destDrive, p, dest, isFile ? src.content : null)
  return { status: 202, headers: { Location: minted(ctx, 'monitor', token) } }
}

async function childrenOf(ctx: Ctx, drive: string, item: string): Promise<Reply> {
  const fields = selected(ctx.query.get('$select'))
  const expand = expandedVersions(ctx.query.get('$expand'))
  const order = parseOrderBy(ctx.query.get('$orderby'))
  const top = parseTop(ctx.query.get('$top'))
  const offset = parseSkipToken(ctx.query.get('$skiptoken'))
  const p = norm(item)
  if (p !== '' && !(await dirAt(ctx.sql, ctx.tenant, drive, p))) return notFound()
  const { items, total } = await childItems(
    ctx.sql,
    ctx.tenant,
    mintBaseOf(ctx),
    drive,
    p,
    rootStamp(ctx),
    {
      order,
      offset,
      top,
      expandVersions: expand,
      needCreated: fields === null || fields.includes('createdDateTime'),
    },
  )
  return pageSlice(ctx, baseOf(ctx), items, total, offset, top, fields, expand ? ['versions'] : [])
}

async function versionContent(
  ctx: Ctx,
  drive: string,
  item: string,
  versionId: string,
): Promise<Reply> {
  const content = await versionBytes(ctx.sql, ctx.tenant, drive, item, versionId)
  if (content === null) return notFound()
  return rangeReply(ctx.headers, content)
}

const DEC = new TextDecoder()

function wholeWordHit(query: string, text: string): boolean {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text)
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sortSearchHits(
  hits: { id: string; name: string; size: number; modified: string; item: Json }[],
  order: Order | null,
): void {
  const effective = order ?? { field: 'name' as const, desc: false }
  hits.sort((a, b) => {
    if (effective.field === 'lastModifiedDateTime') {
      const cmp = compareIsoTime(a.modified, b.modified, effective.desc)
      if (cmp !== 0) return cmp
      return compareText(a.name, b.name) || compareText(a.id, b.id)
    }
    const cmp = effective.field === 'name' ? compareText(a.name, b.name) : a.size - b.size
    if (cmp !== 0) return effective.desc ? -cmp : cmp
    return compareText(a.name, b.name) || compareText(a.id, b.id)
  })
}

// Graph's driveItem search over a folder's subtree: an item whose name holds
// the text, or whose content holds it as a whole word, case-insensitively, as
// the Box and Dropbox sims match.
async function searchItems(ctx: Ctx, drive: string, item: string, action: string): Promise<Reply> {
  const fields = selected(ctx.query.get('$select'))
  const expand = expandedVersions(ctx.query.get('$expand'))
  const order = parseOrderBy(ctx.query.get('$orderby'))
  const top = parseTop(ctx.query.get('$top'))
  const offset = parseSkipToken(ctx.query.get('$skiptoken'))
  const p = norm(item)
  if (p !== '' && !(await dirAt(ctx.sql, ctx.tenant, drive, p))) return notFound()
  const quoted = /^search\(q='(.*)'\)$/s.exec(action)?.[1]
  if (quoted === undefined) {
    return { status: 400, body: { error: { code: 'invalidRequest', message: 'bad search' } } }
  }
  const text = quoted.replaceAll("''", "'").toLowerCase()
  const rows = await driveFiles(ctx.sql, ctx.tenant, drive)
  const hits: {
    id: string
    path: string
    name: string
    size: number
    modified: string
    item: Json
  }[] = []
  for (const row of rows) {
    if (p !== '' && !row.path.startsWith(`${p}/`)) continue
    const name = baseName(row.path)
    const hit =
      name.toLowerCase().includes(text) || wholeWordHit(text, DEC.decode(row.content).toLowerCase())
    if (hit) {
      const id = fileId(drive, row.seq)
      hits.push({
        id,
        path: row.path,
        name,
        size: row.size,
        modified: row.modified,
        item: {
          id,
          name,
          size: row.size,
          lastModifiedDateTime: row.modified,
          parentReference: { id: folderId(drive, dirName(row.path)), driveId: drive },
          file: { mimeType: 'application/octet-stream' },
        },
      })
    }
  }
  sortSearchHits(hits, order)
  const end = top === null ? hits.length : offset + top
  const page = hits.slice(offset, end)
  const versions = expand
    ? await versionsFor(
        ctx.sql,
        ctx.tenant,
        drive,
        page.map((h) => h.path),
      )
    : null
  const items = page.map((h) =>
    versions === null ? h.item : { ...h.item, versions: versions.get(h.path) ?? [] },
  )
  return pageSlice(
    ctx,
    baseOf(ctx),
    items,
    hits.length,
    offset,
    top,
    fields,
    expand ? ['versions'] : [],
  )
}

// One dispatcher for every drive URL shape. Graph reaches the same items
// through /me/drive, /sites/{id}/drive and /drives/{key}, so the shapes differ
// only in which drive they name and are resolved to (drive, rest) before this.
// What changed after the link's token, the newest state of each item, and the
// link the next read starts from; `token=latest` lists nothing. An item gone
// since is its id with the `deleted` facet, which is all the vendor sends. A
// read with no token is the full enumeration: the folder the feed starts at
// and every folder and file under it, each once, the way personal OneDrive
// answers both `root/delta` and `root:/path:/delta`. A feed started below the
// root lists only the changes under its folder.
async function delta(ctx: Ctx, drive: string, folder: string): Promise<Reply> {
  const fields = selected(ctx.query.get('$select'))
  const expand = expandedVersions(ctx.query.get('$expand'))
  const extra = expand ? ['versions'] : []
  const opts: RenderOptions = {
    expandVersions: expand,
    needCreated: fields === null || fields.includes('createdDateTime'),
  }
  const scope = norm(folder)
  if (scope !== '' && !(await dirAt(ctx.sql, ctx.tenant, drive, scope))) return notFound()
  const token = ctx.query.get('token')
  const last = await lastChange(ctx.sql, ctx.tenant, drive)
  const linkParams = canonicalLinkParams(ctx)
  linkParams.set('token', String(last))
  const link = `${baseOf(ctx)}${ctx.url.pathname}?${linkParams.toString()}`
  if (token === 'latest') return { status: 200, body: { value: [], '@odata.deltaLink': link } }
  if (token === null) {
    const items = await scopeItems(
      ctx.sql,
      ctx.tenant,
      mintBaseOf(ctx),
      drive,
      scope,
      rootStamp(ctx),
      opts,
    )
    return {
      status: 200,
      body: {
        value: items.map((item) => pick(item, fields, extra)),
        '@odata.deltaLink': link,
      },
    }
  }
  const after = Number(token)
  if (!Number.isInteger(after)) {
    return { status: 410, body: { error: { code: 'resyncRequired', message: 'Resync required' } } }
  }
  const latest = new Map<string, string>()
  for (const row of await changesAfter(ctx.sql, ctx.tenant, drive, after)) {
    if (!inScope(scope, row.path)) continue
    latest.delete(row.itemId)
    latest.set(row.itemId, row.path)
  }
  const value: JsonValue[] = []
  for (const [id, path] of latest) {
    const found = await itemInScope(ctx, drive, id, scope, opts)
    value.push(
      found === null
        ? pick({ id, name: baseName(path), deleted: {} }, fields, ['id', 'deleted'])
        : pick(found, fields, extra),
    )
  }
  return { status: 200, body: { value, '@odata.deltaLink': link } }
}

function inScope(scope: string, path: string): boolean {
  return scope === '' || path === scope || path.startsWith(`${scope}/`)
}

// An item by the id the renderer gave it, null when it is gone or outside `scope`.
async function itemInScope(
  ctx: Ctx,
  drive: string,
  id: string,
  scope: string,
  opts: RenderOptions = {},
): Promise<Json | null> {
  const file = await fileById(ctx.sql, ctx.tenant, drive, id)
  if (file !== null) {
    if (!inScope(scope, file.path)) return null
    return fileItem(ctx.sql, ctx.tenant, mintBaseOf(ctx), file, opts)
  }
  let path: string | null = null
  if (id === folderId(drive, '')) path = ''
  else if (id.startsWith(`${drive}:folder:`)) path = id.slice(`${drive}:folder:`.length)
  if (path === null || !inScope(scope, path) || !(await dirAt(ctx.sql, ctx.tenant, drive, path))) {
    return null
  }
  return folderItem(ctx.sql, ctx.tenant, drive, path, rootStamp(ctx))
}

// An item by the id the renderer gave it, null when it is gone.
async function itemById(
  ctx: Ctx,
  drive: string,
  id: string,
  opts: RenderOptions = {},
): Promise<Json | null> {
  return itemInScope(ctx, drive, id, '', opts)
}

function methodNotAllowed(): Reply {
  return { status: 405, body: { error: { code: 'notAllowed', message: 'Method not allowed' } } }
}

async function driveOp(ctx: Ctx, method: string, drive: string, rest: string): Promise<Reply> {
  if (!(await hasDrive(ctx.sql, ctx.tenant, drive))) return notFound()
  if (rest === 'root/delta') return method === 'GET' ? delta(ctx, drive, '') : methodNotAllowed()
  if (rest.startsWith('items/')) {
    if (method !== 'GET') return methodNotAllowed()
    const fields = selected(ctx.query.get('$select'))
    const expand = expandedVersions(ctx.query.get('$expand'))
    const found = await itemById(ctx, drive, rest.slice('items/'.length), {
      expandVersions: expand,
      needCreated: fields === null || fields.includes('createdDateTime'),
    })
    return found === null
      ? notFound()
      : { status: 200, body: pick(found, fields, expand ? ['versions'] : []) }
  }
  const { item, action } = parseItemPath(`/${rest}`)
  if (action === 'delta') return method === 'GET' ? delta(ctx, drive, item) : methodNotAllowed()
  if (action === 'children') {
    if (method === 'POST') return mkdir(ctx, drive, item)
    if (method === 'GET') return childrenOf(ctx, drive, item)
    return methodNotAllowed()
  }
  if (action === 'content') {
    if (method === 'PUT') {
      const row = await writeFile(base(ctx), drive, item, new Uint8Array(ctx.body), true)
      return { status: 200, body: await fileItem(ctx.sql, ctx.tenant, mintBaseOf(ctx), row) }
    }
    if (method !== 'GET') return methodNotAllowed()
    const row = await fileAt(ctx.sql, ctx.tenant, drive, item)
    if (row === null) return notFound()
    return rangeReply(ctx.headers, row.content)
  }
  if (action.startsWith('search(')) {
    return method === 'GET' ? searchItems(ctx, drive, item, action) : methodNotAllowed()
  }
  if (action === 'createUploadSession') {
    return method === 'POST' ? createUpload(ctx, drive, item) : methodNotAllowed()
  }
  if (action === 'copy') return method === 'POST' ? copyItem(ctx, drive, item) : methodNotAllowed()
  if (action.startsWith('versions/') && action.endsWith('/content')) {
    if (method !== 'GET') return methodNotAllowed()
    return versionContent(ctx, drive, item, action.slice('versions/'.length, -'/content'.length))
  }
  if (action.endsWith('/restoreVersion')) {
    return method === 'POST' ? { status: 204 } : methodNotAllowed()
  }
  if (action === 'versions') {
    if (method !== 'GET') return methodNotAllowed()
    if ((await fileAt(ctx.sql, ctx.tenant, drive, item)) === null) return notFound()
    return { status: 200, body: { value: await versionsOf(ctx.sql, ctx.tenant, drive, item) } }
  }
  if (method === 'DELETE') {
    if (item === '') {
      return {
        status: 400,
        body: { error: { code: 'invalidRequest', message: 'Cannot delete root' } },
      }
    }
    const refused = staleIfMatch(ctx, await fileAt(ctx.sql, ctx.tenant, drive, norm(item)))
    if (refused !== null) return refused
    return (await removeAt(base(ctx), drive, item)) ? { status: 204 } : notFound()
  }
  if (method === 'PATCH') return patchItem(ctx, drive, item)
  if (method !== 'GET') return methodNotAllowed()
  const fields = selected(ctx.query.get('$select'))
  const expand = expandedVersions(ctx.query.get('$expand'))
  const found = await itemAt(ctx.sql, ctx.tenant, mintBaseOf(ctx), drive, item, rootStamp(ctx), {
    expandVersions: expand,
    needCreated: fields === null || fields.includes('createdDateTime'),
  })
  return found === null
    ? notFound()
    : { status: 200, body: pick(found, fields, expand ? ['versions'] : []) }
}

// Graph's JSON batching, for reads: each request is answered by the route its
// own URL names, relative to the service root, and every answer comes back in
// one reply. Graph runs at most twenty requests in a batch.
const BATCH_LIMIT = 20
const SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:/

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function parseBatchUrl(rawUrl: string, origin: string): URL {
  if (
    rawUrl === '' ||
    rawUrl.trim() !== rawUrl ||
    hasControlChar(rawUrl) ||
    SCHEME_RE.test(rawUrl) ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('\\\\') ||
    rawUrl.startsWith('/\\') ||
    rawUrl.startsWith('\\/')
  ) {
    throw new QueryError('invalidRequest', 'Invalid batch request URL')
  }
  try {
    // Decode before URL dot-segment normalization so malformed UTF-8 or percent
    // escapes inside eliminated segments (e.g. `/%C0%AF/../children`) are still refused.
    decodeURIComponent(rawUrl)
    const url = new URL(rawUrl, origin)
    if (url.origin !== origin || url.pathname.startsWith('//')) {
      throw new QueryError('invalidRequest', 'Invalid batch request URL')
    }
    return url
  } catch (err: unknown) {
    if (err instanceof QueryError) throw err
    throw new QueryError('invalidRequest', 'Invalid batch request URL')
  }
}

async function batch(ctx: Ctx): Promise<Reply> {
  const requests = objOf(ctx.json()).requests
  const asked = Array.isArray(requests) ? requests : []
  if (asked.length > BATCH_LIMIT) {
    return {
      status: 400,
      body: { error: { code: 'invalidRequest', message: 'Too many requests in a batch' } },
    }
  }
  const seenIds = new Set<string>()
  for (const raw of asked) {
    const id = strOf(objOf(raw).id)
    const key = id.toLowerCase()
    if (seenIds.has(key)) {
      return {
        status: 400,
        body: {
          error: { code: 'invalidRequest', message: `Duplicate request id '${id}' in batch` },
        },
      }
    }
    seenIds.add(key)
  }
  const router = new Router(onedriveRoutes())
  const responses: JsonValue[] = []
  for (const raw of asked) {
    const request = objOf(raw)
    let url: URL
    try {
      url = parseBatchUrl(strOf(request.url), ctx.url.origin)
    } catch (err: unknown) {
      const reply =
        err instanceof QueryError
          ? badRequest(err)
          : {
              status: 400,
              body: { error: { code: 'invalidRequest', message: 'Invalid batch request URL' } },
            }
      responses.push({
        id: strOf(request.id),
        status: reply.status,
        body: Buffer.isBuffer(reply.body) ? null : (reply.body ?? null),
      })
      continue
    }
    // Strip subrequest-supplied routing selectors; canonicalLinkParams derives
    // `_run` and `_tenant` strictly from the resolved outer context.
    url.searchParams.delete('_run')
    url.searchParams.delete('_tenant')
    const matched =
      strOf(request.method).toUpperCase() === 'GET' ? router.match('GET', url.pathname) : null
    const reply =
      matched === null
        ? notFound()
        : await matched.spec.handler({
            ...ctx,
            params: matched.params,
            query: url.searchParams,
            url,
            body: Buffer.alloc(0),
            json: () => null,
          })
    responses.push({
      id: strOf(request.id),
      status: reply.status,
      body: Buffer.isBuffer(reply.body) ? null : (reply.body ?? null),
    })
  }
  return { status: 200, body: { responses } }
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

// The engine dispatches by (method, path) and Graph puts five methods on the same
// item URL, so each shape is registered once per method with the method closed
// over. The alternative -- one catch-all route -- would give up the router's
// own 405/404 distinction and its per-route write queueing.
function driveShape(path: string, driveOf: (ctx: Ctx) => Promise<string | null> | string): Route[] {
  return METHODS.map((method) =>
    route(
      method,
      path,
      guarded(async (ctx) => {
        const drive = await driveOf(ctx)
        if (drive === null) return notFound()
        return driveOp(ctx, method, drive, ctx.params.rest ?? '')
      }),
      { write: method !== 'GET' },
    ),
  )
}

export function onedriveRoutes(): Route[] {
  return [
    route('GET', '/sites', guarded(sites)),
    route('POST', '/$batch', guarded(batch)),
    route('GET', '/sites/:site/drives', guarded(siteDrives)),
    route('PUT', '/drives/:drive', guarded(declareDrive), { write: true }),
    route(
      'GET',
      '/me/drive',
      guarded((ctx) => driveInfo(ctx, DEFAULT_DRIVE)),
    ),
    route('GET', '/sites/:site/drive', guarded(siteDriveInfo)),
    route(
      'GET',
      '/drives/:drive',
      guarded((ctx) => driveInfo(ctx, ctx.params.drive ?? DEFAULT_DRIVE)),
    ),
    ...driveShape('/me/drive/*rest', () => DEFAULT_DRIVE),
    ...driveShape('/sites/:site/drive/*rest', (ctx) =>
      resolveSiteDefaultDrive(ctx, ctx.params.site ?? ''),
    ),
    ...driveShape('/drives/:drive/*rest', (ctx) => ctx.params.drive ?? DEFAULT_DRIVE),
    route('GET', '/download/:tenant/:drive/*path', guarded(download)),
    route('GET', '/monitor/:tenant/:token', guarded(monitor)),
    route('PUT', '/upload/:tenant/:token', guarded(uploadChunk), { write: true }),
    route('POST', '/upload/:tenant/:token', guarded(uploadChunk), { write: true }),
  ]
}
