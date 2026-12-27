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

import { OAuthConfig, carriesCredentials } from './oauth/config.ts'
import { configHoldsPointer, isConfigPointer } from '../secrets/sources.ts'
import type { JsonValue } from '../types.ts'
import { isPlainObject } from '../utils/records.ts'
import { CONNECTION_PROVIDERS } from './constants.ts'
import { InvalidConnection } from './errors.ts'
import {
  validateAuthHeader,
  validateConnection,
  validateCredential,
  validateToken,
} from './validation.ts'

const CLI_PROVIDERS = new Map<string, string>()
for (const [kind, provider] of CONNECTION_PROVIDERS) {
  if (provider.cli !== undefined) CLI_PROVIDERS.set(provider.cli, kind)
}

function checkGrant(kind: string, fields: Record<string, unknown>): void {
  // Check the same grant schema before any store I/O. Leave pointers in
  // the original input for the ordinary config resolver.
  const settings = { ...fields }
  for (const key of ['client_secret', 'refresh_token']) {
    if (isConfigPointer(settings[key])) settings[key] = '<unresolved>'
  }
  const grant = OAuthConfig.safeParse(settings)
  if (!grant.success) throw new InvalidConnection('invalid OAuth 2 credentials')
  if (kind !== 'mcp' && !grant.data.token_url)
    throw new InvalidConnection('OAuth 2 requires a client ID and token URL')
}

function checkMcpUrl(value: unknown): void {
  if (typeof value !== 'string' || !carriesCredentials(value))
    throw new InvalidConnection('MCP auth requires HTTPS or a local HTTP URL')
}

/** Check a resolved SDK credential as strictly as a literal. */
export function validateResolvedAuth(name: string, config: Record<string, unknown>): void {
  const kind = CLI_PROVIDERS.get(name) ?? name
  const provider = CONNECTION_PROVIDERS.get(kind)
  if (!provider) return
  if (kind === 'github' && isPlainObject(config.app)) {
    const privateKey = config.app.private_key
    if (typeof privateKey !== 'string' || !privateKey.trim())
      throw new InvalidConnection('invalid GitHub App credentials')
    return
  }
  const settings = provider.authTypes ? config.auth : config
  const key = provider.credential
  if (isPlainObject(settings) && Object.hasOwn(settings, key))
    validateToken(settings[key], provider.authTypes ? settings.type : undefined)
}

function authenticated(
  kind: string,
  auth: unknown,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const provider = CONNECTION_PROVIDERS.get(kind)
  if (
    !provider ||
    !isPlainObject(auth) ||
    !Object.hasOwn(auth, 'type') ||
    typeof auth.type !== 'string'
  )
    throw new InvalidConnection('invalid auth for this provider')
  if (
    ['auth', 'oauth', 'app', 'token', 'api_key', 'apiKey', 'headers', 'connection'].some((key) =>
      Object.hasOwn(config, key),
    )
  )
    throw new InvalidConnection('auth cannot be combined with other credentials')
  const { type: scheme, ...fields } = auth as Record<string, JsonValue>
  if (scheme === 'github_app' && kind === 'github') {
    const { permissions = {}, ...app } = fields
    if (
      !isPlainObject(permissions) ||
      isConfigPointer(permissions) ||
      Object.values(permissions).some((value) => typeof value !== 'string')
    )
      throw new InvalidConnection('invalid GitHub App permissions')
    validateConnection(
      kind,
      Object.fromEntries(Object.entries(app).map(([k, v]) => [`app.${k}`, v])),
      true,
    )
    return { ...config, app: fields }
  }
  if (!provider.authTypes) {
    if (scheme !== provider.credential)
      throw new InvalidConnection('auth type does not match this provider')
    validateCredential(provider, fields, true)
    return { ...config, ...fields }
  }
  if (scheme === 'oauth2') {
    checkGrant(kind, fields)
    return { ...config, oauth: fields }
  }
  validateCredential(
    provider,
    Object.fromEntries(
      Object.entries(auth).map(([k, v]) => [k === 'token' ? k : `auth.${k}`, v as JsonValue]),
    ),
    true,
  )
  return { ...config, auth: { ...auth } }
}

/** Whether the SDK would translate this mount's auth before construction. */
export function sdkMountAuth(name: string, config: Record<string, unknown>): boolean {
  const provider = CONNECTION_PROVIDERS.get(name)
  if (!provider?.mount || !Object.hasOwn(config, 'auth')) return false
  // Native MCP auth is already a backend field, including on the wire.
  return (
    !provider.authTypes ||
    (isPlainObject(config.auth) &&
      (config.auth.type === 'oauth2' || Object.hasOwn(config.auth, 'client_id')))
  )
}

/** Keep fetched credentials out of the public fields saved in snapshots. */
export function validateHttpAuthInput(config: Record<string, unknown>): void {
  const { auth, oauth, url } = config
  const fields: Record<string, unknown> = { url }
  if (isPlainObject(auth)) {
    const { type, name, username } = auth
    Object.assign(fields, { type, name, username })
    if (type === 'header' && typeof name === 'string') validateAuthHeader(name)
  }
  if (isPlainObject(oauth)) {
    const { client_id, token_url, scope } = oauth
    Object.assign(fields, { client_id, token_url, scope })
  }
  if (configHoldsPointer(fields))
    throw new InvalidConnection('HTTP endpoints and auth metadata must be public')
}

/** Translate only the registered provider's SDK auth into backend fields. */
export function vfsInput(name: string, config: Record<string, unknown>): Record<string, unknown> {
  if (!sdkMountAuth(name, config)) {
    if (name === 'mcp') validateHttpAuthInput(config)
    return config
  }
  const { auth, ...settings } = config
  if (auth == null) return settings
  if (name === 'mcp') checkMcpUrl(settings.url)
  return authenticated(name, auth, settings)
}

/** Direct constructors require resolved credentials. Builders can resolve secret pointers. */
export function resolvedVfsInput(
  name: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const fields = vfsInput(name, config)
  if (config.auth != null) validateResolvedAuth(name, fields)
  return fields
}

/** Normalize an SDK registration before validating the tool document. */
export function toolInput<T extends { source: unknown; auth?: unknown; config?: unknown }>(
  block: T,
): Omit<T, 'auth'> {
  if (!isPlainObject(block) || !Object.hasOwn(block, 'auth')) return block
  const { auth, ...out } = block
  if (auth == null) return out
  if (Object.hasOwn(block, 'connection')) throw new InvalidConnection('give auth or a connection')
  const { source, config = {} } = out
  const entries = isPlainObject(source) ? Object.entries(source) : []
  const entry = entries[0]
  if (!entry || entries.length !== 1 || !isPlainObject(config))
    throw new InvalidConnection('auth requires a tool source and config mapping')
  const [field, target] = entry
  if (typeof target !== 'string') throw new InvalidConnection('auth requires a public tool source')
  const kind =
    field === 'cli'
      ? CLI_PROVIDERS.get(target)
      : ['mcp', 'openapi', 'graphql'].includes(field)
        ? field
        : undefined
  if (kind === undefined) throw new InvalidConnection('this tool source does not take auth')
  if (kind === 'mcp') checkMcpUrl(target)
  return { ...out, config: authenticated(kind, auth, config) }
}
