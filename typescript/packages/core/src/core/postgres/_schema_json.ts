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

import type { PostgresClient } from './client.ts'
import { rstripSlash } from '../../utils/slash.ts'
import type { ColumnInfo } from './transport.ts'
import {
  estimatedRowCount,
  fetchAllRelationships,
  fetchColumns,
  fetchForeignKeys,
  fetchIndexes,
  fetchPrimaryKey,
  listMatviews,
  listSchemas,
  listTables,
  listViews,
  tableSizeBytes,
} from './transport.ts'

interface ReferencedColumn {
  schema: string
  table: string
  column: string
}

interface EntityColumn extends ColumnInfo {
  primary_key?: boolean
  references?: ReferencedColumn
}

export async function buildDatabaseJson(client: PostgresClient) {
  const schemas = await listSchemas(client, client.config.schemas)
  const tables: {
    schema: string
    name: string
    row_count_estimate: number
    size_bytes_estimate: number
  }[] = []
  const views: { schema: string; name: string; kind: 'view' | 'materialized' }[] = []
  for (const s of schemas) {
    for (const t of await listTables(client, s)) {
      tables.push({
        schema: s,
        name: t,
        row_count_estimate: await estimatedRowCount(client, s, t),
        size_bytes_estimate: await tableSizeBytes(client, s, t),
      })
    }
    for (const v of await listViews(client, s)) {
      views.push({ schema: s, name: v, kind: 'view' })
    }
    for (const v of await listMatviews(client, s)) {
      views.push({ schema: s, name: v, kind: 'materialized' })
    }
  }
  const relationships = await fetchAllRelationships(client, schemas)
  return {
    database: databaseNameFromDsn(client.config.dsn),
    schemas,
    tables,
    views,
    relationships,
  }
}

export async function buildEntitySchemaJson(
  client: PostgresClient,
  schema: string,
  name: string,
  kind: string,
) {
  const cols = await fetchColumns(client, schema, name)
  const pk = await fetchPrimaryKey(client, schema, name)
  const fks = await fetchForeignKeys(client, schema, name)
  const idx = await fetchIndexes(client, schema, name)
  const rows = await estimatedRowCount(client, schema, name)
  const size = await tableSizeBytes(client, schema, name)

  const pkSet = new Set(pk)
  const fkMap = new Map<string, ReferencedColumn>()
  for (const fk of fks) {
    const ref = fk.references
    fk.columns.forEach((fromCol, i) => {
      const column = ref.columns[i]
      if (column === undefined) return
      fkMap.set(fromCol, {
        schema: ref.schema,
        table: ref.table,
        column,
      })
    })
  }

  const annotated: EntityColumn[] = cols.map((col) => {
    const out: EntityColumn = { ...col }
    if (pkSet.has(col.name)) out.primary_key = true
    const ref = fkMap.get(col.name)
    if (ref !== undefined) out.references = ref
    return out
  })

  return {
    schema,
    name,
    kind,
    columns: annotated,
    primary_key: pk,
    foreign_keys: fks,
    indexes: idx,
    row_count_estimate: rows,
    size_bytes_estimate: size,
  }
}

export function databaseNameFromDsn(dsn: string): string {
  const stripped = rstripSlash(dsn)
  const lastSegment = stripped.split('/').pop() ?? ''
  const beforeQuery = lastSegment.split('?')[0] ?? ''
  return beforeQuery !== '' ? beforeQuery : 'postgres'
}
