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
import { initialDocTab } from '../docs/body.ts'
import { newSlide } from '../slides/page.ts'
import { newTab } from '../sheets/grid.ts'
import type { GwsState } from '../store/state.ts'
import type { DriveItem, Permission } from '../store/types.ts'
import { DOC_MIME, FOLDER_MIME, FORM_MIME, SHEET_MIME, SLIDE_MIME } from '../wire/mime.ts'
import { audienceOf } from './access.ts'
import { ROOT } from './parents.ts'

function md5(data: Buffer): string {
  return createHash('md5').update(data).digest('hex')
}

// An editor file (Docs, Sheets, Slides, Forms), which Drive stores no bytes of.
export function isEditorMime(mime: string): boolean {
  return mime === DOC_MIME || mime === SHEET_MIME || mime === SLIDE_MIME || mime === FORM_MIME
}

// The id kind a new file is minted under: an editor file's own, whichever
// API makes or copies it, so it takes Drive's editor-file id length.
const KIND_OF_MIME: Readonly<Record<string, string>> = {
  [DOC_MIME]: 'doc',
  [SHEET_MIME]: 'sheet',
  [SLIDE_MIME]: 'pres',
  [FORM_MIME]: 'form',
}

// A minted id no file or shared drive holds yet: an API may have pinned one
// of the same kind without advancing its counter.
export function freshId(st: GwsState, kind: string): string {
  let id = st.nextId(kind)
  while (st.files.has(id) || st.drives.has(id)) id = st.nextId(kind)
  return id
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

export function isWellFormedId(value: string): boolean {
  return !LONE_SURROGATE.test(value)
}

function nextRevisionSuffix(item: DriveItem): string {
  const prefix = `${item.id}-r`
  let max = BigInt(item.revisions.length)
  for (const rev of item.revisions) {
    if (!rev.id.startsWith(prefix)) continue
    const suffix = rev.id.slice(prefix.length)
    if (!/^\d+$/.test(suffix)) continue
    const n = BigInt(suffix)
    if (n > max) max = n
  }
  return (max + 1n).toString()
}

export function pushRevision(st: GwsState, item: DriveItem): void {
  st.appendRevision(item, {
    id: `${item.id}-r${nextRevisionSuffix(item)}`,
    modifiedTime: item.modifiedTime,
    md5Checksum: md5(item.content),
    mimeType: item.mimeType,
    originalFilename: item.originalFilename === '' ? item.name : item.originalFilename,
    content: Buffer.from(item.content),
  })
}

// Creating a Drive file with a google-apps MIME type auto-creates the
// linked Docs/Sheets/Slides resource under the same id, mirroring the real
// coupling between Drive and the editors.
function autoLink(st: GwsState, item: DriveItem): void {
  if (item.mimeType === DOC_MIME && !st.docs.has(item.id)) {
    st.docs.set(item.id, { title: item.name, tabs: [initialDocTab()], revision: 0 })
  } else if (item.mimeType === SHEET_MIME && !st.sheets.has(item.id)) {
    st.sheets.set(item.id, {
      title: item.name,
      tabs: [newTab(0, 'Sheet1')],
      nextSheetId: 1,
      properties: {},
    })
  } else if (item.mimeType === SLIDE_MIME && !st.presentations.has(item.id)) {
    st.presentations.set(item.id, { title: item.name, slides: [newSlide(st)] })
  }
}

function unlinkEntity(st: GwsState, id: string): void {
  st.docs.delete(id)
  st.sheets.delete(id)
  st.presentations.delete(id)
}

export function createDriveItem(
  st: GwsState,
  name: string,
  mimeType: string,
  parents: string[],
  content: Buffer = Buffer.alloc(0),
  id?: string,
): DriveItem {
  // An editor file's version is what Drive settles at a moment after the
  // create, its first content written (4, a form 5); a file with bytes keeps
  // the name they arrived under.
  const editor = isEditorMime(mimeType)
  const blob = !editor && mimeType !== FOLDER_MIME
  const item: DriveItem = {
    id: id ?? freshId(st, KIND_OF_MIME[mimeType] ?? 'f'),
    name,
    mimeType,
    parents: parents.length > 0 ? parents : [ROOT],
    trashed: false,
    starred: false,
    createdTime: st.now(),
    modifiedTime: '',
    version: mimeType === FORM_MIME ? 5 : editor ? 4 : 1,
    description: '',
    originalFilename: blob ? name : '',
    content,
    revisions: [],
    permissions:
      st.viewer === undefined
        ? []
        : [{ id: st.nextId('perm'), role: 'owner', type: 'user', emailAddress: st.viewer }],
  }
  item.modifiedTime = item.createdTime
  const parentDrive = st.files.get(item.parents[0] ?? '')?.driveId
  if (parentDrive !== undefined) item.driveId = parentDrive
  st.putFile(item)
  if (blob) pushRevision(st, item)
  st.noteChange(item.id)
  autoLink(st, item)
  return item
}

export function deleteTree(st: GwsState, id: string): void {
  // Each file's readers are judged before any file goes, while the folders
  // that share it with them are still there.
  const doomed = new Map<string, Permission[] | undefined>()
  const pending = [id]
  while (pending.length > 0) {
    const current = pending.pop() as string
    if (doomed.has(current)) continue
    const item = st.files.get(current)
    doomed.set(current, item === undefined ? undefined : audienceOf(st, item))
    for (const child of st.childrenInFileOrder(current)) pending.push(child.id)
  }
  for (const [current, audience] of doomed) {
    st.removeFile(current)
    st.noteChange(current, audience)
    unlinkEntity(st, current)
  }
}

export function touchNative(st: GwsState, id: string): void {
  const file = st.files.get(id)
  if (file === undefined) return
  file.modifiedTime = st.now()
  file.version += 1
  st.noteChange(id)
}
