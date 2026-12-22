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

import { materialize } from '../../../io/types.ts'
import type { MongoDBAccessor } from '../../../accessor/mongodb.ts'
import type { PathSpec } from '../../../types.ts'
import { makeRead } from '../../hierarchy/fs/read.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import { buildCollectionSchemaJson, buildDatabaseJson } from '../_schema_json.ts'
import { databaseGuard, entityGuard } from './readdir.ts'
import { detectScope } from '../scope.ts'
import { readStream, renderDoc } from './stream.ts'

export async function* streamAny(
  accessor: MongoDBAccessor,
  path: PathSpec,
): AsyncIterable<Uint8Array> {
  const scope = detectScope(path)
  if (scope.kind === 'documents') {
    yield* readStream(accessor, path)
    return
  }
  yield await read(accessor, path)
}

async function readDocuments(
  accessor: MongoDBAccessor,
  match: ScopeMatch,
  path: PathSpec,
): Promise<Uint8Array> {
  return materialize(readStream(accessor, path))
}

async function readSchemaJson(
  accessor: MongoDBAccessor,
  match: ScopeMatch,
  path: PathSpec,
): Promise<Uint8Array> {
  await entityGuard(accessor, match, path.virtual)
  const payload = await buildCollectionSchemaJson(
    accessor,
    match.slots.database ?? '',
    match.slots.name ?? '',
  )
  const { EJSON } = await import('bson')
  return new TextEncoder().encode(
    renderDoc(payload as unknown as Record<string, unknown>, EJSON) + '\n',
  )
}

async function readDatabaseJson(
  accessor: MongoDBAccessor,
  match: ScopeMatch,
  path: PathSpec,
): Promise<Uint8Array> {
  await databaseGuard(accessor, match, path.virtual)
  const payload = await buildDatabaseJson(accessor, match.slots.database ?? '')
  const { EJSON } = await import('bson')
  return new TextEncoder().encode(
    renderDoc(payload as unknown as Record<string, unknown>, EJSON) + '\n',
  )
}

export const read = makeRead<MongoDBAccessor>(detectScope, {
  documents: readDocuments,
  schema_json: readSchemaJson,
  database_json: readDatabaseJson,
})
