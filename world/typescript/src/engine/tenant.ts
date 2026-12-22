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

import { randomUUID } from 'node:crypto'
import type { SimConfig } from './config.ts'
import { TenantError } from './errors.ts'
import type { TenantKind } from './types.ts'

const RUN_HEADER = 'x-simworld-run'
export const TENANT_HEADER = 'x-simworld-tenant'
export const RUN_QUERY = '_run'
export const TENANT_QUERY = '_tenant'
export const RUN_PREFIX = '_run'
export const DEFAULT_RUN = 'default'
export const DEFAULT_TENANT = 'default'
export const TENANT_FIELD = 'tenant'

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export type Headers = Record<string, string | string[] | undefined>

// Python mints run ids as uuid4().hex[:8]; TypeScript minted `${pid}-${now}`,
// which is a different alphabet and a different length. That id lands in
// bucket and collection names, so the two hosts were not naming the same
// things. One spelling, both languages.
export function runId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 8)
}

/** The header `name`'s first value, undefined when it is absent or empty. */
export function headerOf(headers: Headers, name: string): string | undefined {
  const raw = headers[name]
  if (raw === undefined) return undefined
  const one = Array.isArray(raw) ? raw[0] : raw
  return one === undefined || one === '' ? undefined : one
}

// Whether a request carries a bearer token at all. The tenant is resolved from
// this same header, but a MISSING one still has to be the vendor's 401 rather
// than a silent fall back to the default account: a client that forgot to
// authenticate must be told.
export function hasBearer(headers: Headers): boolean {
  const auth = headerOf(headers, 'authorization') ?? ''
  return auth.startsWith('Bearer ') && auth.length > 'Bearer '.length
}

function bearer(headers: Headers): string | undefined {
  const auth = headerOf(headers, 'authorization')
  if (auth === undefined) return undefined
  const m = /^Bearer\s+(\S+)$/i.exec(auth)
  return m === null ? undefined : m[1]
}

export function checkName(kind: string, value: string): string {
  if (!NAME_RE.test(value)) throw new TenantError(`invalid ${kind} name: ${JSON.stringify(value)}`)
  return value
}

// decodeURIComponent throws a URIError on a malformed escape (`/_run/%ZZ`),
// which is caller-controlled input and so must arrive as the same 400 an
// illegal NAME gets. Left as a URIError it reached the internal 500 envelope,
// which reports a sim bug for a typed URL.
function decodeRun(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new TenantError(`invalid run name: ${JSON.stringify(raw)}`)
  }
}

// The run also rides the URL, as a LEADING PATH SEGMENT, and that is the
// spelling a harness can actually use. The header and the query parameter are
// only reachable by a caller that builds its own requests; every mount here
// hands its base URL to a vendor SDK and never sees the request again, so
// neither survives the trip. A path prefix does, because it is just part of
// the base URL: `http://host/_run/<id>/v1` needs nothing of the client.
// Returns the run it stripped, if any, and the path the router should match.
export function splitRunPath(pathname: string): { run?: string; path: string } {
  const parts = pathname.split('/')
  if (parts.length < 3 || parts[1] !== RUN_PREFIX) return { path: pathname }
  const run = checkName('run', decodeRun(parts[2] ?? ''))
  const rest = parts.slice(3).join('/')
  return { run, path: rest === '' ? '/' : `/${rest}` }
}

// A run is its own SQLite file, so it is resolved before any query runs
// and never reaches a WHERE clause. The path segment wins over the header and
// the query because it is the one a mount can carry, so a base URL naming a
// run cannot be overridden by an ambient header the caller forgot to drop.
function resolveRun(headers: Headers, url: URL, fromPath?: string, fromToken?: string): string {
  if (fromPath !== undefined) return fromPath
  const raw = headerOf(headers, RUN_HEADER) ?? url.searchParams.get(RUN_QUERY) ?? undefined
  return raw === undefined || raw === ''
    ? fromToken === undefined
      ? DEFAULT_RUN
      : checkName('run', fromToken)
    : checkName('run', raw)
}

// A tenant is a column inside one run file. The bearer fallback is what
// lets a sim whose vendor partitions by token (notion's workspace) keep
// answering on its real header instead of growing a simworld-only one, and it is
// OPT-IN per sim rather than implied by `pk-column`. Reading it from every
// pk-column sim meant an ordinary `Authorization: Bearer <token>` silently
// selected an unseeded tenant and every read 404'd, which is a worse answer
// than the 401 the real vendor gives: trello and linear are partitioned by the
// mount, not by the token, and neither has any use for it.
// A vendor whose token carries an ACTOR TYPE in front of the install identity
// needs the type stripped before the rest can name a tenant. Slack is the case:
// one workspace is reached with `xoxb-<id>` for most methods and `xoxp-<id>`
// for search.*, so using the raw bearer would split one workspace across two
// tenants and every search would read an empty one. The pattern's first capture
// group is the tenant; a token that does not match falls back to the default,
// exactly as an illegal one does.
function tenantFromToken(token: string, pattern: string): string | undefined {
  if (pattern === '') return token
  const m = new RegExp(pattern).exec(token)
  return m === null ? undefined : m[1]
}

function resolveTenant(
  headers: Headers,
  url: URL,
  kind: TenantKind,
  fromBearer = false,
  tokenPattern = '',
  requestToken?: string,
  credentialTenant?: string,
): string {
  if (kind === 'none') return DEFAULT_TENANT
  const named = headerOf(headers, TENANT_HEADER) ?? url.searchParams.get(TENANT_QUERY) ?? undefined
  if (named !== undefined && named !== '') return checkName('tenant', named)
  if (credentialTenant !== undefined) return checkName('tenant', credentialTenant)
  if (!fromBearer) return DEFAULT_TENANT
  // The bearer is a FALLBACK, not a request. A caller that spells the simworld
  // header or the query parameter has asked for a tenant and gets told when the
  // name is illegal; a vendor auth header that happens to be a Bearer has asked
  // for nothing, so a token that is not a legal name selects the default rather
  // than failing the request. Throwing here reached the 500 envelope from
  // OUTSIDE the reset try/catch, so `Authorization: Bearer a/b` answered 500 on
  // every route of every pk-column sim, where the sims it replaces answered
  // their own 401.
  const raw = bearer(headers) ?? requestToken
  if (raw === undefined) return DEFAULT_TENANT
  const token = tenantFromToken(raw, tokenPattern)
  return token !== undefined && NAME_RE.test(token) ? token : DEFAULT_TENANT
}

function authToken(headers: Headers): string | undefined {
  const auth = headerOf(headers, 'authorization')
  return /^(?:Bearer|token)\s+(\S+)$/i.exec(auth ?? '')?.[1]
}

// Opt-in credential transport: named captures keep the private run separate
// from a vendor-visible tenant. Explicit path/header/query selectors win.
export function resolveIdentity(
  config: SimConfig,
  headers: Headers,
  url: URL,
  fromPath?: string,
  requestToken?: string,
): { run: string; tenant: string } {
  const token = authToken(headers) ?? requestToken
  const groups =
    config.runTokenPattern === '' || token === undefined
      ? undefined
      : new RegExp(config.runTokenPattern).exec(token)?.groups
  return {
    run: resolveRun(headers, url, fromPath, groups?.run),
    tenant: resolveTenant(
      headers,
      url,
      config.tenantKind,
      config.tenantFromBearer,
      config.tenantTokenPattern,
      requestToken,
      groups?.tenant ?? (config.tenantHeader ? headerOf(headers, config.tenantHeader) : undefined),
    ),
  }
}

function patternCapturesTenant(pattern: string): boolean {
  const groups = new RegExp(`(?:${pattern})|`).exec('')?.groups
  return groups !== undefined && Object.hasOwn(groups, 'tenant')
}

// Whether `resolveIdentity` could change its `(run, tenant)` result if a
// non-undefined `requestToken` were supplied from the request body. Shares the
// exact selector precedence with `resolveIdentity` and `resolveTenant` (in
// particular `Authorization: token ...` satisfies `authToken` but NOT `bearer`,
// and a run-only `runTokenPattern` cannot supply `groups.tenant`).
export function identityNeedsRequestToken(
  config: SimConfig,
  headers: Headers,
  url: URL,
  fromPath?: string,
): boolean {
  const fromAuth = authToken(headers)
  const groupsFromAuth =
    config.runTokenPattern === '' || fromAuth === undefined
      ? undefined
      : new RegExp(config.runTokenPattern).exec(fromAuth)?.groups
  const groupsCouldUseRequestToken = config.runTokenPattern !== '' && fromAuth === undefined
  const hasExplicitRun =
    fromPath !== undefined ||
    headerOf(headers, RUN_HEADER) !== undefined ||
    (url.searchParams.get(RUN_QUERY) ?? '') !== ''
  if (groupsCouldUseRequestToken && !hasExplicitRun) return true
  if (config.tenantKind === 'none') return false
  const hasSimworldTenant =
    headerOf(headers, TENANT_HEADER) !== undefined ||
    (url.searchParams.get(TENANT_QUERY) ?? '') !== ''
  if (hasSimworldTenant) return false
  if (groupsCouldUseRequestToken && patternCapturesTenant(config.runTokenPattern)) return true
  const hasVendorTenant =
    groupsFromAuth?.tenant !== undefined ||
    (config.tenantHeader !== '' && headerOf(headers, config.tenantHeader) !== undefined)
  if (hasVendorTenant) return false
  return config.tenantFromBearer && bearer(headers) === undefined
}
