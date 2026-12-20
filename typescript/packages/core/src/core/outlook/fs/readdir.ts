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

import type { OutlookAccessor } from '../../../accessor/outlook.ts'
import { ContentType, DirListing, FileStat, FileType } from '../../../types.ts'
import { globSpan, hasGlobSpan } from '../../../utils/glob_walk.ts'
import {
  NAME_MAX_BYTES,
  byteLength,
  pathSafeName,
  sanitizeLabel,
  truncateBytes,
} from '../../../utils/sanitize.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import { makeReaddir, type Listed } from '../../hierarchy/fs/readdir.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import { entryStat } from '../../hierarchy/fs/stat.ts'
import { folderRows, listFolders } from '../folders.ts'
import {
  FILE_ATTACHMENT,
  listAttachments,
  listMessages,
  receivedAt,
  receivedDay,
  render,
  type OutlookMessage,
} from '../messages.ts'
import { detectScope } from '../scope.ts'

const TITLE_MAX = 80
export const MSG_SUFFIX = '.outlook.json'

const ATTACHMENT = entryStat('attachment_id')

/** Name a message file, its subject cut to what the id and suffix leave of NAME_MAX. */
export function messageFilename(subject: string, messageId: string): string {
  const fixed = 2 + byteLength(messageId) + MSG_SUFFIX.length
  const trimmed = sanitizeLabel(subject, {
    fallback: 'No_Subject',
    maxLen: TITLE_MAX,
    maxBytes: NAME_MAX_BYTES - fixed,
  })
  return `${trimmed}__${messageId}${MSG_SUFFIX}`
}

export function attachmentDirName(subject: string, messageId: string): string {
  return messageFilename(subject, messageId).slice(0, -MSG_SUFFIX.length)
}

/**
 * `name` with `__<position>` `times` over before its extension, its stem cut
 * to what the rest leaves of NAME_MAX. Mirrors Python's `_numbered`.
 */
function numbered(name: string, position: number, times: number): string {
  const dot = name.lastIndexOf('.')
  let stem = dot > 0 ? name.slice(0, dot) : name
  let tail = dot > 0 ? name.slice(dot) : ''
  const suffix = `__${String(position)}`.repeat(times)
  if (tail === '' || byteLength(suffix + tail) >= NAME_MAX_BYTES) {
    stem = name
    tail = ''
  }
  const room = Math.max(NAME_MAX_BYTES - byteLength(suffix + tail), 0)
  return `${truncateBytes(stem, room)}${suffix}${tail}`
}

/**
 * A message's file attachments as listed rows, named as Outlook names them; a
 * name already taken takes the attachment's position, again until the name is
 * free, its stem cut to keep the name within NAME_MAX. Graph's attachment
 * `size` counts the attachment item, not its content,
 * so a row carries no size. A row is dated `received`, when its message was
 * received, as the message's own row is.
 */
export function attachmentRows(
  attachments: readonly Record<string, unknown>[],
  received: string | null = null,
): FileStat[] {
  const rows: FileStat[] = []
  const taken = new Set<string>()
  attachments.forEach((att, index) => {
    if (att['@odata.type'] !== FILE_ATTACHMENT) return
    const raw = att.name
    const base = pathSafeName(typeof raw === 'string' ? raw : '')
    let name = base
    for (let times = 1; taken.has(name); times++) name = numbered(base, index + 1, times)
    taken.add(name)
    rows.push(ATTACHMENT(name, String(att.id), { modified: received }))
  })
  return rows
}

/**
 * One day directory's children, plus its attachment-dir seeds. With
 * `keepText` each message's row keeps its rendered text, lowercased, for grep
 * (a `walkLimit` of 0 or more).
 */
function dayChildren(
  messages: readonly OutlookMessage[],
  keepText: boolean,
): { children: FileStat[]; seeds: Map<string, FileStat[]> } {
  const children: FileStat[] = []
  const seeds = new Map<string, FileStat[]>()
  for (const message of messages) {
    const messageId = String(message.id)
    const subject =
      typeof message.subject === 'string' && message.subject !== '' ? message.subject : 'No Subject'
    const received = receivedAt(message)
    const rendered = render(message)
    children.push(
      new FileStat({
        name: messageFilename(subject, messageId),
        type: FileType.FILE,
        content: ContentType.JSON,
        size: rendered.byteLength,
        modified: received,
        extra: {
          message_id: messageId,
          ...(keepText ? { text: new TextDecoder().decode(rendered).toLowerCase() } : {}),
        },
      }),
    )
    const attachments = Array.isArray(message.attachments)
      ? (message.attachments as Record<string, unknown>[])
      : []
    const rows = attachmentRows(attachments, received)
    if (rows.length > 0) {
      const attDir = attachmentDirName(subject, messageId)
      children.push(
        new FileStat({
          name: attDir,
          type: FileType.DIRECTORY,
          modified: received,
          extra: { message_id: messageId, received },
        }),
      )
      seeds.set(attDir, rows)
    }
  }
  return { children, seeds }
}

function byDay(messages: readonly OutlookMessage[]): Map<string, OutlookMessage[]> {
  const groups = new Map<string, OutlookMessage[]>()
  for (const message of messages) {
    const day = receivedDay(message)
    const bucket = groups.get(day)
    if (bucket === undefined) groups.set(day, [message])
    else bucket.push(message)
  }
  return groups
}

/**
 * The one-day span a `yyyy-mm-dd` names, null for one that names no day or
 * whose next day is past year 9999, as Python's `date` refuses both.
 */
export function daySpan(day: string): [string, string] | null {
  const fields = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (fields === null) return null
  const year = Number(fields[1])
  if (year < 1) return null
  const at = new Date(0)
  at.setUTCFullYear(year, Number(fields[2]) - 1, Number(fields[3]))
  if (at.toISOString().slice(0, 10) !== day) return null
  at.setUTCDate(at.getUTCDate() + 1)
  if (at.getUTCFullYear() > 9999) return null
  return [day, at.toISOString().slice(0, 10)]
}

async function listRoot(accessor: OutlookAccessor, _match: ScopeMatch): Promise<Listed | null> {
  return folderRows(await listFolders(accessor), false)
}

async function listFolder(
  accessor: OutlookAccessor,
  match: ScopeMatch,
  own: FileStat,
): Promise<Listed> {
  // The bare listing is a window, the most recent maxMessages, so the day
  // dirs it mints are whichever days those fell on; a glob pushes its span
  // into the query instead, the only way to an older day. The oldest day of
  // a full window may hold more than the window reached, so it is listed but
  // not seeded.
  const folderId = String(own.extra.folder_id)
  const entries: FileStat[] = []
  const childFolders = own.extra.child_folders
  if (typeof childFolders === 'number' && childFolders > 0) {
    entries.push(...folderRows(await listFolders(accessor, folderId), true))
  }
  const span = globSpan(match.pattern)
  const limit = accessor.config.maxMessages
  const messages = await listMessages(accessor, folderId, limit, span)
  const groups = byDay(messages)
  const days = [...groups.keys()].sort(compareCodePoints).reverse()
  const full = messages.length >= limit
  const seeds = new Map<string, FileStat[]>()
  for (const day of days) {
    entries.push(
      new FileStat({ name: day, type: FileType.DIRECTORY, extra: { folder_id: folderId } }),
    )
    if (full && day === days[days.length - 1]) continue
    const { children, seeds: attSeeds } = dayChildren(groups.get(day) ?? [], accessor.capped())
    seeds.set(day, children)
    for (const [attDir, rows] of attSeeds) seeds.set(`${day}/${attDir}`, rows)
  }
  return new DirListing({ entries, seeds, partial: span !== null, window: true })
}

async function listDay(
  accessor: OutlookAccessor,
  match: ScopeMatch,
  own: FileStat,
): Promise<Listed> {
  // The day's row carries its folder: one the folder's recent window minted,
  // or one stat makes for any well-formed day under a real folder, since a
  // date filter answers for any day.
  const day = match.slots.day ?? ''
  const span = daySpan(day)
  if (span === null) return []
  const messages = await listMessages(
    accessor,
    String(own.extra.folder_id),
    accessor.config.maxMessages,
    span,
  )
  const { children, seeds } = dayChildren(
    messages.filter((m) => receivedDay(m) === day),
    accessor.capped(),
  )
  return new DirListing({ entries: children, seeds, window: true })
}

async function listAttachmentDir(
  accessor: OutlookAccessor,
  _match: ScopeMatch,
  own: FileStat,
): Promise<Listed> {
  const received = own.extra.received
  return attachmentRows(
    await listAttachments(accessor, String(own.extra.message_id)),
    typeof received === 'string' ? received : null,
  )
}

export const readdir = makeReaddir<OutlookAccessor>(detectScope, {
  listers: { root: listRoot },
  entryListers: {
    folder: listFolder,
    day: listDay,
    attachment_dir: listAttachmentDir,
  },
  patternKinds: { folder: hasGlobSpan },
})
