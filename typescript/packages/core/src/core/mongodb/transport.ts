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

import type { MongoDBClient } from './client.ts'
import type { MongoFindOptions, MongoIterOptions } from './_driver.ts'
import { EntityKind, SYSTEM_DATABASES } from './types.ts'
import { compareCodePoints } from '../../utils/sort.ts'

export async function listDatabases(client: MongoDBClient): Promise<string[]> {
  return client.listings.get('listDatabases', async () => {
    const all = await client.driver.listDatabases()
    let dbs = all.filter((d) => !SYSTEM_DATABASES.has(d))
    const allow = client.config.databases
    if (allow !== null && allow.length > 0) {
      const allowSet = new Set(allow)
      dbs = dbs.filter((d) => allowSet.has(d))
    }
    return [...dbs].sort(compareCodePoints)
  })
}

export async function listCollections(
  client: MongoDBClient,
  database: string,
  kind: EntityKind | null = null,
): Promise<string[]> {
  const key = `listCollections:${database}:${kind ?? ''}`
  return client.listings.get(key, async () => {
    const cols = await client.driver.listCollections(database, kind)
    return [...cols].sort(compareCodePoints)
  })
}

export async function databaseExists(client: MongoDBClient, database: string): Promise<boolean> {
  const dbs = await listDatabases(client)
  return dbs.includes(database)
}

export async function entityExists(
  client: MongoDBClient,
  database: string,
  name: string,
  kind: EntityKind | null = null,
): Promise<boolean> {
  if (!(await databaseExists(client, database))) return false
  const names = await listCollections(client, database, kind)
  return names.includes(name)
}

export async function findDocuments<T = Record<string, unknown>>(
  client: MongoDBClient,
  database: string,
  collection: string,
  filter: Record<string, unknown> = {},
  options: MongoFindOptions = {},
): Promise<T[]> {
  const cap = client.config.maxDocLimit
  const requested = options.limit ?? cap
  const limit = Math.min(requested, cap)
  return client.driver.findDocuments<T>(database, collection, filter, {
    ...options,
    limit,
  })
}

export function iterDocuments<T = Record<string, unknown>>(
  client: MongoDBClient,
  database: string,
  collection: string,
  options: MongoIterOptions = {},
): AsyncIterableIterator<T> {
  return client.driver.iterDocuments<T>(database, collection, options)
}

export function findSnapshot<T = Record<string, unknown>>(
  client: MongoDBClient,
  database: string,
  collection: string,
  options: MongoFindOptions,
): Promise<[T[], unknown] | null> {
  return client.driver.findSnapshot<T>(database, collection, options)
}

export function iterInserts<T = Record<string, unknown>>(
  client: MongoDBClient,
  database: string,
  collection: string,
  after: unknown = null,
): AsyncIterableIterator<T> {
  return client.driver.iterInserts<T>(database, collection, after)
}

export async function countDocuments(
  client: MongoDBClient,
  database: string,
  collection: string,
  filter: Record<string, unknown> = {},
): Promise<number> {
  return client.driver.countDocuments(database, collection, filter)
}

export async function isView(
  client: MongoDBClient,
  database: string,
  collection: string,
): Promise<boolean> {
  const specs = await client.driver.listCollectionsDetailed(database, {
    name: collection,
  })
  for (const spec of specs) return spec.type === EntityKind.VIEW
  return false
}

export async function getIndexes(
  client: MongoDBClient,
  database: string,
  collection: string,
): Promise<Record<string, unknown>[]> {
  if (await isView(client, database, collection)) return []
  return client.driver.listIndexes(database, collection)
}

export async function getValidator(
  client: MongoDBClient,
  database: string,
  collection: string,
): Promise<unknown> {
  const specs = await client.driver.listCollectionsDetailed(database, {
    name: collection,
  })
  for (const spec of specs) {
    const validator = spec.options?.validator as { $jsonSchema?: unknown } | undefined
    return validator?.$jsonSchema ?? null
  }
  return null
}
