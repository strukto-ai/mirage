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

import { createHash } from 'node:crypto'
import type { JsonValue, Reply } from '../../../engine/index.ts'
import { nameOf } from '../store/state.ts'
import { audienceOf, may } from './access.ts'
import type { GwsState } from '../store/state.ts'
import type { DriveItem, Permission, Revision } from '../store/types.ts'
import { FieldsError, checkFields, ordered, parseFields, selectFields } from '../wire/fields.ts'
import type { Schema, Selection } from '../wire/fields.ts'
import type { JsonObj } from '../wire/json.ts'
import { DOC_MIME, FOLDER_MIME, FORM_MIME, SHEET_MIME, SLIDE_MIME } from '../wire/mime.ts'
import { driveError, ok } from '../wire/reply.ts'
import { reportedParent } from './parents.ts'
import { isObj } from '../wire/json.ts'

// Each Drive resource as live Drive renders it, every field `fields=*` returns
// with the values a file, a folder or an editor file carries, so a selection
// keeps what the live API would; and what a request that names no `fields`
// gets. A single resource lists its fields in one order (files.get), a list's
// members in another (files.list, changes.list), both as the live API does.

// The owner as Drive names a user: the permission id its owner permission
// carries, and the account id an editor link for an Office file names.
export const PERMISSION_ID = '10000000000000000001'
const OUID = '100000000000000000001'
const PHOTO = 'https://lh3.googleusercontent.com/a/default-user=s64'

const FILE_ORDER = [
  'kind',
  'id',
  'name',
  'mimeType',
  'description',
  'starred',
  'trashed',
  'explicitlyTrashed',
  'parents',
  'spaces',
  'version',
  'webContentLink',
  'webViewLink',
  'iconLink',
  'hasThumbnail',
  'thumbnailLink',
  'thumbnailVersion',
  'viewedByMe',
  'viewedByMeTime',
  'createdTime',
  'modifiedTime',
  'modifiedByMeTime',
  'modifiedByMe',
  'owners',
  'driveId',
  'lastModifyingUser',
  'shared',
  'ownedByMe',
  'downloadRestrictions',
  'capabilities',
  'viewersCanCopyContent',
  'copyRequiresWriterPermission',
  'writersCanShare',
  'permissions',
  'permissionIds',
  'folderColorRgb',
  'originalFilename',
  'fullFileExtension',
  'fileExtension',
  'md5Checksum',
  'sha1Checksum',
  'sha256Checksum',
  'size',
  'quotaBytesUsed',
  'headRevisionId',
  'isAppAuthorized',
  'exportLinks',
  'clientEncryptionDetails',
  'linkShareMetadata',
  'inheritedPermissionsDisabled',
]
const LIST_FILE_ORDER = [
  'kind',
  'driveId',
  'fileExtension',
  'copyRequiresWriterPermission',
  'md5Checksum',
  'contentHints',
  'writersCanShare',
  'viewedByMe',
  'mimeType',
  'exportLinks',
  'parents',
  'thumbnailLink',
  'iconLink',
  'shared',
  'lastModifyingUser',
  'owners',
  'headRevisionId',
  'sharingUser',
  'webViewLink',
  'webContentLink',
  'size',
  'viewersCanCopyContent',
  'permissions',
  'hasThumbnail',
  'spaces',
  'folderColorRgb',
  'id',
  'name',
  'description',
  'starred',
  'trashed',
  'explicitlyTrashed',
  'createdTime',
  'modifiedTime',
  'modifiedByMeTime',
  'viewedByMeTime',
  'sharedWithMeTime',
  'quotaBytesUsed',
  'version',
  'originalFilename',
  'ownedByMe',
  'fullFileExtension',
  'properties',
  'appProperties',
  'isAppAuthorized',
  'teamDriveId',
  'capabilities',
  'hasAugmentedPermissions',
  'trashingUser',
  'thumbnailVersion',
  'trashedTime',
  'modifiedByMe',
  'permissionIds',
  'imageMediaMetadata',
  'videoMediaMetadata',
  'shortcutDetails',
  'contentRestrictions',
  'resourceKey',
  'linkShareMetadata',
  'labelInfo',
  'sha1Checksum',
  'sha256Checksum',
  'inheritedPermissionsDisabled',
  'downloadRestrictions',
  'clientEncryptionDetails',
]
const LIST_USER_ORDER = ['displayName', 'kind', 'me', 'permissionId', 'emailAddress', 'photoLink']
const LIST_PERMISSION_ORDER = [
  'id',
  'displayName',
  'type',
  'kind',
  'permissionDetails',
  'photoLink',
  'emailAddress',
  'domain',
  'role',
  'deleted',
  'pendingOwner',
]
const LIST_DECRYPTION_ORDER = [
  'wrappedKey',
  'kaclsId',
  'aes256GcmChunkSize',
  'keyFormat',
  'encryptionResourceKeyHash',
]
const LIST_REVISION_ORDER = [
  'lastModifyingUser',
  'kind',
  'id',
  'mimeType',
  'modifiedTime',
  'keepForever',
  'published',
  'originalFilename',
  'md5Checksum',
  'size',
]

// The capabilities of an owner's file and folder, single order, as live Drive
// answers for each; an editor file has a file's.
const FILE_CAPABILITIES: Readonly<Record<string, boolean>> = {
  canAcceptOwnership: false,
  canAccessViaGenAi: true,
  canAddChildren: false,
  canAddMyDriveParent: false,
  canChangeCopyRequiresWriterPermission: true,
  canChangeItemDownloadRestriction: true,
  canChangeSecurityUpdateEnabled: false,
  canChangeViewersCanCopyContent: true,
  canComment: true,
  canCopy: true,
  canDelete: true,
  canDisableInheritedPermissions: false,
  canDownload: true,
  canEdit: true,
  canEnableInheritedPermissions: true,
  canListChildren: false,
  canModifyContent: true,
  canModifyContentRestriction: true,
  canModifyEditorContentRestriction: true,
  canModifyOwnerContentRestriction: true,
  canModifyLabels: false,
  canMoveChildrenWithinDrive: false,
  canMoveItemIntoTeamDrive: true,
  canMoveItemOutOfDrive: true,
  canMoveItemWithinDrive: true,
  canReadLabels: false,
  canReadRevisions: true,
  canRemoveChildren: false,
  canRemoveContentRestriction: false,
  canRemoveMyDriveParent: true,
  canRename: true,
  canShare: true,
  canTrash: true,
  canUntrash: true,
  canStartApproval: false,
}
// The role each capability takes on top of reading the item, matching what the
// routes allow: the owner's alone trash, delete and set how the item is
// shared; a writer's change it. One not named takes reading alone.
const CAPABILITY_ROLE: Readonly<Record<string, string>> = {
  canComment: 'commenter',
  canAddChildren: 'writer',
  canEdit: 'writer',
  canModifyContent: 'writer',
  canModifyContentRestriction: 'writer',
  canModifyEditorContentRestriction: 'writer',
  canMoveChildrenWithinDrive: 'writer',
  canMoveItemWithinDrive: 'writer',
  canReadRevisions: 'writer',
  canRemoveChildren: 'writer',
  canRename: 'writer',
  canShare: 'writer',
  canChangeCopyRequiresWriterPermission: 'owner',
  canChangeItemDownloadRestriction: 'owner',
  canChangeViewersCanCopyContent: 'owner',
  canDelete: 'owner',
  canDisableInheritedPermissions: 'owner',
  canEnableInheritedPermissions: 'owner',
  canModifyOwnerContentRestriction: 'owner',
  canMoveItemIntoTeamDrive: 'owner',
  canMoveItemOutOfDrive: 'owner',
  canRemoveMyDriveParent: 'owner',
  canTrash: 'owner',
  canUntrash: 'owner',
}
const FOLDER_CAPABILITIES: Readonly<Record<string, boolean>> = {
  ...FILE_CAPABILITIES,
  canAddChildren: true,
  canChangeCopyRequiresWriterPermission: false,
  canChangeItemDownloadRestriction: false,
  canChangeViewersCanCopyContent: false,
  canCopy: false,
  canDisableInheritedPermissions: true,
  canListChildren: true,
  canModifyContentRestriction: false,
  canModifyEditorContentRestriction: false,
  canModifyOwnerContentRestriction: false,
  canMoveChildrenWithinDrive: true,
  canReadRevisions: false,
  canRemoveChildren: true,
}
const LIST_CAPABILITY_ORDER = [
  'canChangeViewersCanCopyContent',
  'canEdit',
  'canCopy',
  'canComment',
  'canAddChildren',
  'canDelete',
  'canDownload',
  'canListChildren',
  'canRemoveChildren',
  'canRename',
  'canTrash',
  'canReadRevisions',
  'canChangeCopyRequiresWriterPermission',
  'canMoveItemIntoTeamDrive',
  'canUntrash',
  'canModifyContent',
  'canMoveItemOutOfDrive',
  'canAddMyDriveParent',
  'canRemoveMyDriveParent',
  'canMoveItemWithinDrive',
  'canShare',
  'canMoveChildrenWithinDrive',
  'canModifyContentRestriction',
  'canChangeSecurityUpdateEnabled',
  'canAcceptOwnership',
  'canReadLabels',
  'canModifyLabels',
  'canModifyEditorContentRestriction',
  'canModifyOwnerContentRestriction',
  'canRemoveContentRestriction',
  'canDisableInheritedPermissions',
  'canEnableInheritedPermissions',
  'canChangeItemDownloadRestriction',
  'canStartApproval',
  'canAccessViaGenAi',
]

// What each editor type exports to, in the order live Drive lists them.
const EXPORTS: Readonly<Record<string, readonly [string, string, string][]>> = {
  [DOC_MIME]: [
    ['application/rtf', 'documents', 'rtf'],
    ['application/vnd.oasis.opendocument.text', 'documents', 'odt'],
    ['text/html', 'documents', 'html'],
    ['application/pdf', 'documents', 'pdf'],
    ['text/x-markdown', 'documents', 'markdown'],
    ['text/markdown', 'documents', 'markdown'],
    ['application/epub+zip', 'documents', 'epub'],
    ['application/zip', 'documents', 'zip'],
    [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'documents',
      'docx',
    ],
    ['text/plain', 'documents', 'txt'],
  ],
  [SHEET_MIME]: [
    ['application/x-vnd.oasis.opendocument.spreadsheet', 'spreadsheets', 'ods'],
    ['text/tab-separated-values', 'spreadsheets', 'tsv'],
    ['application/pdf', 'spreadsheets', 'pdf'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'spreadsheets', 'xlsx'],
    ['text/csv', 'spreadsheets', 'csv'],
    ['application/zip', 'spreadsheets', 'zip'],
    ['application/vnd.oasis.opendocument.spreadsheet', 'spreadsheets', 'ods'],
  ],
  [SLIDE_MIME]: [
    ['application/vnd.oasis.opendocument.presentation', 'presentations', 'odp'],
    ['application/pdf', 'presentations', 'pdf'],
    [
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'presentations',
      'pptx',
    ],
    ['text/plain', 'presentations', 'txt'],
  ],
}

/** Whether live Drive exports an editor's file to a type. */
export const exportsTo = (mimeType: string, type: string): boolean =>
  EXPORTS[mimeType]?.some(([one]) => one === type) === true

function exportLink(id: string, kind: string, format: string): string {
  return kind === 'spreadsheets'
    ? `https://docs.google.com/spreadsheets/export?id=${id}&exportFormat=${format}`
    : `https://docs.google.com/feeds/download/${kind}/${kind === 'documents' ? 'export/' : ''}Export?id=${id}&exportFormat=${format}`
}

// The editor each editor type opens in, by its path on docs.google.com, and
// the uploaded types Drive opens in one too (an Office file, and Markdown in
// Docs), whose link names the owner and asks for Office editing.
const EDITORS: Readonly<Record<string, string>> = {
  [DOC_MIME]: 'document',
  [SHEET_MIME]: 'spreadsheets',
  [SLIDE_MIME]: 'presentation',
  [FORM_MIME]: 'forms',
}
const OFFICE_EDITORS: Readonly<Record<string, string>> = {
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'text/markdown': 'document',
  'application/vnd.ms-excel': 'spreadsheets',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'spreadsheets',
  'application/vnd.ms-powerpoint': 'presentation',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'presentation',
}

/** The link Drive hands out for opening an item in a browser. */
function webViewLink(item: DriveItem): string {
  if (item.mimeType === FOLDER_MIME) return `https://drive.google.com/drive/folders/${item.id}`
  const editor = EDITORS[item.mimeType]
  if (editor !== undefined)
    return `https://docs.google.com/${editor}/d/${item.id}/edit?usp=drivesdk`
  const office = OFFICE_EDITORS[item.mimeType]
  if (office !== undefined) {
    return `https://docs.google.com/${office}/d/${item.id}/edit?usp=drivesdk&ouid=${OUID}&rtpof=true&sd=true`
  }
  return `https://drive.google.com/file/d/${item.id}/view?usp=drivesdk`
}

// The type Drive gives an upload named by its extension when nothing more
// specific names one, as live Drive answers an octet-stream upload; an
// extension it has no type for stays octet-stream.
const UPLOAD_TYPES: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  js: 'text/javascript',
  ts: 'text/texmacs',
  py: 'text/x-python',
  sh: 'text/x-sh',
  css: 'text/css',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  zip: 'application/zip',
  tar: 'application/x-tar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  wav: 'audio/x-wav',
  mov: 'video/quicktime',
  eml: 'message/rfc822',
  ics: 'text/calendar',
}
const OCTET = 'application/octet-stream'

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

/**
 * The type a new upload takes: what its metadata names, else its media's own
 * type, else the type its name's extension carries; octet-stream names
 * nothing, as Drive reads it.
 */
export function uploadType(
  named: string | undefined,
  media: string | undefined,
  name: string,
): string {
  if (named !== undefined) return named
  if (media !== undefined && media !== '' && media !== OCTET) return media
  return UPLOAD_TYPES[extensionOf(name)] ?? OCTET
}

/** The type a file takes when new content arrives: the media's, unless it names none. */
export function updatedType(current: string, media: string | undefined): string {
  return media === undefined || media === '' || media === OCTET ? current : media
}

/** The account, as a user resource in single-resource order. */
export function driveUser(st: GwsState): JsonObj {
  const { displayName, emailAddress } = st.account()
  return {
    kind: 'drive#user',
    displayName,
    photoLink: PHOTO,
    me: true,
    permissionId: PERMISSION_ID,
    emailAddress,
  }
}

/** Who owns an item: its stored owner, else the world's own account. */
function ownerOf(st: GwsState, item: DriveItem): string {
  const stored = item.permissions.find((p) => p.role === 'owner')?.emailAddress
  return stored ?? st.defaultAccount().emailAddress
}

/** The address of the colleague an item belongs to, undefined for the account's own. */
export function colleague(st: GwsState, item: DriveItem): string | undefined {
  const owner = ownerOf(st, item)
  return owner === st.account().emailAddress ? undefined : owner
}

/** Someone other than the account, as a user resource. */
function otherUser(st: GwsState, address: string): JsonObj {
  const { permissionId: _id, photoLink: _photo, ...rest } = driveUser(st)
  return { ...rest, displayName: nameOf(address), emailAddress: address, me: false }
}

/** The account's own permission on an item it owns, single-resource order,
 * under the id it is stored with, if it is. */
function ownerPermission(st: GwsState, id = PERMISSION_ID): JsonObj {
  const user = driveUser(st)
  return {
    kind: 'drive#permission',
    id,
    type: 'user',
    emailAddress: user.emailAddress as string,
    role: 'owner',
    displayName: user.displayName as string,
    photoLink: PHOTO,
    permissionDetails: [
      { permissionType: 'file', role: 'writer', inherited: true },
      { permissionType: 'file', role: 'owner', inherited: false },
    ],
    deleted: false,
    pendingOwner: false,
  }
}

/** A permission granted on an item, single-resource order. */
export function permissionResource(p: Permission): JsonObj {
  return {
    kind: 'drive#permission',
    id: p.id,
    type: p.type,
    ...(p.emailAddress === undefined ? {} : { emailAddress: p.emailAddress }),
    ...(p.domain === undefined ? {} : { domain: p.domain }),
    role: p.role,
    permissionDetails: [{ permissionType: 'file', role: p.role, inherited: false }],
    deleted: false,
    pendingOwner: false,
  }
}

/** Every permission on an item, the owner's first, single-resource order. */
export function permissionsOf(st: GwsState, item: DriveItem): JsonObj[] {
  if (item.driveId !== undefined || colleague(st, item) !== undefined) {
    return item.permissions.map(permissionResource)
  }
  const granted = item.permissions.filter((p) => p.role !== 'owner')
  const stored = item.permissions.find((p) => p.role === 'owner')
  return [ownerPermission(st, stored?.id), ...granted.map(permissionResource)]
}

/** The permission `id` on an item, or undefined. */
export function permissionOf(st: GwsState, item: DriveItem, id: string): JsonObj | undefined {
  return permissionsOf(st, item).find((one) => one.id === id)
}

function digest(algorithm: string, data: Buffer): string {
  return createHash(algorithm).update(data).digest('hex')
}

// `tar.gz` and its kin are one extension to Drive; anything else is the last.
function fullExtension(name: string): string {
  const parts = name.split('.')
  if (parts.length < 2 || parts[0] === '') return ''
  const last = (parts[parts.length - 1] ?? '').toLowerCase()
  const before = (parts[parts.length - 2] ?? '').toLowerCase()
  return parts.length > 2 && before === 'tar' ? `tar.${last}` : last
}

/** The quota an item reports: its bytes, an editor file's settled size, or
 * nothing for a folder. */
export function quotaBytes(item: DriveItem): number {
  if (item.mimeType === FOLDER_MIME) return 0
  if (EDITORS[item.mimeType] === undefined) return item.content.length
  return item.mimeType === SLIDE_MIME ? 3664 : 1024
}

/** Every field of an item `fields=*` returns, in single-resource order. */
export function fileResource(st: GwsState, item: DriveItem): JsonObj {
  const folder = item.mimeType === FOLDER_MIME
  const editor = EDITORS[item.mimeType] !== undefined
  const blob = !folder && !editor
  const shared = item.driveId !== undefined
  const user = driveUser(st)
  const owner = colleague(st, item)
  const changer = item.modifiedBy ?? (user.emailAddress as string)
  const mine = changer === user.emailAddress
  const out: JsonObj = {
    kind: 'drive#file',
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    ...(item.description === '' ? {} : { description: item.description }),
    starred: item.starred,
    trashed: item.trashed,
    explicitlyTrashed: item.trashed,
    // A root (My Drive, a shared drive's) has no parents field at all.
    ...(item.parents.length > 0 ? { parents: item.parents.map(reportedParent) } : {}),
    spaces: ['drive'],
    version: String(item.version),
  }
  if (blob) out.webContentLink = `https://drive.google.com/uc?id=${item.id}&export=download`
  out.webViewLink = webViewLink(item)
  out.iconLink = `https://drive-thirdparty.googleusercontent.com/16/type/${item.mimeType}`
  out.hasThumbnail = false
  out.thumbnailVersion = '0'
  out.viewedByMe = editor
  if (editor) out.viewedByMeTime = item.createdTime
  out.createdTime = item.createdTime
  out.modifiedTime = item.modifiedTime
  if (mine) out.modifiedByMeTime = item.modifiedTime
  out.modifiedByMe = mine
  if (shared) out.driveId = item.driveId as string
  else if (owner === undefined) out.owners = [user]
  else out.owners = [otherUser(st, owner)]
  out.lastModifyingUser = mine ? { ...user } : otherUser(st, changer)
  // Drive leaves `shared` out for an item in a shared drive.
  // Shared once anyone but its owner reaches it, on it or on a folder above.
  if (!shared) {
    const own = ownerOf(st, item)
    const reached = audienceOf(st, item) ?? []
    out.shared =
      owner !== undefined || reached.some((p) => p.role !== 'owner' || p.emailAddress !== own)
  }
  if (!shared) out.ownedByMe = owner === undefined
  out.downloadRestrictions = {
    itemDownloadRestriction: { restrictedForReaders: false, restrictedForWriters: false },
    effectiveDownloadRestrictionWithContext: {
      restrictedForReaders: false,
      restrictedForWriters: false,
    },
  }
  out.capabilities = Object.fromEntries(
    Object.entries(folder ? FOLDER_CAPABILITIES : FILE_CAPABILITIES).map(([name, can]) => [
      name,
      can && may(st, item, CAPABILITY_ROLE[name] ?? 'reader'),
    ]),
  )
  out.viewersCanCopyContent = true
  out.copyRequiresWriterPermission = false
  out.writersCanShare = true
  const permissions = permissionsOf(st, item)
  if (!shared) out.permissions = permissions
  out.permissionIds = permissions.map((one) => one.id as string)
  if (folder) out.folderColorRgb = '#8f8f8f'
  if (blob) {
    out.originalFilename = item.originalFilename === '' ? item.name : item.originalFilename
    const full = fullExtension(item.name)
    if (full !== '') {
      out.fullFileExtension = full
      out.fileExtension = full.slice(full.lastIndexOf('.') + 1)
    }
    out.md5Checksum = digest('md5', item.content)
    out.sha1Checksum = digest('sha1', item.content)
    out.sha256Checksum = digest('sha256', item.content)
    out.size = String(item.content.length)
    out.quotaBytesUsed = String(quotaBytes(item))
    const head = item.revisions[item.revisions.length - 1]
    if (head !== undefined) out.headRevisionId = head.id
  } else if (editor) {
    // What reads see once Drive has settled, a moment after the create.
    out.size = String(quotaBytes(item))
    out.quotaBytesUsed = String(quotaBytes(item))
  } else {
    out.quotaBytesUsed = String(quotaBytes(item))
  }
  out.isAppAuthorized = true
  const exports = EXPORTS[item.mimeType]
  if (exports !== undefined) {
    out.exportLinks = Object.fromEntries(
      exports.map(([mime, kind, format]) => [mime, exportLink(item.id, kind, format)]),
    )
  }
  out.clientEncryptionDetails = {
    decryptionMetadata: blob
      ? {
          wrappedKey: '',
          kaclsId: '0',
          kaclsName: '',
          aes256GcmChunkSize: 'unset',
          jwt: '',
          keyFormat: 'unsetKeyFormat',
          encryptionResourceKeyHash: '',
        }
      : {},
  }
  out.linkShareMetadata = { securityUpdateEligible: false, securityUpdateEnabled: true }
  out.inheritedPermissionsDisabled = false
  return ordered(out, FILE_ORDER)
}

function listUser(user: JsonValue | undefined): JsonValue {
  return isObj(user) ? ordered(user, LIST_USER_ORDER) : (user ?? null)
}

/** An item as a list (files.list, changes.list) renders its members. */
export function listedFile(st: GwsState, item: DriveItem): JsonObj {
  const full = fileResource(st, item)
  if (Array.isArray(full.owners)) full.owners = full.owners.map(listUser)
  full.lastModifyingUser = listUser(full.lastModifyingUser)
  if (Array.isArray(full.permissions)) {
    full.permissions = full.permissions.map((one) => {
      const { permissionDetails: _details, ...rest } = one as JsonObj
      return ordered(rest, LIST_PERMISSION_ORDER)
    })
  }
  full.capabilities = ordered(full.capabilities as JsonObj, LIST_CAPABILITY_ORDER)
  // A list leaves out the empty jwt and kaclsName a single read writes.
  const meta = (full.clientEncryptionDetails as JsonObj).decryptionMetadata as JsonObj
  if ('jwt' in meta) {
    const { jwt: _jwt, kaclsName: _name, ...rest } = meta
    full.clientEncryptionDetails = { decryptionMetadata: ordered(rest, LIST_DECRYPTION_ORDER) }
  }
  return ordered(full, LIST_FILE_ORDER)
}

/** A permission as permissions.list renders its members. */
export function listedPermission(p: JsonObj): JsonObj {
  return ordered(p, LIST_PERMISSION_ORDER)
}

/** A revision, single-resource order, with the type and filename its
 * content arrived under. */
export function revisionResource(st: GwsState, r: Revision): JsonObj {
  return {
    kind: 'drive#revision',
    id: r.id,
    mimeType: r.mimeType,
    modifiedTime: r.modifiedTime,
    keepForever: false,
    published: false,
    lastModifyingUser: driveUser(st),
    originalFilename: r.originalFilename,
    md5Checksum: r.md5Checksum,
    size: String(r.content.length),
  }
}

/** A revision as revisions.list renders its members. */
export function listedRevision(st: GwsState, r: Revision): JsonObj {
  const full = revisionResource(st, r)
  full.lastModifyingUser = listUser(full.lastModifyingUser)
  return ordered(full, LIST_REVISION_ORDER)
}

// What a request naming no `fields` gets of each resource, as live Drive
// answers one.
export const DEFAULTS = {
  file: 'kind,id,name,mimeType',
  fileList: 'files(kind,id,name,mimeType),kind,nextPageToken,incompleteSearch',
  changeList:
    'changes(file(kind,id,name,mimeType),kind,type,changeType,time,removed,fileId,driveId,' +
    'drive(kind,id,name)),kind,nextPageToken,newStartPageToken',
  revision: 'kind,id,mimeType,modifiedTime',
  revisionList: 'revisions(kind,id,mimeType,modifiedTime),kind,nextPageToken',
  permission: 'kind,id,type,role',
  permissionList: 'permissions(id,type,kind,role),kind,nextPageToken',
  drive: 'kind,id,name',
  driveList: 'drives(kind,id,name),kind,nextPageToken',
  startPageToken: 'kind,startPageToken',
  generatedIds: 'kind,space,ids',
} as const

/**
 * Answers `body` as Drive answers a resource of `schema`: what the request's
 * `fields` selects, after checking each field is one the resource has, or
 * what `defaults` names when it gives none. With `defaults` null the method
 * requires `fields`, as about.get does.
 */
/** The selection a request's `fields` makes, or the 400 Drive answers it
 * with: a field the resource lacks, or none for a method that needs one. */
export function selectionOf(
  query: URLSearchParams,
  schema: Schema,
  defaults: string | null,
): Selection | Reply {
  const raw = query.get('fields')
  if (raw === null) {
    if (defaults !== null) return parseFields(defaults)
    return driveError(
      400,
      "The 'fields' parameter is required for this method.",
      'required',
      'fields',
    )
  }
  try {
    const sel = parseFields(raw)
    checkFields(sel, schema)
    return sel
  } catch (err: unknown) {
    if (!(err instanceof FieldsError)) throw err
    return driveError(400, err.message, 'invalidParameter', 'fields')
  }
}

export function driveReply(
  query: URLSearchParams,
  body: JsonObj,
  schema: Schema,
  defaults: string | null,
): Reply {
  const sel = selectionOf(query, schema, defaults)
  return sel instanceof Map ? ok(selectFields(body, sel)) : sel
}
