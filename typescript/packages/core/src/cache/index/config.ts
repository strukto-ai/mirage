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

import * as z from 'zod'
import { ContentType, FileStat, FileType } from '../../types.ts'
import type { ConfigOf } from '../../vfs/secrets.ts'
import { parseConfigWithSchema, refuseRepeatedFields } from '../../vfs/secrets.ts'

export const LookupStatus = Object.freeze({
  EXPIRED: 'expired',
  NOT_FOUND: 'not_found',
} as const)

export type LookupStatus = (typeof LookupStatus)[keyof typeof LookupStatus]

export const IndexType = Object.freeze({
  RAM: 'ram',
  REDIS: 'redis',
} as const)

export type IndexType = (typeof IndexType)[keyof typeof IndexType]

/**
 * The wire form of a stat row: what Python's `row_json` writes, which
 * `JSON.stringify` of a `FileStat` already matches field for field and in
 * order.
 */
export const FileStatWireSchema = z.object({
  name: z.string(),
  size: z.number().int().nullable().default(null),
  modified: z.string().nullable().default(null),
  fingerprint: z.string().nullable().default(null),
  revision: z.string().nullable().default(null),
  type: z.enum(Object.values(FileType) as [FileType, ...FileType[]]),
  content: z
    .enum(Object.values(ContentType) as [ContentType, ...ContentType[]])
    .nullable()
    .default(null),
  mode: z.number().int().nullable().default(null),
  uid: z.union([z.number(), z.string()]).nullable().default(null),
  gid: z.union([z.number(), z.string()]).nullable().default(null),
  atime: z.string().nullable().default(null),
  ctime: z.string().nullable().default(null),
  birthtime: z.string().nullable().default(null),
  dev: z.number().int().nullable().default(null),
  nlink: z.number().int().nullable().default(null),
  blocks: z.number().int().nullable().default(null),
  extra: z.record(z.string(), z.unknown()).default({}),
})

/** A stat row's wire form, the JSON both hosts' index stores share. */
export function rowJson(entry: FileStat): string {
  return JSON.stringify(entry)
}

/**
 * A stat row read back from its wire form: a field it lacks takes its default
 * and one this host does not know is dropped.
 */
export function parseRow(raw: string): FileStat {
  return new FileStat(FileStatWireSchema.parse(JSON.parse(raw)))
}

/**
 * A child a complete re-list no longer names. `folder` says whether it held
 * a listing or was typed a folder, so cleanup takes everything beneath it.
 */
export interface Evicted {
  readonly path: string
  readonly folder: boolean
}

/** Entry rows and directory children from one refill. */
export interface IndexSnapshot {
  readonly entries: ReadonlyMap<string, FileStat>
  readonly children: ReadonlyMap<string, readonly string[]>
  /** The backend version the rows were read at, or null. */
  readonly version?: string | null
}

export interface LookupResult {
  /** The row at the path. */
  entry?: FileStat | null
  status?: LookupStatus | null
}

export interface ListResult {
  entries?: string[] | null
  partialEntries?: string[] | null
  status?: LookupStatus | null
  version?: string | null
  // A capped window (the newest messages, the last days): served as the
  // listing but proves nothing absent.
  window?: boolean
}

/**
 * Where a read of Redis began: the write counts before it, the time, and the
 * command that made it, null outside one.
 */
export interface ReadMark {
  readonly stamp: number | null
  readonly writes: number
  readonly rowWrites: number
  readonly at: number
}

/**
 * A folder's listing, with its children's rows where one read found both.
 *
 * `mark` and `expiresAt` say how long one read ahead stands; a store that reads
 * no further than it is asked sets neither.
 */
export interface DirRead {
  readonly listing: ListResult
  /** Leaves out a child whose row is not held; null where the rows were not read. */
  readonly rows: Map<string, FileStat> | null
  readonly mark?: ReadMark
  readonly expiresAt?: number | null
}

/** Which listing of a folder an index holds. */
export interface DirStamp {
  readonly version: string | null
  /**
   * Tells the listing from every other listing of that folder; a store that
   * cannot tell them apart leaves it empty.
   */
  readonly stamp: string
}

/** The directory row, the twin of the pydantic `IndexDirectory`. */
export const IndexDirectory = z.object({
  entries: z.array(z.string()),
  folders: z.array(z.number().int()),
  expires_at: z.number(),
  generation: z.string(),
  partial: z.boolean().default(false),
  version: z.string().nullable().default(null),
  window: z.boolean().default(false),
})

export type IndexDirectory = z.output<typeof IndexDirectory>

const IndexConfig = z.object({
  type: z.enum(IndexType).optional(),
  ttl: z.number().optional(),
})

const RedisIndexConfig = IndexConfig.extend({
  url: z.string().optional(),
  // Absent scopes the keys to the workspace; a prefix shares them with
  // every workspace that names it.
  keyPrefix: z.string().optional(),
})

export type IndexConfig = ConfigOf<typeof IndexConfig>

export type RedisIndexConfig = ConfigOf<typeof RedisIndexConfig>

/**
 * Check an index config the way python's `IndexConfig` checks one on
 * construction, and camelize its keys.
 *
 * The fields are picked by `type`, where python picks them by class, since
 * a TS config has no class to pick by. One field named in both spellings is
 * refused, as python refuses the camelCase one.
 *
 * @param config the index config as the caller passed it.
 * @returns the checked config with every key in its camelCase spelling.
 */
export function normalizeIndexConfig(config: IndexConfig): IndexConfig {
  const input = config as Record<string, unknown>
  refuseRepeatedFields(input)
  return (input.type ?? IndexType.RAM) === IndexType.RAM
    ? parseConfigWithSchema(IndexConfig, input)
    : parseConfigWithSchema(RedisIndexConfig, input)
}
