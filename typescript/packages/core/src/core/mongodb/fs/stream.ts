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

import { stripSlash } from '../../../utils/slash.ts'
import type { DBRef, EJSON as EjsonNamespace, Long } from 'bson'
import type { MongoDBAccessor } from '../../../accessor/mongodb.ts'
import { PathSpec } from '../../../types.ts'
import type { MongoIterOptions } from '../_driver.ts'
import {
  countDocuments,
  findDocuments,
  findSnapshot,
  iterDocuments,
  iterInserts,
} from '../client.ts'
import { perKind } from '../../hierarchy/fs/read.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import { entityGuard } from './readdir.ts'
import { detectScope, entityKind } from '../scope.ts'
import { EntityKind, PRIMARY_KEY } from '../types.ts'
import { efbig, enoent } from '../../../errors/fs.ts'

export function applyElision(
  value: Record<string, unknown>,
  paths: Set<string>,
): Record<string, unknown> {
  const grouped = new Map<string, Set<string>>()
  const leaves = new Set<string>()
  for (const p of paths) {
    const dot = p.indexOf('.')
    if (dot === -1) {
      leaves.add(p)
    } else {
      const head = p.slice(0, dot)
      const tail = p.slice(dot + 1)
      const tails = grouped.get(head) ?? new Set<string>()
      tails.add(tail)
      grouped.set(head, tails)
    }
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (leaves.has(k)) continue
    const tails = grouped.get(k)
    if (
      tails !== undefined &&
      typeof v === 'object' &&
      v !== null &&
      !Array.isArray(v) &&
      Object.getPrototypeOf(v) === Object.prototype
    ) {
      out[k] = applyElision(v as Record<string, unknown>, tails)
    } else {
      out[k] = v
    }
  }
  return out
}

function elisionPaths(accessor: MongoDBAccessor, database: string, name: string): Set<string> {
  const key = `${database}.${name}`
  const fields = accessor.config.elideFields[key] ?? []
  return new Set(fields)
}

// An Int64 the driver leaves as a Long is past 2^53, where a JS number
// would round it; it is written with its exact digits.
function isLong(value: unknown): value is Long {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    (value as { _bsontype?: string })._bsontype === 'Long'
  )
}

// Relaxed Extended JSON writes a $date as ISO-8601 for years 1970 through
// 9999 only; bson's own bound runs five hours into year 10000.
const ISO_DATE_END = 253402300800000

function relaxedEjson(value: unknown, ejson: typeof EjsonNamespace): unknown {
  if (value instanceof Date) {
    const ms = value.getTime()
    if (ms >= 0 && ms < ISO_DATE_END) return ejson.serialize(value, { relaxed: true })
    return { $date: { $numberLong: String(ms) } }
  }
  if (isLong(value)) return value
  if (Array.isArray(value)) return value.map((item) => relaxedEjson(item, ejson))
  if (typeof value !== 'object' || value === null) return ejson.serialize(value, { relaxed: true })
  if (Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = relaxedEjson(v, ejson)
    return out
  }
  if ((value as { _bsontype?: string })._bsontype === 'DBRef') {
    const ref = value as DBRef
    return relaxedEjson(
      {
        $ref: ref.collection,
        $id: ref.oid,
        ...(ref.db ? { $db: ref.db } : {}),
        ...ref.fields,
      },
      ejson,
    )
  }
  return ejson.serialize(value, { relaxed: true })
}

function pyJsonDumps(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(', ')}]`
  if (typeof value === 'object') {
    if (isLong(value)) return value.toString()
    const parts: string[] = []
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      parts.push(`${JSON.stringify(k)}: ${pyJsonDumps(v)}`)
    }
    return `{${parts.join(', ')}}`
  }
  return 'null'
}

export function renderDoc(doc: Record<string, unknown>, ejson: typeof EjsonNamespace): string {
  return pyJsonDumps(relaxedEjson(doc, ejson))
}

export async function* readStream(
  accessor: MongoDBAccessor,
  path: PathSpec | string,
  options: { batchSize?: number } = {},
): AsyncIterableIterator<Uint8Array> {
  const ps =
    typeof path === 'string'
      ? new PathSpec({ vfsPath: stripSlash(path), virtual: path, directory: path })
      : path
  const scope = detectScope(ps)
  if (scope.kind !== 'documents') {
    throw enoent(ps.virtual)
  }
  // The entity guard is what applies the mount's `databases` filter; this
  // stream is the read_stream op, which a caller reaches without a stat first
  // (a redirect, a runtime's open), so it proves the collection itself
  // rather than trusting the names in the path.
  await entityGuard(accessor, scope, ps.virtual)
  yield* documentLines(accessor, scope, options)
}

/** Stream a guarded collection or view in documents.jsonl order. */
export async function* documentLines(
  accessor: MongoDBAccessor,
  scope: ScopeMatch,
  { filter, batchSize = 100 }: Pick<MongoIterOptions, 'filter' | 'batchSize'> = {},
): AsyncIterableIterator<Uint8Array> {
  const database = scope.slots.database ?? ''
  const name = scope.slots.name ?? ''
  const { EJSON } = await import('bson')
  const elide = elisionPaths(accessor, database, name)
  const encoder = new TextEncoder()
  for await (const doc of iterDocuments(accessor, database, name, {
    ...(filter === undefined ? {} : { filter }),
    sort: { [PRIMARY_KEY]: 1 },
    batchSize,
  })) {
    const final = elide.size > 0 ? applyElision(doc, elide) : doc
    yield encoder.encode(`${renderDoc(final, EJSON)}\n`)
  }
}

/**
 * The last `n` documents of a collection or view, as its documents.jsonl
 * renders them. Sorts by primary key descending with a limit instead of
 * streaming the whole collection. `maxDocLimit` is the most documents one such
 * read returns: a count past it that the collection could fill throws EFBIG.
 * Mirrors `_last_documents` in `mirage/core/mongodb/fs/stream.py`.
 */
async function lastDocuments(
  accessor: MongoDBAccessor,
  scope: ScopeMatch,
  path: PathSpec,
  n: number,
): Promise<Uint8Array> {
  const database = scope.slots.database ?? ''
  const name = scope.slots.name ?? ''
  const docs = await findDocuments(
    accessor,
    database,
    name,
    {},
    { limit: await docLimit(accessor, path, database, name, n), sort: { [PRIMARY_KEY]: -1 } },
  )
  const { EJSON } = await import('bson')
  return renderLines(accessor, database, name, docs.reverse(), EJSON)
}

// How many of the last `n` documents one read returns: `n` up to
// `maxDocLimit`, and EFBIG for a count past it that the collection fills.
// Mirrors Python's `_doc_limit`.
async function docLimit(
  accessor: MongoDBAccessor,
  path: PathSpec,
  database: string,
  name: string,
  n: number,
): Promise<number> {
  const cap = accessor.config.maxDocLimit
  if (n > cap && (await countDocuments(accessor, database, name)) > cap) throw efbig(path)
  return Math.min(n, cap)
}

// Documents as their documents.jsonl lines, with the mount's hidden fields
// left out. Mirrors Python's `_render_lines`.
function renderLines(
  accessor: MongoDBAccessor,
  database: string,
  name: string,
  docs: Record<string, unknown>[],
  ejson: typeof EjsonNamespace,
): Uint8Array {
  const elide = elisionPaths(accessor, database, name)
  const lines = docs.map(
    (doc) => `${renderDoc(elide.size > 0 ? applyElision(doc, elide) : doc, ejson)}\n`,
  )
  return new TextEncoder().encode(lines.join(''))
}

/**
 * How many documents a collection or view holds, one line each in its
 * documents.jsonl, by `countDocuments`. Mirrors `_document_count` in
 * `mirage/core/mongodb/fs/stream.py`.
 */
function documentCount(
  accessor: MongoDBAccessor,
  scope: ScopeMatch,
  _path: PathSpec,
): Promise<number> {
  return countDocuments(accessor, scope.slots.database ?? '', scope.slots.name ?? '')
}

/**
 * The last `n` documents of a collection, then each one inserted after them,
 * one documents.jsonl line each. Null for a view, which has no change stream,
 * and for a server outside a replica set, which has none either. The last
 * documents are read at one snapshot and the change stream holds each insert
 * after it, so the two meet at one point: no insert is lost or printed twice.
 * Mirrors `_follow_documents` in `mirage/core/mongodb/fs/stream.py`.
 */
async function followDocuments(
  accessor: MongoDBAccessor,
  scope: ScopeMatch,
  path: PathSpec,
  n: number,
): Promise<AsyncIterableIterator<Uint8Array> | null> {
  if (entityKind(scope) !== EntityKind.COLLECTION) return null
  await entityGuard(accessor, scope, path.virtual)
  const database = scope.slots.database ?? ''
  const name = scope.slots.name ?? ''
  const limit = n > 0 ? await docLimit(accessor, path, database, name, n) : 1
  const snapshot = await findSnapshot(accessor, database, name, {
    limit,
    sort: { [PRIMARY_KEY]: -1 },
  })
  if (snapshot === null) return null
  const { EJSON } = await import('bson')
  const [docs, after] = snapshot
  return followed(accessor, database, name, after, docs.slice(0, n).reverse(), EJSON)
}

// `docs`, then each document inserted after `after`, rendered as lines. An
// iterator rather than a generator: a generator queues `return` behind a pull
// waiting for the next insert, so an idle `tail -f` could never close its
// change stream. Mirrors `_followed` in `mirage/core/mongodb/fs/stream.py`.
function followed(
  accessor: MongoDBAccessor,
  database: string,
  name: string,
  after: unknown,
  docs: Record<string, unknown>[],
  ejson: typeof EjsonNamespace,
): AsyncIterableIterator<Uint8Array> {
  const first = renderLines(accessor, database, name, docs, ejson)
  let pending: Uint8Array | null = first.byteLength > 0 ? first : null
  let inserts: AsyncIterableIterator<Record<string, unknown>> | null = null
  let closed = false
  const done: IteratorResult<Uint8Array> = { value: undefined, done: true }
  return {
    async next(): Promise<IteratorResult<Uint8Array>> {
      if (pending !== null) {
        const value = pending
        pending = null
        return { value, done: false }
      }
      if (closed) return done
      inserts ??= iterInserts(accessor, database, name, after)
      const step = await inserts.next()
      if (step.done === true) return done
      return { value: renderLines(accessor, database, name, [step.value], ejson), done: false }
    },
    async return(): Promise<IteratorResult<Uint8Array>> {
      closed = true
      pending = null
      await inserts?.return?.()
      return done
    },
    [Symbol.asyncIterator]() {
      return this
    },
  }
}

export const lastLines = perKind(detectScope, { documents: lastDocuments }, { guard: entityGuard })
export const lineCount = perKind(detectScope, { documents: documentCount }, { guard: entityGuard })
export const follow = perKind(detectScope, { documents: followDocuments })
