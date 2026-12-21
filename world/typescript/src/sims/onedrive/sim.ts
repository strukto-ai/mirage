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

import { SeedError, all, exec, one } from '../../engine/index.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { Sim } from '../../engine/index.ts'
import { DEFAULT_DRIVE, config } from './config.ts'
import { onedriveRoutes } from './routes.ts'

// The fixture is deliberately EMPTY. An account here exists the moment a token
// is presented, so seeding per tenant would mean an account could only be used
// after a /reset that named it -- and on a server shared by both hosts that
// reset recreates the whole run file, dropping the other host's data.
//
// Neither kind of drive needs seeding as a result. The default drive is the
// one `/me/drive` resolves to and is implicit in `hasDrive`, because it has to
// answer before anything at all has been declared. A named SharePoint drive is
// deployment state and arrives over `PUT /drives/:key`, the one non-vendor
// route here, which replaces the in-process `add_drive` the adapter used to
// call when the server lived inside it.
//
// The content a target mounts is a DIRECTORY TREE under integ/fixtures/ that
// s3, disk and every other storage target share, written in over Graph's own
// endpoints by the harness tee-seeding.
const SEQ_TABLES = [
  'GraphSite',
  'GraphDrive',
  'GraphDir',
  'GraphFile',
  'GraphVersion',
  'GraphChange',
  'GraphMonitor',
  'GraphUpload',
] as const

function upsertHigh(sql: DatabaseSync, tenant: string, name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) return
  exec(
    sql,
    'INSERT INTO GraphSeq (tenant, name, high) VALUES (?, ?, ?) ' +
      'ON CONFLICT(tenant, name) DO UPDATE SET high = MAX(high, excluded.high)',
    tenant,
    name,
    value,
  )
}

function suffixNumber(value: string, pattern: RegExp): number | null {
  const hit = pattern.exec(value)
  if (hit === null) return null
  const n = Number(hit[1])
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

const UPLOAD_TOKEN_RE = /^u(\d+)$/
const MONITOR_TOKEN_RE = /^op(\d+)$/
const TAG_RE = /^(?:c:)?.*-tag(\d+)$/

export const onedriveSim: Sim = {
  config,
  seedRoots: { sites: 'GraphSite', drives: 'GraphDrive' },
  afterRows(sql, tenant) {
    if (
      one(sql, 'SELECT 1 FROM GraphDrive WHERE tenant = ? AND key = ?', tenant, DEFAULT_DRIVE) !==
      null
    ) {
      throw new SeedError(`drive key '${DEFAULT_DRIVE}' is reserved for /me/drive`)
    }
    if (
      one(
        sql,
        `SELECT 1 FROM GraphSeq WHERE tenant = ? AND (high < 0 OR high > ${String(Number.MAX_SAFE_INTEGER)}) LIMIT 1`,
        tenant,
      ) !== null
    ) {
      throw new SeedError('sequence high-water mark out of safe integer range in GraphSeq')
    }
    for (const table of SEQ_TABLES) {
      if (
        one(
          sql,
          `SELECT 1 FROM ${table} WHERE tenant = ? AND (seq < 0 OR seq > ${String(Number.MAX_SAFE_INTEGER)}) LIMIT 1`,
          tenant,
        ) !== null
      ) {
        throw new SeedError(`sequence value out of safe integer range in ${table}`)
      }
      exec(
        sql,
        'INSERT INTO GraphSeq (tenant, name, high) ' +
          `SELECT ?, ?, MAX(seq) FROM ${table} WHERE tenant = ? HAVING MAX(seq) IS NOT NULL ` +
          'ON CONFLICT(tenant, name) DO UPDATE SET high = MAX(high, excluded.high)',
        tenant,
        table,
        tenant,
      )
    }
    // Reserve canonical numeric suffixes of seeded upload/monitor tokens and
    // file tags so completed sessions and overwritten files never reuse them.
    for (const row of all<{ token: string }>(
      sql,
      'SELECT token FROM GraphUpload WHERE tenant = ?',
      tenant,
    )) {
      const n = suffixNumber(row.token, UPLOAD_TOKEN_RE)
      if (n !== null) upsertHigh(sql, tenant, 'GraphUpload', n)
    }
    for (const row of all<{ token: string }>(
      sql,
      'SELECT token FROM GraphMonitor WHERE tenant = ?',
      tenant,
    )) {
      const n = suffixNumber(row.token, MONITOR_TOKEN_RE)
      if (n !== null) upsertHigh(sql, tenant, 'GraphMonitor', n)
    }
    let maxTag = 0
    for (const row of all<{ etag: string; ctag: string }>(
      sql,
      'SELECT etag, ctag FROM GraphFile WHERE tenant = ?',
      tenant,
    )) {
      const e = suffixNumber(row.etag, TAG_RE)
      const c = suffixNumber(row.ctag, TAG_RE)
      if (e !== null && e > maxTag) maxTag = e
      if (c !== null && c > maxTag) maxTag = c
    }
    if (maxTag > 0) upsertHigh(sql, tenant, 'tag', maxTag)
    if (
      one(
        sql,
        'SELECT 1 FROM GraphFile WHERE tenant = ? GROUP BY drive, seq HAVING COUNT(*) > 1 LIMIT 1',
        tenant,
      ) !== null
    ) {
      throw new SeedError('duplicate GraphFile seq within the same drive')
    }
  },
  routes: onedriveRoutes,
}
