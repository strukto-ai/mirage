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

import type { JsonValue, Route, Reply } from '../../../engine/index.ts'
import { route } from '../wire/route.ts'
import type { RouteOpts } from '../wire/route.ts'
import { parseMultipartRelated } from '../gmail/mime.ts'
import { copyDocTabs, firstTabOf, initialDocTab } from '../docs/body.ts'
import { CREATED_TEXT, UPLOADED_TEXT, textOfUpload } from '../docs/convert.ts'
import type { GwsState } from '../store/state.ts'
import type { DriveItem, Permission } from '../store/types.ts'
import { asObj, asStr, asStrArr, asBool, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import type { Schema } from '../wire/fields.ts'
import { DOC_MIME, FOLDER_MIME } from '../wire/mime.ts'
import {
  driveError,
  fileNotFound,
  googleError,
  header,
  invalidArgument,
  isReply,
  media,
  noContent,
  NOT_FOUND,
} from '../wire/reply.ts'
import { among, demoteOwner, may, notAllowed } from './access.ts'
import {
  createDriveItem,
  deleteTree,
  freshId,
  isEditorMime,
  isWellFormedId,
  pushRevision,
} from './item.ts'
import { exportFile, listFiles } from './list.ts'
import {
  ROOT,
  ROOT_ID,
  followParentDrive,
  movedParents,
  refuseParents,
  storedParent,
} from './parents.ts'
import {
  DEFAULTS,
  PERMISSION_ID,
  driveReply,
  driveUser,
  fileResource,
  listedFile,
  listedPermission,
  listedRevision,
  permissionOf,
  permissionResource,
  permissionsOf,
  revisionResource,
  selectionOf,
  updatedType,
  uploadType,
} from './resource.ts'
import {
  ABOUT,
  CHANGE_LIST,
  DRIVE,
  DRIVE_LIST,
  FILE,
  GENERATED_IDS,
  PERMISSION,
  PERMISSION_LIST,
  REVISION,
  REVISION_LIST,
  START_PAGE_TOKEN,
} from './schema.ts'
import type { GwsCtx } from '../wire/route.ts'

// A resource id holds no colon, so a path whose id half holds an in-segment
// verb matches no route rather than being read as an id.
const ID: RouteOpts = { classes: { id: 'id' } }
const ID_WRITE: RouteOpts = { classes: { id: 'id' }, write: true }
const FILE_WRITE: RouteOpts = { write: true, driveFilesOnly: true }
const ID_FILE_WRITE: RouteOpts = { classes: { id: 'id' }, write: true, driveFilesOnly: true }

const DEFAULT_GENERATE_COUNT = 10
const QUOTA_BYTES = 15 * 1024 * 1024 * 1024

// A write whose `fields` Drive refuses changes nothing: the selection is
// judged before the handler runs.
function fieldsFirst(schema: Schema, handler: (ctx: GwsCtx) => Reply): (ctx: GwsCtx) => Reply {
  return (ctx) => {
    const sel = selectionOf(ctx.query, schema, '')
    return sel instanceof Map ? handler(ctx) : sel
  }
}

// What files.get answers for `root`, the folder My Drive's top items name as
// their parent: a folder of its own with no parent, the caller's own.
function myDrive(st: GwsState): DriveItem {
  return {
    id: ROOT_ID,
    name: 'My Drive',
    mimeType: FOLDER_MIME,
    parents: [],
    trashed: false,
    starred: false,
    createdTime: new Date(st.epochMs).toISOString(),
    modifiedTime: new Date(st.epochMs).toISOString(),
    version: 1,
    description: '',
    originalFilename: '',
    content: Buffer.alloc(0),
    revisions: [],
    permissions: [
      { id: PERMISSION_ID, role: 'owner', type: 'user', emailAddress: st.account().emailAddress },
    ],
  }
}

// Each file changed after the page token, at its newest state, and the token
// the next read starts from. A file gone since is `removed` with no `file`,
// which is all Drive sends for one.
function listChanges(st: GwsState, query: URLSearchParams): Reply {
  const after = Number(query.get('pageToken') ?? '0')
  const latest = new Map<string, [number, string, Permission[] | undefined]>()
  for (const [seq, fileId, time, audience] of st.changes) {
    if (seq <= after) continue
    latest.delete(fileId)
    latest.set(fileId, [seq, time, audience])
  }
  const changes: JsonValue[] = []
  for (const [fileId, [, time, audience]] of latest) {
    const item = st.files.get(fileId)
    if (item === undefined ? !among(st, audience) : !may(st, item, 'reader')) continue
    const entry: JsonObj = item === undefined ? {} : { file: listedFile(st, item) }
    changes.push({
      ...entry,
      kind: 'drive#change',
      type: 'file',
      changeType: 'file',
      time,
      removed: item === undefined,
      fileId,
    })
  }
  return driveReply(
    query,
    {
      changes,
      kind: 'drive#changeList',
      newStartPageToken: String(st.counters.get('change') ?? 0),
    },
    CHANGE_LIST,
    DEFAULTS.changeList,
  )
}

function fileOr404(ctx: GwsCtx, key = 'id'): DriveItem | Reply {
  const id = ctx.params[key] ?? ''
  return ctx.db.files.get(id) ?? fileNotFound(id)
}

// A comma-separated id list as addParents and removeParents spell one.
function idList(raw: string | null): string[] {
  return raw === null
    ? []
    : raw
        .split(',')
        .filter((id) => id !== '')
        .map(storedParent)
}

// The parents a request body names, the root under either spelling.
function bodyParents(raw: JsonValue | undefined): string[] | undefined {
  return asStrArr(raw)?.map(storedParent)
}

// Uploaded bytes as the text of the editor file they are to become, or why
// they cannot be. Live Drive converts Office files, Markdown and HTML too, and
// a CSV to a sheet; refused here, where an empty file would hide the loss.
function converted(
  to: string,
  bytes: Buffer,
  mediaType: string | undefined,
  readable: readonly string[],
): string | Reply {
  if (bytes.length === 0) return ''
  const type = (mediaType ?? '').split(';')[0]?.trim().toLowerCase() || 'application/octet-stream'
  if (to !== DOC_MIME || !readable.includes(type))
    return invalidArgument(`This mock of Drive does not convert ${type} to ${to}.`)
  return textOfUpload(bytes) ?? driveError(400, 'Bad Request', 'badRequest')
}

// A file made from an upload's metadata and its bytes, as a multipart upload
// and a resumable session's last chunk both make one.
function createUploaded(
  ctx: GwsCtx,
  meta: JsonObj,
  bytes: Buffer,
  mediaType: string | undefined,
): Reply {
  const parents = bodyParents(meta.parents) ?? []
  const refused = refuseParents(ctx.db, parents)
  if (refused !== null) return refused
  const name = String(meta.name ?? 'Untitled')
  const type = uploadType(asStr(meta.mimeType), mediaType, name)
  const editor = isEditorMime(type)
  const text = editor ? converted(type, bytes, mediaType, CREATED_TEXT) : ''
  if (typeof text !== 'string') return text
  const item = createDriveItem(
    ctx.db,
    editor ? name.replace(/\.txt$/, '') : name,
    type,
    parents,
    editor ? undefined : bytes,
  )
  const doc = ctx.db.docs.get(item.id)
  if (doc !== undefined) firstTabOf(doc).text = text
  item.description = asStr(meta.description) ?? ''
  return driveReply(ctx.query, fileResource(ctx.db, item), FILE, DEFAULTS.file)
}

function multipartUpload(ctx: GwsCtx, item?: DriveItem): Reply {
  let parts: ReturnType<typeof parseMultipartRelated>
  let meta: JsonValue
  try {
    parts = parseMultipartRelated(ctx.body, header(ctx.headers, 'content-type'))
    meta = JSON.parse(parts.metadata) as JsonValue
  } catch {
    return driveError(400, 'Bad Request', 'badRequest')
  }
  if (!isObj(meta)) return driveError(400, 'Bad Request', 'badRequest')
  const type = parts.mediaType ?? undefined
  return item === undefined
    ? createUploaded(ctx, meta, parts.media, type)
    : replaceContent(ctx, item, parts.media, type, meta)
}

function uploadCreate(ctx: GwsCtx): Reply {
  const kind = ctx.query.get('uploadType')
  if (kind === 'resumable') return openUpload(ctx, undefined)
  if (kind === 'multipart') return multipartUpload(ctx)
  const type = uploadType(undefined, header(ctx.headers, 'content-type'), 'Untitled')
  const item = createDriveItem(ctx.db, 'Untitled', type, [], ctx.body)
  return driveReply(ctx.query, fileResource(ctx.db, item), FILE, DEFAULTS.file)
}

// New content: a media type that names one retypes the file, octet-stream
// keeps its type; Drive counts it as two changes and records the current name
// as the one the content arrived under.
// An editor file stays one, holding what the bytes convert to.
function replaceContent(
  ctx: GwsCtx,
  item: DriveItem,
  bytes: Buffer,
  mediaType: string | undefined,
  metadata: JsonObj = {},
): Reply {
  const editor = isEditorMime(item.mimeType)
  const text = editor ? converted(item.mimeType, bytes, mediaType, UPLOADED_TEXT) : ''
  if (typeof text !== 'string') return text
  const refused = patchMetadata(ctx, item, metadata)
  if (refused !== null) return refused
  item.version += 2
  if (item.mimeType === DOC_MIME) {
    const revision = (ctx.db.docs.get(item.id)?.revision ?? 0) + 1
    ctx.db.docs.set(item.id, { title: item.name, tabs: [initialDocTab(text)], revision })
  }
  if (!editor) {
    item.content = bytes
    item.mimeType = updatedType(item.mimeType, mediaType)
    item.originalFilename = item.name
    pushRevision(ctx.db, item)
  }
  ctx.db.noteChange(item.id)
  return driveReply(ctx.query, fileResource(ctx.db, item), FILE, DEFAULTS.file)
}

function uploadPatch(ctx: GwsCtx): Reply {
  const item = fileOr404(ctx)
  if (isReply(item)) return item
  const kind = ctx.query.get('uploadType')
  if (kind === 'resumable') return openUpload(ctx, item)
  if (kind === 'multipart') return multipartUpload(ctx, item)
  return replaceContent(ctx, item, ctx.body, header(ctx.headers, 'content-type'))
}

// A resumable upload's session: the file's metadata now, its bytes in PUTs
// to the session URI that goes back on Location. That URI is this request's
// own with the session's id added to its query, as Drive spells one, so the
// last PUT answers in the fields this request asked for.
function openUpload(ctx: GwsCtx, item: DriveItem | undefined): Reply {
  const metadata = asObj(
    ctx.body.length === 0 ? {} : (JSON.parse(ctx.body.toString('utf8')) as JsonValue),
  )
  if (item === undefined) {
    const refused = refuseParents(ctx.db, bodyParents(metadata.parents) ?? [])
    if (refused !== null) return refused
  }
  // A loaded world may hold sessions of its own, whose ids are taken.
  let id = ctx.db.nextId('upload')
  while (ctx.db.uploads.has(id)) id = ctx.db.nextId('upload')
  const length = header(ctx.headers, 'x-upload-content-length')
  ctx.db.uploads.set(id, {
    id,
    ...(item === undefined ? {} : { fileId: item.id }),
    ...(ctx.db.viewer === undefined ? {} : { viewer: ctx.db.viewer }),
    ...(/^\d+$/.test(length) ? { total: Number(length) } : {}),
    metadata,
    mimeType: header(ctx.headers, 'x-upload-content-type'),
    content: Buffer.alloc(0),
  })
  const query = new URLSearchParams(ctx.query)
  query.set('upload_id', id)
  const { protocol, host, pathname } = ctx.url
  const location = `${protocol}//${host}${ctx.runPrefix}${pathname}?${query.toString()}`
  return { status: 200, headers: { Location: location } }
}

const CHUNK_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/
const STATUS_RANGE = /^bytes \*\/(\d+|\*)$/

function badRange(): Reply {
  return driveError(400, 'Failed to parse Content-Range header.', 'badRequest')
}

// One PUT to a resumable session, answered only to whoever opened it. A
// chunk is placed at the offset its Content-Range names, so a resent one is
// not stored twice, and one whose range disagrees with its body or with the
// total named before (a status question that carries a body included) is
// refused with the session left as it was. Until the bytes held reach
// the total a range declares (`*` declares none yet), the answer is 308 with
// what is held, and the PUT that reaches it makes or changes the file. An
// empty PUT ranged `bytes */<total>` asks how far the session is, and
// completes it when that total is what it holds; one with no Content-Range
// sends the whole file at once.
function uploadChunk(ctx: GwsCtx): Reply {
  const session = ctx.db.uploads.get(ctx.query.get('upload_id') ?? '')
  if (
    session === undefined ||
    session.fileId !== ctx.params.id ||
    session.viewer !== ctx.db.viewer
  ) {
    return NOT_FOUND
  }
  const range = header(ctx.headers, 'content-range')
  let held = session.content
  let total: number | null = ctx.body.length
  if (range === '') {
    held = ctx.body
  } else {
    const asked = STATUS_RANGE.exec(range)
    const chunk = CHUNK_RANGE.exec(range)
    const declared = (asked ?? chunk)?.at(-1)
    if (declared === undefined) return badRange()
    total = declared === '*' ? null : Number(declared)
    if (chunk === null) {
      if (ctx.body.length > 0) return badRange()
    } else {
      const start = Number(chunk[1])
      const end = Number(chunk[2])
      if (end < start || end - start + 1 !== ctx.body.length || (total !== null && end >= total)) {
        return badRange()
      }
      if (start <= held.length) held = Buffer.concat([held, ctx.body.subarray(held.length - start)])
    }
  }
  if (total !== null && session.total !== undefined && total !== session.total) {
    return badRange()
  }
  const bound = total ?? session.total ?? null
  if (bound !== null && held.length > bound) return badRange()
  if (total === null || held.length < total) {
    session.content = held
    if (total !== null) session.total = total
    const progress = held.length === 0 ? {} : { Range: `bytes=0-${String(held.length - 1)}` }
    return { status: 308, headers: progress }
  }
  const item = session.fileId === undefined ? undefined : ctx.db.files.get(session.fileId)
  const reply =
    session.fileId === undefined
      ? createUploaded(ctx, session.metadata, held, session.mimeType)
      : item === undefined
        ? fileNotFound(session.fileId)
        : replaceContent(ctx, item, held, session.mimeType, session.metadata)
  if (reply.status === 200) ctx.db.uploads.delete(session.id)
  return reply
}

function createFile(ctx: GwsCtx): Reply {
  const body = asObj(ctx.json())
  // A caller may pin the id to one handed out by files.generateIds,
  // which is the only reason that method is useful.
  const pinned = asStr(body.id)
  if (pinned !== undefined && !isWellFormedId(pinned)) {
    return invalidArgument('Invalid file id.')
  }
  if (pinned !== undefined && (ctx.db.files.has(pinned) || ctx.db.drives.has(pinned))) {
    return googleError(409, 'A file with that id already exists.', 'ALREADY_EXISTS')
  }
  const parents = bodyParents(body.parents) ?? []
  const refused = refuseParents(ctx.db, parents)
  if (refused !== null) return refused
  const item = createDriveItem(
    ctx.db,
    String(body.name ?? 'Untitled'),
    String(body.mimeType ?? 'application/octet-stream'),
    parents,
    Buffer.alloc(0),
    pinned,
  )
  item.description = asStr(body.description) ?? ''
  return driveReply(ctx.query, fileResource(ctx.db, item), FILE, DEFAULTS.file)
}

// about.get names no default: live Drive refuses it without `fields`.
function about(ctx: GwsCtx): Reply {
  const files = [...ctx.db.files.values()]
  const used = (some: DriveItem[]): string => String(some.reduce((n, f) => n + f.content.length, 0))
  return driveReply(
    ctx.query,
    {
      kind: 'drive#about',
      user: driveUser(ctx.db),
      storageQuota: {
        limit: String(QUOTA_BYTES),
        usage: used(files),
        usageInDrive: used(files),
        usageInDriveTrash: used(files.filter((f) => f.trashed)),
      },
    },
    ABOUT,
    null,
  )
}

function createDrive(ctx: GwsCtx): Reply {
  const name = asStr(asObj(ctx.json()).name) ?? 'Untitled drive'
  const id = freshId(ctx.db, 'drive')
  ctx.db.drives.set(id, { id, name })
  // The drive itself acts as its root folder.
  const root = createDriveItem(ctx.db, name, FOLDER_MIME, [], Buffer.alloc(0), id)
  ctx.db.setFileParents(root, [])
  root.driveId = id
  return driveReply(ctx.query, { kind: 'drive#drive', id, name }, DRIVE, DEFAULTS.drive)
}

function patchDrive(ctx: GwsCtx): Reply {
  const drive = ctx.db.drives.get(ctx.params.id ?? '')
  if (drive === undefined) return NOT_FOUND
  const name = asStr(asObj(ctx.json()).name)
  if (name !== undefined) {
    drive.name = name
    // The shared drive's root folder carries the same name, so a rename that
    // touched only the drive record would leave the mounted tree showing the
    // old one.
    const root = ctx.db.files.get(drive.id)
    if (root !== undefined) {
      ctx.db.markFileChanged(root.id)
      root.name = name
    }
  }
  return driveReply(
    ctx.query,
    { kind: 'drive#drive', id: drive.id, name: drive.name },
    DRIVE,
    DEFAULTS.drive,
  )
}

function deleteDrive(ctx: GwsCtx): Reply {
  const drive = ctx.db.drives.get(ctx.params.id ?? '')
  if (drive === undefined) return NOT_FOUND
  for (const item of [...ctx.db.files.values()]) {
    if (item.driveId === drive.id) deleteTree(ctx.db, item.id)
  }
  ctx.db.drives.delete(drive.id)
  return noContent()
}

// A metadata-only patch and an upload use the same checks. An upload must
// finish converting its bytes before changing any of the file's metadata.
function patchMetadata(ctx: GwsCtx, item: DriveItem, body: JsonObj): Reply | null {
  const stamp = asStr(body.modifiedTime)
  if (stamp !== undefined && Number.isNaN(Date.parse(stamp))) {
    return driveError(400, 'Invalid value for: modifiedTime', 'invalid')
  }
  if ('parents' in body) {
    return driveError(
      403,
      'The parents field is not directly writable in update requests. ' +
        'Use the addParents and removeParents parameters instead.',
      'fieldNotWritable',
    )
  }
  const trashed = asBool(body.trashed)
  if (trashed !== undefined && !may(ctx.db, item, 'owner')) return notAllowed(item.id)
  // Judged before anything is applied: a refused parent leaves the whole
  // file as it was, name and trash state included.
  const parents = movedParents(
    ctx.db,
    item,
    idList(ctx.query.get('addParents')),
    idList(ctx.query.get('removeParents')),
  )
  if (isReply(parents)) return parents
  const moved = parents[0] !== item.parents[0]
  ctx.db.setFileParents(item, parents)
  if (moved) followParentDrive(ctx.db, item)
  const name = asStr(body.name) ?? ''
  if (name !== '') {
    item.name = name
    const doc = ctx.db.docs.get(item.id)
    if (doc !== undefined) doc.title = name
    const sheet = ctx.db.sheets.get(item.id)
    if (sheet !== undefined) sheet.title = name
    const pres = ctx.db.presentations.get(item.id)
    if (pres !== undefined) pres.title = name
  }
  item.description = asStr(body.description) ?? item.description
  if (trashed !== undefined) item.trashed = trashed
  const starred = asBool(body.starred)
  if (starred !== undefined) item.starred = starred
  // modifiedTime is writable: a caller may set it, which Drive keeps to the
  // millisecond; any other update stamps the time of the change.
  item.modifiedTime = stamp === undefined ? ctx.db.now() : new Date(stamp).toISOString()
  return null
}

function patchFile(ctx: GwsCtx): Reply {
  const item = fileOr404(ctx)
  if (isReply(item)) return item
  const refused = patchMetadata(ctx, item, asObj(ctx.json()))
  if (refused !== null) return refused
  item.version += 1
  ctx.db.noteChange(item.id)
  return driveReply(ctx.query, fileResource(ctx.db, item), FILE, DEFAULTS.file)
}

function copyFile(ctx: GwsCtx): Reply {
  const src = fileOr404(ctx)
  if (isReply(src)) return src
  const body = asObj(ctx.json())
  // Beside the original where its folder takes one, else in My Drive.
  const beside = src.parents.filter((id) => {
    const folder = ctx.db.files.get(id)
    return folder !== undefined && may(ctx.db, folder, 'writer')
  })
  const parents = bodyParents(body.parents) ?? beside
  const refused = refuseParents(ctx.db, parents)
  if (refused !== null) return refused
  const copy = createDriveItem(
    ctx.db,
    String(body.name ?? `Copy of ${src.name}`),
    src.mimeType,
    parents,
    Buffer.from(src.content),
  )
  copy.description = asStr(body.description) ?? src.description
  const srcDoc = ctx.db.docs.get(src.id)
  if (srcDoc !== undefined) {
    ctx.db.docs.set(copy.id, { title: copy.name, tabs: copyDocTabs(srcDoc.tabs), revision: 0 })
  }
  const srcSheet = ctx.db.sheets.get(src.id)
  if (srcSheet !== undefined) {
    ctx.db.sheets.set(copy.id, {
      title: copy.name,
      nextSheetId: srcSheet.nextSheetId,
      tabs: structuredClone(srcSheet.tabs),
      properties: structuredClone(srcSheet.properties),
    })
  }
  const srcPres = ctx.db.presentations.get(src.id)
  if (srcPres !== undefined) {
    ctx.db.presentations.set(copy.id, {
      title: copy.name,
      slides: srcPres.slides.map((s) => ({ objectId: s.objectId, texts: new Map(s.texts) })),
    })
  }
  return driveReply(ctx.query, fileResource(ctx.db, copy), FILE, DEFAULTS.file)
}

function addPermission(ctx: GwsCtx): Reply {
  const item = fileOr404(ctx)
  if (isReply(item)) return item
  const body = asObj(ctx.json())
  const email = asStr(body.emailAddress)
  const domain = asStr(body.domain)
  const permission: Permission = {
    id: ctx.db.nextId('perm'),
    role: String(body.role ?? 'reader'),
    type: String(body.type ?? 'user'),
    ...(email === undefined ? {} : { emailAddress: email }),
    ...(domain === undefined ? {} : { domain }),
  }
  if (permission.role === 'owner') {
    if (!may(ctx.db, item, 'owner')) return notAllowed(item.id)
    demoteOwner(ctx.db, item, email)
  }
  ctx.db.markPermissionsChanged(item.id)
  item.permissions.push(permission)
  return driveReply(ctx.query, permissionResource(permission), PERMISSION, DEFAULTS.permission)
}

function findPermission(ctx: GwsCtx): [DriveItem, Permission] | Reply {
  const item = fileOr404(ctx)
  if (isReply(item)) return item
  const permission = item.permissions.find((p) => p.id === ctx.params.permissionId)
  if (permission === undefined) return googleError(404, 'Permission not found.', 'NOT_FOUND')
  return [item, permission]
}

export function driveRoutes(): Route[] {
  return [
    route('POST', '/upload/drive/v3/files', fieldsFirst(FILE, uploadCreate), FILE_WRITE),
    route('PATCH', '/upload/drive/v3/files/:id', fieldsFirst(FILE, uploadPatch), FILE_WRITE),
    route('PUT', '/upload/drive/v3/files', fieldsFirst(FILE, uploadChunk), FILE_WRITE),
    route('PUT', '/upload/drive/v3/files/:id', fieldsFirst(FILE, uploadChunk), FILE_WRITE),

    route('GET', '/drive/v3/files', (ctx) => listFiles(ctx.db, ctx.query)),
    route('POST', '/drive/v3/files', fieldsFirst(FILE, createFile), FILE_WRITE),
    route('GET', '/drive/v3/about', about),

    route('POST', '/drive/v3/drives', fieldsFirst(DRIVE, createDrive), { write: true }),
    route('GET', '/drive/v3/drives', (ctx) =>
      driveReply(
        ctx.query,
        {
          drives: [...ctx.db.drives.values()].map((d) => ({ kind: 'drive#drive', ...d })),
          kind: 'drive#driveList',
        },
        DRIVE_LIST,
        DEFAULTS.driveList,
      ),
    ),
    route(
      'GET',
      '/drive/v3/drives/:id',
      (ctx) => {
        const drive = ctx.db.drives.get(ctx.params.id ?? '')
        if (drive === undefined) return NOT_FOUND
        return driveReply(
          ctx.query,
          { kind: 'drive#drive', id: drive.id, name: drive.name },
          DRIVE,
          DEFAULTS.drive,
        )
      },
      ID,
    ),
    route('PATCH', '/drive/v3/drives/:id', fieldsFirst(DRIVE, patchDrive), ID_WRITE),
    route('DELETE', '/drive/v3/drives/:id', deleteDrive, ID_WRITE),

    // files.generateIds and files.emptyTrash sit at fixed names under /files,
    // so they must be declared before the files/{fileId} routes below, which
    // would otherwise read them as ids and 404.
    // A GET that WRITES: the whole point of generateIds is that the ids it
    // hands out are never handed out again, so it advances the mint counter
    // and the advance has to reach the store like any other.
    route(
      'GET',
      '/drive/v3/files/generateIds',
      fieldsFirst(GENERATED_IDS, (ctx) => {
        const count = Number.parseInt(ctx.query.get('count') ?? String(DEFAULT_GENERATE_COUNT), 10)
        const total = Number.isNaN(count) || count < 1 ? DEFAULT_GENERATE_COUNT : count
        return driveReply(
          ctx.query,
          {
            kind: 'drive#generatedIds',
            space: ctx.query.get('space') ?? 'drive',
            ids: Array.from({ length: total }, () => freshId(ctx.db, 'f')),
          },
          GENERATED_IDS,
          DEFAULTS.generatedIds,
        )
      }),
      FILE_WRITE,
    ),
    route(
      'DELETE',
      '/drive/v3/files/trash',
      (ctx) => {
        // Drive empties the caller's trash: the trashed files they own.
        for (const item of [...ctx.db.files.values()]) {
          if (item.trashed && ctx.db.files.has(item.id) && may(ctx.db, item, 'owner')) {
            deleteTree(ctx.db, item.id)
          }
        }
        return noContent()
      },
      FILE_WRITE,
    ),

    route('GET', '/drive/v3/changes/startPageToken', (ctx) =>
      driveReply(
        ctx.query,
        {
          kind: 'drive#startPageToken',
          startPageToken: String(ctx.db.counters.get('change') ?? 0),
        },
        START_PAGE_TOKEN,
        DEFAULTS.startPageToken,
      ),
    ),
    route('GET', '/drive/v3/changes', (ctx) => listChanges(ctx.db, ctx.query)),
    route('POST', '/drive/v3/files/:id/copy', fieldsFirst(FILE, copyFile), FILE_WRITE),
    route('GET', '/drive/v3/files/:id/export', (ctx) => {
      const item = fileOr404(ctx)
      if (isReply(item)) return item
      return exportFile(ctx.db, item, ctx.query.get('mimeType') ?? '')
    }),
    route('GET', '/drive/v3/files/:id/revisions', (ctx) => {
      const item = fileOr404(ctx)
      if (isReply(item)) return item
      return driveReply(
        ctx.query,
        {
          revisions: item.revisions.map((r) => listedRevision(ctx.db, r)),
          kind: 'drive#revisionList',
        },
        REVISION_LIST,
        DEFAULTS.revisionList,
      )
    }),
    route('GET', '/drive/v3/files/:id/revisions/:revisionId', (ctx) => {
      const item = fileOr404(ctx)
      if (isReply(item)) return item
      const revision = item.revisions.find((r) => r.id === ctx.params.revisionId)
      if (revision === undefined) return NOT_FOUND
      if (ctx.query.get('alt') === 'media') {
        return media(revision.content, header(ctx.headers, 'range'))
      }
      return driveReply(ctx.query, revisionResource(ctx.db, revision), REVISION, DEFAULTS.revision)
    }),
    route(
      'DELETE',
      '/drive/v3/files/:id/revisions/:revisionId',
      (ctx) => {
        const item = fileOr404(ctx)
        if (isReply(item)) return item
        if (!ctx.db.removeRevision(item, ctx.params.revisionId ?? '')) {
          return googleError(404, 'Revision not found.', 'NOT_FOUND')
        }
        return noContent()
      },
      FILE_WRITE,
    ),
    route('GET', '/drive/v3/files/:id/permissions', (ctx) => {
      const item = fileOr404(ctx)
      if (isReply(item)) return item
      return driveReply(
        ctx.query,
        {
          permissions: permissionsOf(ctx.db, item).map(listedPermission),
          kind: 'drive#permissionList',
        },
        PERMISSION_LIST,
        DEFAULTS.permissionList,
      )
    }),
    route(
      'POST',
      '/drive/v3/files/:id/permissions',
      fieldsFirst(PERMISSION, addPermission),
      FILE_WRITE,
    ),
    route('GET', '/drive/v3/files/:id/permissions/:permissionId', (ctx) => {
      const item = fileOr404(ctx)
      if (isReply(item)) return item
      const permission = permissionOf(ctx.db, item, ctx.params.permissionId ?? '')
      if (permission === undefined) return googleError(404, 'Permission not found.', 'NOT_FOUND')
      return driveReply(ctx.query, permission, PERMISSION, DEFAULTS.permission)
    }),
    route(
      'PATCH',
      '/drive/v3/files/:id/permissions/:permissionId',
      fieldsFirst(PERMISSION, (ctx) => {
        const found = findPermission(ctx)
        if (!Array.isArray(found)) return found
        // permissions.update takes only role (and expiration/expose flags a
        // mock has no model for); type is immutable on the live API.
        const role = asStr(asObj(ctx.json()).role)
        const [item, permission] = found
        if (role !== undefined && (role === 'owner' || permission.role === 'owner')) {
          // Only the owner hands ownership on, and the one owner stays one:
          // the old owner becomes a writer, and no one demotes an owner.
          if (!may(ctx.db, item, 'owner') || role !== 'owner') return notAllowed(item.id)
          demoteOwner(ctx.db, item, permission.emailAddress)
        }
        if (role !== undefined) {
          permission.role = role
          ctx.db.markPermissionsChanged(item.id)
        }
        return driveReply(
          ctx.query,
          permissionResource(permission),
          PERMISSION,
          DEFAULTS.permission,
        )
      }),
      FILE_WRITE,
    ),
    route(
      'DELETE',
      '/drive/v3/files/:id/permissions/:permissionId',
      (ctx) => {
        const found = findPermission(ctx)
        if (!Array.isArray(found)) return found
        // An owner's permission goes only by handing ownership on.
        if (found[1].role === 'owner') return notAllowed(found[0].id)
        ctx.db.markPermissionsChanged(found[0].id)
        found[0].permissions = found[0].permissions.filter((p) => p.id !== ctx.params.permissionId)
        return noContent()
      },
      FILE_WRITE,
    ),

    route(
      'GET',
      '/drive/v3/files/:id',
      (ctx) => {
        if (storedParent(ctx.params.id ?? '') === ROOT && !ctx.db.files.has(ROOT)) {
          return driveReply(ctx.query, fileResource(ctx.db, myDrive(ctx.db)), FILE, DEFAULTS.file)
        }
        const item = fileOr404(ctx)
        if (isReply(item)) return item
        if (ctx.query.get('alt') === 'media') {
          if (isEditorMime(item.mimeType))
            return driveError(
              403,
              'Only files with binary content can be downloaded. Use Export with Docs Editors files.',
              'fileNotDownloadable',
              'alt',
            )
          return media(item.content, header(ctx.headers, 'range'))
        }
        return driveReply(ctx.query, fileResource(ctx.db, item), FILE, DEFAULTS.file)
      },
      ID,
    ),
    route('PATCH', '/drive/v3/files/:id', fieldsFirst(FILE, patchFile), ID_FILE_WRITE),
    route(
      'DELETE',
      '/drive/v3/files/:id',
      (ctx) => {
        const item = fileOr404(ctx)
        if (isReply(item)) return item
        deleteTree(ctx.db, item.id)
        return noContent()
      },
      ID_FILE_WRITE,
    ),
  ]
}
