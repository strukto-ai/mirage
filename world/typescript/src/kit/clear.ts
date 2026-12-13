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

import type { DatabaseSync } from 'node:sqlite'
import { SeedError } from './errors.ts'
import { tablesOf } from './schema.ts'
import type { Table } from './schema.ts'
import { exec } from './sql.ts'
import { TENANT_FIELD } from './tenant.ts'

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

// The precondition a scoped reset cannot check at compile time. Recreating the
// run file "cannot leave a table the fake forgot to clear"; deleting by tenant
// can, and in exactly one way: a table with no tenant column holds rows every
// tenant shares, so clearing one tenant would leave them behind and its next
// seed would read the previous run's state as its own. That is a cross-host
// flake, which is the worst kind to debug, so it is refused at reset time.
export function untenanted(tables: readonly Table[]): string[] {
  return tables
    .filter((t) => !t.columns.some((c) => c.name === TENANT_FIELD))
    .map((t) => t.name)
    .sort()
}

// Every row of the tables `only` names, for a fake with no tenant column,
// whose every row is its one world's.
export function clearTables(db: DatabaseSync, only: readonly string[]): number {
  let removed = 0
  for (const { name } of tablesOf(db)) {
    if (only.includes(name)) removed += exec(db, `DELETE FROM ${identifier(name)}`)
  }
  return removed
}

// Driven by the schema, not by a per-fake list, for the same reason the seeder
// is: a table added to a schema is cleared without anyone remembering to say
// so. `only` keeps the delete to the tables it names.
export function clearTenants(
  db: DatabaseSync,
  tenants: readonly string[],
  only?: readonly string[],
): number {
  const tables = tablesOf(db)
  const missing = untenanted(tables)
  if (missing.length > 0) {
    throw new SeedError(
      `a scoped reset needs a ${TENANT_FIELD} column on every table; missing on ${missing.join(', ')}`,
    )
  }
  let removed = 0
  for (const { name } of tables) {
    if (only !== undefined && !only.includes(name)) continue
    for (const tenant of tenants) {
      removed += exec(
        db,
        `DELETE FROM ${identifier(name)} WHERE ${identifier(TENANT_FIELD)} = ?`,
        tenant,
      )
    }
  }
  return removed
}
