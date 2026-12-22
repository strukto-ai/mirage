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

import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { BYTES, all, bytes, exec, one, transaction } from '../../engine/index.ts'
import type { ChannelRow, FileRow, UserRow } from './wire.ts'

// The run's file over node:sqlite (engine sql.ts), on the tables schema.sql
// declares. Rows come back with every column, booleans as booleans.
export type Db = DatabaseSync

export interface MessageRow {
  tenant: string
  channelId: string
  ts: string
  userId: string
  text: string
  type: string
  subtype: string | null
  threadTs: string | null
  reactionsJson: string | null
  seq: number
}

export interface UploadRow {
  tenant: string
  id: string
  name: string
  length: number
  body: Uint8Array | null
  seq: number
}

export interface PinRow {
  tenant: string
  channelId: string
  ts: string
  createdBy: string
  created: number
  seq: number
}

const CHANNEL =
  'SELECT tenant, id, name, kind, created, isArchived, isPrivate, dmUserId, topic, purpose, ' +
  'membersJson, isMember, seq FROM Channel'
const USER =
  'SELECT tenant, id, name, realName, email, isBot, deleted, displayName, tz, isAdmin, seq FROM User'
// Its first `?` is now in seconds: a scheduled message is there once it is due.
const MESSAGE =
  'SELECT tenant, channelId, ts, userId, text, type, subtype, threadTs, reactionsJson, seq ' +
  'FROM (SELECT * FROM Message WHERE postAt IS NULL OR postAt <= ?)'
const FILE =
  'SELECT tenant, id, channelId, messageTs, name, title, mimetype, filetype, size, timestamp, ' +
  'content, contentPath, blob, seq FROM SlackFile'
// A shared file as the message that shares it shows it: the file's own row
// under the share's channel and ts.
const SHARED_FILE =
  'SELECT f.tenant, f.id, s.channelId, s.messageTs, f.name, f.title, f.mimetype, f.filetype, ' +
  'f.size, f.timestamp, f.content, f.contentPath, f.blob, f.seq ' +
  'FROM SlackShare s JOIN SlackFile f ON f.tenant = s.tenant AND f.id = s.fileId'
const SHARE = 'SELECT tenant, fileId, channelId, messageTs, seq FROM SlackShare'
const UPLOAD = 'SELECT tenant, id, name, length, body, seq FROM Upload'
const PIN = 'SELECT tenant, channelId, ts, createdBy, created, seq FROM Pin'

type Flags<T, K extends keyof T> = Omit<T, K> & Record<K, number>

function toChannel(row: Flags<ChannelRow, 'isArchived' | 'isPrivate' | 'isMember'>): ChannelRow {
  return {
    ...row,
    isArchived: row.isArchived === 1,
    isPrivate: row.isPrivate === 1,
    isMember: row.isMember === 1,
  }
}

type StoredUser = Flags<UserRow, 'isBot' | 'deleted' | 'isAdmin'>

function toUser(row: StoredUser): UserRow {
  return {
    ...row,
    isBot: row.isBot === 1,
    deleted: row.deleted === 1,
    isAdmin: row.isAdmin === 1,
  }
}

// Throws when nothing matched.
function changeOne(db: Db, sql: string, ...params: SQLInputValue[]): void {
  if (exec(db, sql, ...params) === 0) throw new Error('slack sim: no row matched')
}

export async function channelById(db: Db, tenant: string, id: string): Promise<ChannelRow | null> {
  const row = one<Flags<ChannelRow, 'isArchived' | 'isPrivate' | 'isMember'>>(
    db,
    `${CHANNEL} WHERE tenant = ? AND id = ?`,
    tenant,
    id,
  )
  return row === null ? null : toChannel(row)
}

export async function channels(db: Db, tenant: string): Promise<ChannelRow[]> {
  return all<Flags<ChannelRow, 'isArchived' | 'isPrivate' | 'isMember'>>(
    db,
    `${CHANNEL} WHERE tenant = ? ORDER BY id`,
    tenant,
  ).map(toChannel)
}

export interface ChannelFilter {
  kind: string
  isPrivate?: boolean
}

// Any of `filters`, none when there are none.
export async function channelsMatching(
  db: Db,
  tenant: string,
  filters: ChannelFilter[],
  excludeArchived: boolean,
): Promise<ChannelRow[]> {
  if (filters.length === 0) return []
  const terms: string[] = []
  const params: SQLInputValue[] = [tenant]
  for (const filter of filters) {
    if (filter.isPrivate === undefined) {
      terms.push('kind = ?')
      params.push(filter.kind)
    } else {
      terms.push('(kind = ? AND isPrivate = ?)')
      params.push(filter.kind, filter.isPrivate ? 1 : 0)
    }
  }
  const archived = excludeArchived ? ' AND isArchived = 0' : ''
  return all<Flags<ChannelRow, 'isArchived' | 'isPrivate' | 'isMember'>>(
    db,
    `${CHANNEL} WHERE tenant = ? AND (${terms.join(' OR ')})${archived} ORDER BY id`,
    ...params,
  ).map(toChannel)
}

export async function users(db: Db, tenant: string): Promise<UserRow[]> {
  return all<StoredUser>(db, `${USER} WHERE tenant = ? ORDER BY id`, tenant).map(toUser)
}

export async function userById(db: Db, tenant: string, id: string): Promise<UserRow | null> {
  const row = one<StoredUser>(db, `${USER} WHERE tenant = ? AND id = ?`, tenant, id)
  return row === null ? null : toUser(row)
}

export async function messageAt(
  db: Db,
  now: number,
  tenant: string,
  channelId: string,
  ts: string,
): Promise<MessageRow | null> {
  return one<MessageRow>(
    db,
    `${MESSAGE} WHERE tenant = ? AND channelId = ? AND ts = ?`,
    now,
    tenant,
    channelId,
    ts,
  )
}

// The `ts` of the `n`th message in a second.
export function tsAt(second: number, n: number): string {
  return `${String(second)}.${String(n).padStart(6, '0')}`
}

// Whether the channel holds a message at `ts`, even one messageAt leaves out as
// still scheduled.
export function tsTaken(db: Db, tenant: string, channelId: string, ts: string): boolean {
  const held = 'SELECT 1 FROM Message WHERE tenant = ? AND channelId = ? AND ts = ?'
  return one(db, held, tenant, channelId, ts) !== null
}

// Whether a message in any of the tenant's channels was scheduled under `id`.
export function scheduledIdTaken(db: Db, tenant: string, id: string): boolean {
  return one(db, 'SELECT 1 FROM Message WHERE tenant = ? AND scheduledId = ?', tenant, id) !== null
}

// The root and every reply naming it, oldest first.
export async function threadOf(
  db: Db,
  now: number,
  tenant: string,
  channelId: string,
  root: string,
): Promise<MessageRow[]> {
  return all<MessageRow>(
    db,
    `${MESSAGE} WHERE tenant = ? AND channelId = ? AND (ts = ? OR threadTs = ?) ORDER BY ts`,
    now,
    tenant,
    channelId,
    root,
    root,
  )
}

export interface TsBounds {
  gt?: string
  gte?: string
  lt?: string
  lte?: string
}

const BOUND_OPS: [keyof TsBounds, string][] = [
  ['gt', '>'],
  ['gte', '>='],
  ['lt', '<'],
  ['lte', '<='],
]

// Newest first, or oldest first when `forward`, at most `limit`, within
// `bounds` and from `from` on when a cursor named one.
export async function historyOf(
  db: Db,
  now: number,
  tenant: string,
  channelId: string,
  bounds: TsBounds,
  from: string,
  limit: number,
  forward: boolean,
): Promise<MessageRow[]> {
  // A reply is in its thread alone, as on Slack, unless it was also sent to
  // the channel.
  const terms = [
    'tenant = ?',
    'channelId = ?',
    "(threadTs IS NULL OR threadTs = ts OR subtype = 'thread_broadcast')",
  ]
  const params: SQLInputValue[] = [now, tenant, channelId]
  for (const [key, op] of BOUND_OPS) {
    const value = bounds[key]
    if (value === undefined) continue
    terms.push(`ts ${op} ?`)
    params.push(value)
  }
  if (from !== '') {
    terms.push(forward ? 'ts >= ?' : 'ts <= ?')
    params.push(from)
  }
  params.push(limit)
  return all<MessageRow>(
    db,
    `${MESSAGE} WHERE ${terms.join(' AND ')} ORDER BY ts ${forward ? 'ASC' : 'DESC'} LIMIT ?`,
    ...params,
  )
}

export async function messagesOf(db: Db, now: number, tenant: string): Promise<MessageRow[]> {
  return all<MessageRow>(db, `${MESSAGE} WHERE tenant = ? ORDER BY ts`, now, tenant)
}

export async function repliesIn(
  db: Db,
  now: number,
  tenant: string,
  channelId: string,
): Promise<MessageRow[]> {
  return all<MessageRow>(
    db,
    `${MESSAGE} WHERE tenant = ? AND channelId = ? AND threadTs IS NOT NULL AND threadTs <> ts ` +
      'ORDER BY ts',
    now,
    tenant,
    channelId,
  )
}

export interface NewMessage {
  channelId: string
  ts: string
  userId: string
  text: string
  threadTs: string | null
  subtype: string | null
  seq: number
}

function insertMessage(db: Db, tenant: string, message: NewMessage): void {
  exec(
    db,
    'INSERT INTO Message (tenant, channelId, ts, userId, text, threadTs, subtype, reactionsJson, ' +
      'seq) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)',
    tenant,
    message.channelId,
    message.ts,
    message.userId,
    message.text,
    message.threadTs,
    message.subtype,
    message.seq,
  )
}

export async function addMessage(db: Db, tenant: string, message: NewMessage): Promise<void> {
  insertMessage(db, tenant, message)
}

export async function setMessageText(
  db: Db,
  tenant: string,
  channelId: string,
  ts: string,
  text: string,
): Promise<void> {
  changeOne(
    db,
    'UPDATE Message SET text = ? WHERE tenant = ? AND channelId = ? AND ts = ?',
    text,
    tenant,
    channelId,
    ts,
  )
}

export async function setReactions(
  db: Db,
  tenant: string,
  channelId: string,
  ts: string,
  reactionsJson: string,
): Promise<void> {
  changeOne(
    db,
    'UPDATE Message SET reactionsJson = ? WHERE tenant = ? AND channelId = ? AND ts = ?',
    reactionsJson,
    tenant,
    channelId,
    ts,
  )
}

export async function deleteMessage(
  db: Db,
  tenant: string,
  channelId: string,
  ts: string,
): Promise<void> {
  // A file shared by the message is no longer shared there, nor is it pinned.
  transaction(db, () => {
    exec(db, 'DELETE FROM Pin WHERE tenant = ? AND channelId = ? AND ts = ?', tenant, channelId, ts)
    changeOne(
      db,
      'DELETE FROM Message WHERE tenant = ? AND channelId = ? AND ts = ?',
      tenant,
      channelId,
      ts,
    )
    exec(
      db,
      'DELETE FROM SlackShare WHERE tenant = ? AND channelId = ? AND messageTs = ?',
      tenant,
      channelId,
      ts,
    )
  })
}

export async function pinAt(
  db: Db,
  tenant: string,
  channelId: string,
  ts: string,
): Promise<PinRow | null> {
  return one<PinRow>(
    db,
    `${PIN} WHERE tenant = ? AND channelId = ? AND ts = ?`,
    tenant,
    channelId,
    ts,
  )
}

export async function pinsIn(db: Db, tenant: string, channelId: string): Promise<PinRow[]> {
  return all<PinRow>(db, `${PIN} WHERE tenant = ? AND channelId = ? ORDER BY ts`, tenant, channelId)
}

export async function addPin(
  db: Db,
  tenant: string,
  channelId: string,
  ts: string,
  createdBy: string,
  created: number,
  seq: number,
): Promise<void> {
  exec(
    db,
    'INSERT INTO Pin (tenant, channelId, ts, createdBy, created, seq) VALUES (?, ?, ?, ?, ?, ?)',
    tenant,
    channelId,
    ts,
    createdBy,
    created,
    seq,
  )
}

export async function deletePin(
  db: Db,
  tenant: string,
  channelId: string,
  ts: string,
): Promise<void> {
  changeOne(
    db,
    'DELETE FROM Pin WHERE tenant = ? AND channelId = ? AND ts = ?',
    tenant,
    channelId,
    ts,
  )
}

// The files a channel's messages show: those uploaded there, then those
// shared into it later, each under the message that shares it.
export async function filesIn(db: Db, tenant: string, channelId: string): Promise<FileRow[]> {
  return [
    ...all<FileRow>(
      db,
      `${FILE} WHERE tenant = ? AND channelId = ? ORDER BY id`,
      tenant,
      channelId,
    ),
    ...all<FileRow>(
      db,
      `${SHARED_FILE} WHERE s.tenant = ? AND s.channelId = ? ORDER BY s.seq`,
      tenant,
      channelId,
    ),
  ]
}

export interface ShareRow {
  fileId: string
  channelId: string
  messageTs: string
}

// Every later post of the tenant's files, in the order they were shared.
export async function sharesOf(db: Db, tenant: string): Promise<ShareRow[]> {
  return all<ShareRow>(db, `${SHARE} WHERE tenant = ? ORDER BY seq`, tenant)
}

export async function fileById(db: Db, tenant: string, id: string): Promise<FileRow | null> {
  return one<FileRow>(db, `${FILE} WHERE tenant = ? AND id = ?`, tenant, id)
}

// A name, title or text content containing `text`.
export async function filesSharedIn(
  db: Db,
  tenant: string,
  channelId: string | undefined,
): Promise<FileRow[]> {
  const params: SQLInputValue[] = [tenant]
  let scope = ''
  if (channelId !== undefined) {
    scope =
      ' AND (channelId = ? OR id IN ' +
      '(SELECT fileId FROM SlackShare WHERE tenant = ? AND channelId = ?))'
    params.push(channelId, tenant, channelId)
  }
  return all<FileRow>(db, `${FILE} WHERE tenant = ?${scope} ORDER BY id`, ...params)
}

export interface NewFile {
  id: string
  channelId: string
  messageTs: string
  name: string
  title: string
  mimetype: string
  filetype: string
  size: number
  timestamp: number
  blob: Uint8Array | null
  seq: number
}

export async function addFile(db: Db, tenant: string, file: NewFile): Promise<void> {
  exec(
    db,
    'INSERT INTO SlackFile (tenant, id, channelId, messageTs, name, title, mimetype, filetype, ' +
      "size, timestamp, content, contentPath, blob, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', " +
      `NULL, ${BYTES}, ?)`,
    tenant,
    file.id,
    file.channelId,
    file.messageTs,
    file.name,
    file.title,
    file.mimetype,
    file.filetype,
    file.size,
    file.timestamp,
    ...bytes(file.blob),
    file.seq,
  )
}

export async function addUpload(
  db: Db,
  tenant: string,
  id: string,
  name: string,
  length: number,
  seq: number,
): Promise<void> {
  exec(
    db,
    'INSERT INTO Upload (tenant, id, name, length, body, seq) VALUES (?, ?, ?, ?, NULL, ?)',
    tenant,
    id,
    name,
    length,
    seq,
  )
}

export async function uploadById(db: Db, tenant: string, id: string): Promise<UploadRow | null> {
  return one<UploadRow>(db, `${UPLOAD} WHERE tenant = ? AND id = ?`, tenant, id)
}

export async function fillUpload(
  db: Db,
  tenant: string,
  id: string,
  body: Uint8Array,
): Promise<void> {
  changeOne(
    db,
    `UPDATE Upload SET body = ${BYTES} WHERE tenant = ? AND id = ?`,
    ...bytes(body),
    tenant,
    id,
  )
}

export async function deleteUpload(db: Db, tenant: string, id: string): Promise<void> {
  changeOne(db, 'DELETE FROM Upload WHERE tenant = ? AND id = ?', tenant, id)
}

// A DM or group DM opened by a write, holding its people from the start.
// `isMember` says whether the bot is in it, and a group's name ends by it, so
// the same people with the bot and without have two names.
export async function addConversation(
  db: Db,
  tenant: string,
  id: string,
  kind: 'im' | 'mpim',
  people: string[],
  isMember: boolean,
  seq: number,
): Promise<void> {
  exec(
    db,
    'INSERT INTO Channel (tenant, id, name, kind, created, isArchived, isPrivate, dmUserId, ' +
      "topic, purpose, membersJson, isMember, seq) VALUES (?, ?, ?, ?, 0, 0, 1, ?, '', '', ?, ?, ?)",
    tenant,
    id,
    kind === 'im' ? '' : `mpdm-${people.join('--')}-${isMember ? '1' : '2'}`,
    kind,
    kind === 'im' ? (people[0] ?? null) : null,
    JSON.stringify(people),
    isMember ? 1 : 0,
    seq,
  )
}

// A channel made by a person, or by the bot when undefined, along with the
// message its history opens with.
export async function createChannel(
  db: Db,
  tenant: string,
  channel: { id: string; name: string; isPrivate: boolean; created: number; seq: number },
  person: string | undefined,
  message: NewMessage,
): Promise<void> {
  transaction(db, () => {
    exec(
      db,
      'INSERT INTO Channel (tenant, id, name, kind, created, isPrivate, membersJson, isMember, ' +
        "seq) VALUES (?, ?, ?, 'channel', ?, ?, ?, ?, ?)",
      tenant,
      channel.id,
      channel.name,
      channel.created,
      channel.isPrivate ? 1 : 0,
      JSON.stringify(person === undefined ? [] : [person]),
      person === undefined ? 1 : 0,
      channel.seq,
    )
    insertMessage(db, tenant, message)
  })
}

// Puts a person in a channel, or the bot when undefined, along with the message
// its history says so by.
export async function joinChannel(
  db: Db,
  tenant: string,
  channel: ChannelRow,
  person: string | undefined,
  message: NewMessage,
): Promise<void> {
  const members = JSON.parse(channel.membersJson) as string[]
  transaction(db, () => {
    changeOne(
      db,
      'UPDATE Channel SET membersJson = ?, isMember = ? WHERE tenant = ? AND id = ?',
      JSON.stringify(person === undefined ? members : [...members, person]),
      person === undefined || channel.isMember ? 1 : 0,
      tenant,
      channel.id,
    )
    insertMessage(db, tenant, message)
  })
}

export interface ScheduledRow {
  id: string
  channelId: string
  userId: string
  text: string
  postAt: number
  created: number
}

const SCHEDULED = 'SELECT scheduledId AS id, channelId, userId, text, postAt, created FROM Message'

// The messages one user has due after a time, every channel's when none is named.
export async function scheduledIn(
  db: Db,
  tenant: string,
  userId: string,
  channelId: string,
  after: number,
): Promise<ScheduledRow[]> {
  return all<ScheduledRow>(
    db,
    `${SCHEDULED} WHERE tenant = ? AND userId = ? AND (? = '' OR channelId = ?) AND postAt > ? ` +
      'ORDER BY seq',
    tenant,
    userId,
    channelId,
    channelId,
    after,
  )
}

export async function addScheduled(
  db: Db,
  tenant: string,
  row: ScheduledRow,
  threadTs: string | null,
  seq: number,
): Promise<void> {
  exec(
    db,
    'INSERT INTO Message (tenant, scheduledId, channelId, ts, userId, text, postAt, threadTs, ' +
      'created, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    tenant,
    row.id,
    row.channelId,
    tsAt(row.postAt, seq),
    row.userId,
    row.text,
    row.postAt,
    threadTs,
    row.created,
    seq,
  )
}

// Takes back the message a user scheduled in a channel under an id, which a world
// may give another message too.
export async function deleteScheduled(
  db: Db,
  tenant: string,
  userId: string,
  channelId: string,
  id: string,
): Promise<void> {
  changeOne(
    db,
    'DELETE FROM Message WHERE tenant = ? AND userId = ? AND channelId = ? AND scheduledId = ?',
    tenant,
    userId,
    channelId,
    id,
  )
}
