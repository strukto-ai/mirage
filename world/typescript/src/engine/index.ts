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

export { ANNOUNCE_RE, announceFor, emit } from './announce.ts'
export type { Arm, RowsWritten, Sim, Runtime } from './base.ts'
export { advertiseHost, authorityHost, bindHost } from './bind.ts'
export { Clock, TICK_MS } from './clock.ts'
export { parseConfig } from './config.ts'
export type { SimConfig } from './config.ts'
export { SimworldError, ResetBodyError, RouteError, TenantError, SeedError } from './errors.ts'
export {
  checkFixtureName,
  emptyRoot,
  filesUnder,
  loadFixture,
  schemaBeside,
  writeFixture,
} from './fixture.ts'
export { arr, isObject, num, obj, str } from './json.ts'
export { Minter, idBytes } from './mint.ts'
export { checkArgv, parseFixture, parseFixtureRoot, parsePort } from './port.ts'
export { parseRange, rangeReply } from './range.ts'
export { Router, route } from './route.ts'
export type { Ctx, Handler, Route } from './route.ts'
export {
  DEFAULT_RUN,
  DEFAULT_TENANT,
  RUN_QUERY,
  TENANT_QUERY,
  checkName,
  hasBearer,
  headerOf,
  resolveIdentity,
  splitRunPath,
} from './tenant.ts'
export type { Headers } from './tenant.ts'
export { counted, quoted, readSchema, tablesOf } from './schema.ts'
export type { Column, Table } from './schema.ts'
export { serve, start, stopWithStdin } from './serve.ts'
export {
  BYTES,
  all,
  bytes,
  count,
  create,
  exec,
  first,
  insert,
  matched,
  one,
  open,
  remove,
  select,
  stmt,
  transaction,
  update,
} from './sql.ts'
export type { Cell } from './sql.ts'
export type { Started } from './serve.ts'
export { basename, dirname, encodePath, rstripSlash, stripSlash } from './slash.ts'
export type { Announce, JsonValue, Reply } from './types.ts'
export { unroutedLine } from './unrouted.ts'
export { holdsWords, plainWords, stem, wholeWordHit } from './words.ts'
