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

import type { JsonValue, Reply } from '../../engine/index.ts'

export interface Item {
  id: string
  type: string
  name: string
  parentId: string | null
  modified: string
  content: Uint8Array | null
  sha1: string | null
  version: number
  url: string | null
  extractedText: string | null
}

// Real Box's error envelope. The `code` is what a client switches on, so it is
// carried rather than derived from the status.
export function boxError(status: number, code: string, message: string): Reply {
  return { status, body: { type: 'error', status, code, message } }
}

export const notFound = (what: string): Reply => boxError(404, 'not_found', `${what} not found`)
// A 409 names the item holding the name in context_info.conflicts, as Box does
// (measured 2026-10-08), so a client can tell a folder there from a file.
export function nameInUse(taken: { type: string; id: string; name: string }): Reply {
  const reply = boxError(409, 'item_name_in_use', `${taken.name} already exists`)
  const conflicts = [{ type: taken.type, id: taken.id, name: taken.name }]
  return {
    ...reply,
    body: { ...(reply.body as Record<string, JsonValue>), context_info: { conflicts } },
  }
}
export const unauthorized = (): Reply => boxError(401, 'unauthorized', 'missing bearer token')

// The etag an item renders and an If-Match is checked against: a file's
// version, and one fixed tag for a folder, whose version the sim never
// advances.
export function etagOf(item: Item): string {
  return item.type === 'file' ? String(item.version) : '0'
}

export function render(item: Item): JsonValue {
  const out: Record<string, JsonValue> = {
    type: item.type,
    id: item.id,
    name: item.name,
    modified_at: item.modified,
    parent: item.parentId === null ? null : { type: 'folder', id: item.parentId },
  }
  if (item.type === 'file') {
    out.size = (item.content ?? new Uint8Array(0)).length
    out.sha1 = item.sha1
  }
  out.etag = etagOf(item)
  return out
}

export function parseFields(raw: string | readonly string[] | null): ReadonlySet<string> | null {
  if (raw === null) return null
  const values = typeof raw === 'string' ? [raw] : raw
  if (values.length === 0) return null
  const tokens = values
    .flatMap((v) => v.split(','))
    .map((s) => s.trim())
    .filter((s) => s !== '')
  return tokens.length === 0 ? null : new Set(tokens)
}

// Default omitted-fields set on GET /2.0/folders/:id/items. Retains
// modified_at alongside mini identity/etag/sha1 fields for existing tests that
// read modified_at from an unqualified listing; omits size, parent,
// item_status and path_collection so ancestry queries are skipped.
export const DEFAULT_ITEMS_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'etag',
  'modified_at',
  'sha1',
])

// Default omitted-fields set on GET /2.0/folders/:id, GET /2.0/files/:id, and
// GET /2.0/search. Opt-in fields such as representations stay absent unless
// explicitly requested.
export const DEFAULT_ITEM_INFO_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'size',
  'modified_at',
  'etag',
  'sha1',
  'parent',
  'item_status',
  'path_collection',
])

export interface ProjectExtras {
  pathCollection?: JsonValue | undefined
  representations?: JsonValue | undefined
}

// Always emits {type, id} plus only the explicitly requested (or endpoint
// default) fields applicable to the item's type.
export function projectItem(
  item: Item,
  fields: ReadonlySet<string>,
  extras: ProjectExtras = {},
): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {
    type: item.type,
    id: item.id,
  }
  if (fields.has('name')) out.name = item.name
  if (item.type === 'file' && fields.has('size')) {
    out.size = (item.content ?? new Uint8Array(0)).length
  }
  if (fields.has('modified_at')) out.modified_at = item.modified
  if (fields.has('etag')) out.etag = etagOf(item)
  if (fields.has('parent')) {
    out.parent = item.parentId === null ? null : { type: 'folder', id: item.parentId }
  }
  if (fields.has('item_status')) out.item_status = 'active'
  if (fields.has('path_collection') && extras.pathCollection !== undefined) {
    out.path_collection = extras.pathCollection
  }
  if (item.type === 'file' && fields.has('sha1')) out.sha1 = item.sha1
  if (
    item.type === 'file' &&
    fields.has('representations') &&
    extras.representations !== undefined
  ) {
    out.representations = extras.representations
  }
  if (item.type === 'web_link' && fields.has('url')) out.url = item.url
  return out
}

// The chain from the account root down to an item's parent, the vendor's
// path_collection shape, shared by every row that places an item.
export function pathCollection(ancestors: Item[]): JsonValue {
  return {
    total_count: ancestors.length,
    entries: ancestors.map((a) => ({ type: 'folder', id: a.id, name: a.name })),
  }
}

// An event's `source` is the full item plus the chain that places it, the
// shape the vendor sends on the user stream.
export function eventSource(item: Item, ancestors: Item[]): JsonValue {
  return {
    ...(render(item) as Record<string, JsonValue>),
    path_collection: pathCollection(ancestors),
  }
}

// A trashed item as the vendor renders one: its path_collection is the Trash,
// never the folder it was trashed from.
export function trashedSource(item: Item): JsonValue {
  return {
    ...(render(item) as Record<string, JsonValue>),
    item_status: 'trashed',
    path_collection: { total_count: 1, entries: [{ type: 'folder', id: '1', name: 'Trash' }] },
  }
}

export function eventEntry(
  seq: number,
  eventType: string,
  source: string,
  createdAt: string,
): JsonValue {
  return {
    type: 'event',
    event_id: `event-${String(seq)}`,
    event_type: eventType,
    created_at: createdAt,
    source: JSON.parse(source) as JsonValue,
  }
}

// Real Box indexes content by whole words, so `foo` never matches `foobar`.
// Modelling that is what lets the battery prove grep/rg push-down cannot
// silently drop substring matches; a substring sim would agree with a full
// scan and test nothing. Names stay substring: extra hits there only
// over-fetch, which the local scan filters.
export function wholeWordHit(query: string, text: string): boolean {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text)
}

export type ItemSortKey = readonly [0 | 1, string, string]

export function sortKey(item: Item): ItemSortKey {
  return [item.type === 'folder' ? 0 : 1, item.name, item.id]
}

export function compareSortKeys(a: ItemSortKey, b: ItemSortKey): number {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1
  return a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0
}

// Folders first, then files, each alphabetically with id tie-breaker -- the
// vendor's own order, shared with marker pagination cursors.
export function listOrder(a: Item, b: Item): number {
  return compareSortKeys(sortKey(a), sortKey(b))
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

export function encodeMarker(folderId: string, item: Item): string {
  return Buffer.from(JSON.stringify({ v: 1, f: folderId, k: sortKey(item) }), 'utf8').toString(
    'base64url',
  )
}

export function decodeMarker(raw: string, folderId: string): ItemSortKey | null {
  if (!BASE64URL_RE.test(raw)) return null
  try {
    const buf = Buffer.from(raw, 'base64url')
    if (buf.toString('base64url') !== raw) return null
    const parsed: unknown = JSON.parse(buf.toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    if (
      Object.keys(rec).length !== 3 ||
      rec.v !== 1 ||
      rec.f !== folderId ||
      !Array.isArray(rec.k) ||
      rec.k.length !== 3
    ) {
      return null
    }
    const [rank, name, id] = rec.k as unknown[]
    if ((rank !== 0 && rank !== 1) || typeof name !== 'string' || typeof id !== 'string') {
      return null
    }
    return [rank, name, id]
  } catch {
    return null
  }
}
