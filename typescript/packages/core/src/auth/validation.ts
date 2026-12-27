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

import { HEADER_NAME, HEADER_VALUE } from '../core/api/constants.ts'
import { isConfigPointer } from '../secrets/sources.ts'
import type { JsonValue } from '../types.ts'
import { CONNECTION_PROVIDERS } from './constants.ts'
import { InvalidConnection } from './errors.ts'
import { httpEndpoint } from './http.ts'
import type { ConnectionProvider } from './types.ts'

// Reserve routing, framing, browser-controlled and MCP transport headers.
const RESERVED_HEADERS = new Set(
  (
    'accept authorization connection cookie cookie2 date dnt expect forwarded ' +
    'host keep-alive last-event-id origin referer set-cookie te trailer ' +
    'transfer-encoding upgrade user-agent via x-method-override x-real-ip'
  ).split(' '),
)
const RESERVED_PREFIXES = [
  'accept-',
  'access-control-',
  'cf-',
  'content-',
  'mcp-',
  'proxy-',
  'sec-',
  'x-forwarded-',
  'x-http-',
  'x-original-',
  'x-rewrite-',
]

/** Check the custom header a credential may occupy. */
export function validateAuthHeader(name: string): void {
  const normalized = name.toLowerCase().replaceAll('_', '-')
  if (
    !HEADER_NAME.test(name) ||
    normalized.startsWith('-') ||
    RESERVED_HEADERS.has(normalized) ||
    RESERVED_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  )
    throw new InvalidConnection('header auth requires a safe auth.name')
}

function authFields(
  provider: ConnectionProvider,
  fields: Readonly<Record<string, JsonValue>>,
): Set<string> {
  if (!provider.authTypes) return new Set()
  const method = Object.hasOwn(fields, 'auth.type') ? fields['auth.type'] : provider.authTypes[0]
  if (typeof method !== 'string' || !provider.authTypes.includes(method))
    throw new InvalidConnection('invalid connection auth.type')
  const allowed = new Set(['auth.type'])
  if (method === 'header') {
    const name = fields['auth.name']
    if (typeof name !== 'string')
      throw new InvalidConnection('header auth requires a safe auth.name')
    validateAuthHeader(name)
    allowed.add('auth.name')
  } else if (method === 'basic') {
    const user = fields['auth.username']
    if (typeof user !== 'string' || !HEADER_VALUE.test(user) || user.includes(':'))
      throw new InvalidConnection('basic auth requires a valid auth.username')
    allowed.add('auth.username')
  }
  return allowed
}

function endpoint(value: JsonValue | undefined): value is string {
  const prefix = 'https://'
  if (typeof value !== 'string' || !value.startsWith(prefix)) return false
  if (value.includes('?') || value.includes('#') || value.includes('\\')) return false
  // URL parsers decode the host. Only the path may contain escapes.
  const [authority = ''] = value.slice(prefix.length).split('/', 1)
  return !authority.includes('%') && httpEndpoint(value) !== null
}

function positiveId(value: JsonValue | undefined): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function githubApp(fields: Readonly<Record<string, JsonValue>>): void {
  const appId = fields['app.app_id']
  const installation = fields['app.installation_id']
  const repos = fields['app.repositories']
  const allowed = ['app.app_id', 'app.installation_id', 'app.repositories']
  if (
    Object.keys(fields).some((name) => !allowed.includes(name)) ||
    !(positiveId(appId) || (typeof appId === 'string' && appId.trim())) ||
    !positiveId(installation)
  ) {
    throw new InvalidConnection('invalid GitHub App credentials')
  }
  if (
    Object.hasOwn(fields, 'app.repositories') &&
    (!Array.isArray(repos) ||
      !repos.length ||
      !repos.every((r) => typeof r === 'string' && r.trim()))
  ) {
    throw new InvalidConnection('invalid app.repositories')
  }
}

/** Read only the provider's public destinations before admission. */
export function providerEndpoints(
  kind: string,
  fields: Readonly<Record<string, JsonValue>>,
): Record<string, string> {
  const provider = CONNECTION_PROVIDERS.get(kind)
  if (!provider) throw new InvalidConnection('invalid connection fields')
  const urls: Record<string, string> = {}
  for (const name of provider.endpoints ?? []) {
    const url = fields[name]
    if (!endpoint(url)) {
      throw new InvalidConnection(
        name + ' must be an HTTPS URL without credentials, query or fragment',
      )
    }
    urls[name] = url
  }
  return urls
}

function validateSettings(kind: string, fields: Readonly<Record<string, JsonValue>>): void {
  const provider = CONNECTION_PROVIDERS.get(kind)
  if (!provider) throw new InvalidConnection('invalid connection fields')
  const urls = providerEndpoints(kind, fields)
  const allowed = authFields(provider, fields)
  if (Object.keys(fields).some((key) => !Object.hasOwn(urls, key) && !allowed.has(key)))
    throw new InvalidConnection('invalid connection fields')
}

/** Validate a public record that survived deletion of its credentials. */
export function validatePublicConnection(
  kind: string,
  fields: Readonly<Record<string, JsonValue>>,
): void {
  if (kind === 'github' && Object.keys(fields).length) githubApp(fields)
  else validateSettings(kind, fields)
}

/** Validate a connection, including its credentials, without quoting any of its values. */
export function validateConnection(
  kind: string,
  fields: Readonly<Record<string, JsonValue>>,
  allowPointers = false,
): ConnectionProvider {
  const provider = CONNECTION_PROVIDERS.get(kind)
  if (!provider) throw new InvalidConnection('invalid connection fields')
  if (kind === 'github' && !Object.hasOwn(fields, 'token')) {
    const { 'app.private_key': key, ...settings } = fields
    if (!((typeof key === 'string' && key.trim()) || (allowPointers && isConfigPointer(key)))) {
      throw new InvalidConnection('invalid GitHub App credentials')
    }
    githubApp(settings)
    return provider
  }
  const urls = providerEndpoints(kind, fields)
  validateCredential(
    provider,
    Object.fromEntries(Object.entries(fields).filter(([key]) => !Object.hasOwn(urls, key))),
    allowPointers,
  )
  return provider
}

/** Basic encodes the password before it reaches the header. */
export function validateToken(token: unknown, scheme: unknown, allowPointers = false): void {
  if (allowPointers && isConfigPointer(token)) return
  if (typeof token !== 'string' || (scheme !== 'basic' && !HEADER_VALUE.test(token)))
    throw new InvalidConnection('invalid connection token')
}

/** Validate a token and its authentication settings independently of URLs. */
export function validateCredential(
  provider: ConnectionProvider,
  fields: Readonly<Record<string, JsonValue>>,
  allowPointers: boolean,
): void {
  if (!Object.hasOwn(fields, provider.credential))
    throw new InvalidConnection('invalid connection fields')
  validateToken(fields[provider.credential], fields['auth.type'], allowPointers)
  const allowed = authFields(provider, fields)
  if (Object.keys(fields).some((key) => key !== provider.credential && !allowed.has(key)))
    throw new InvalidConnection('invalid connection fields')
}
