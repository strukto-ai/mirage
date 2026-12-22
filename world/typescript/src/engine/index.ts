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

export { ANNOUNCE_RE, ANNOUNCE_SUFFIX, announceFor, emit } from './announce.ts'
export { RunState, makePool, makeState } from './base.ts'
export type { Arm, RowsWritten, Sim, Runtime, TenantState } from './base.ts'
export {
  DEFAULT_ADVERTISE_HOST,
  DEFAULT_BIND_HOST,
  advertiseHost,
  authorityHost,
  bindHost,
} from './bind.ts'
export { clearTenants, untenanted } from './clear.ts'
export { Clock, TICK_MS } from './clock.ts'
export { parseConfig } from './config.ts'
export type { SimConfig } from './config.ts'
export { RunPool } from './db.ts'
export type { PoolOptions } from './db.ts'
export {
  FaultError,
  FixtureError,
  ProfileError,
  SimworldError,
  ResetBodyError,
  RouteError,
  TenantError,
  SeedError,
} from './errors.ts'
export { matchesTarget } from './fault.ts'
export type { RequestTarget } from './fault.ts'
export {
  DEFAULT_FIXTURE,
  SCHEMA_PIN,
  TABLE_SUFFIX,
  checkFixtureName,
  emptyRoot,
  filesUnder,
  fixturePath,
  loadFixture,
  schemaBeside,
  schemaDigest,
  writeFixture,
} from './fixture.ts'
export {
  HEALTH_PATH,
  KEEP_ALIVE_TIMEOUT_MS,
  RESET_PATH,
  createHttpServer,
  makeRuntime,
  parseBody,
} from './http.ts'
export { Minter, idBytes } from './mint.ts'
export { checkArgv, parseFixture, parseFixtureRoot, parseFlagPort, parsePort } from './port.ts'
export { DEFAULT_CHUNK_BYTES, PROFILE_PATH, Profile, parseProfileBody } from './profile.ts'
export type {
  DeliverySpec,
  ProfileDocument,
  ReservedOrdinal,
  ResolvedDelivery,
  RouteProfileSpec,
} from './profile.ts'
export { parseRange, rangeHeaderOf, rangeReply } from './range.ts'
export type { ByteRange } from './range.ts'
export {
  REQUESTS_PATH,
  RequestHandle,
  Requests,
  RequestsBodyError,
  parseRequestsBody,
} from './request.ts'
export type {
  RequestOutcome,
  RequestReport,
  RequestSource,
  RequestSummary,
  RequestsResponse,
} from './request.ts'
export { Router, compilePath, route } from './route.ts'
export type { Ctx, Handler, Route, Matched } from './route.ts'
export { applyReset, defaultTenantsOf, parseResetBody, withPathRun } from './reset.ts'
export {
  DEFAULT_RUN,
  DEFAULT_TENANT,
  RUN_HEADER,
  RUN_PREFIX,
  RUN_QUERY,
  TENANT_FIELD,
  TENANT_HEADER,
  TENANT_QUERY,
  checkName,
  resolveIdentity,
  resolveRun,
  resolveTenant,
  runId,
  splitRunPath,
} from './tenant.ts'
export type { Headers } from './tenant.ts'
export { counted, readSchema, tablesOf } from './schema.ts'
export type { Column, Link, Table } from './schema.ts'
export { SEQ_FIELD, seedFixture } from './seed.ts'
export type { SeedOptions } from './seed.ts'
export { serve, start, stopWithStdin } from './serve.ts'
export type { StartOptions } from './serve.ts'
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
export { rstripSlash, stripSlash } from './slash.ts'
export type {
  Announce,
  JsonValue,
  MintSharing,
  Reply,
  ResetRequest,
  ResetResponse,
  RouteMatch,
  TenantKind,
  SeedReport,
  World,
} from './types.ts'
export { unrouted, unroutedLine } from './unrouted.ts'
export { holdsWords, plainWords, stem } from './words.ts'
