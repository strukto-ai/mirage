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

import { HTTP_URL } from '../core/api/constants.ts'
import { CONNECTION_PROVIDERS } from './constants.ts'
import { InvalidConnection } from './errors.ts'
import type { Connection, ConnectionProvider } from './types.ts'
import { validateConnection } from './validation.ts'

/** Return the default VFS for a provider that supports mounts. */
export function inferVfs(kind: string): string {
  if (CONNECTION_PROVIDERS.get(kind)?.mount === undefined)
    throw new InvalidConnection('connection provider has no default VFS')
  return kind
}

/** Expand only the public destination for workspace policy and binding. */
function connectionSource(
  kind: string,
  fields: Readonly<Record<string, unknown>>,
): { mcp: string } | { openapi: string } | { graphql: string } {
  if (kind === 'graphql' && typeof fields.base_url === 'string') return { graphql: fields.base_url }
  if (kind === 'mcp' && typeof fields.url === 'string') return { mcp: fields.url }
  if (kind === 'openapi' && typeof fields.spec === 'string') return { openapi: fields.spec }
  throw new InvalidConnection('connection does not match this source')
}

function account(
  name: string,
  connections: Readonly<Record<string, Connection>> | undefined,
): [Connection, ConnectionProvider] {
  const entry = connections && Object.hasOwn(connections, name) ? connections[name] : undefined
  if (!entry) throw new InvalidConnection(`unknown connection '${name}'`)
  return [entry, validateConnection(entry.type, entry.fields)]
}

function credentials(
  { type, fields }: Connection,
  provider: ConnectionProvider,
): Record<string, unknown> {
  if (type === 'github' && !Object.hasOwn(fields, 'token')) {
    return {
      app: Object.fromEntries(
        Object.entries(fields).map(([k, v]) => [k.slice(4), Array.isArray(v) ? [...v] : v]),
      ),
    }
  }
  const token = fields[provider.credential]
  if (!provider.authTypes) return { [provider.credential]: token }
  const auth = Object.fromEntries(
    Object.entries(fields)
      .filter(([key]) => key.startsWith('auth.'))
      .map(([key, value]) => [key.slice(5), value]),
  )
  return { auth: { type: provider.authTypes[0], token, ...auth } }
}

/** Resolve the backend and public settings for admission and binding. */
export function mountTarget<T>(
  name: string,
  kind: string,
  fields: Readonly<Record<string, unknown>>,
  vfs: unknown,
  config: Readonly<Record<string, T>>,
) {
  const backend = inferVfs(kind)
  if (vfs != null && vfs !== backend)
    throw new InvalidConnection(`connection '${name}' does not match this VFS`)
  const provider = CONNECTION_PROVIDERS.get(kind)
  if (Object.keys(config).some((key) => !provider?.mount?.includes(key)))
    throw new InvalidConnection('unsupported connection setting')
  const settings: Record<string, T | string> = { ...config }
  if (provider?.endpoints?.includes('url')) {
    if (typeof fields.url !== 'string') throw new InvalidConnection('missing connection URL')
    settings.url = fields.url
  }
  return { vfs: backend, config: settings }
}

/** Resolve the source and public settings for admission and binding. */
export function toolTarget<T>(
  name: string,
  kind: string,
  fields: Readonly<Record<string, unknown>>,
  source: string | Readonly<Record<string, unknown>>,
  config: Readonly<Record<string, T>>,
) {
  const provider = CONNECTION_PROVIDERS.get(kind)
  if (!provider) throw new InvalidConnection('invalid connection fields')
  const target: Readonly<Record<string, unknown>> =
    typeof source === 'string' ? connectionSource(source, fields) : source
  const document = target.graphql
  const expected =
    kind === 'graphql' &&
    typeof document === 'string' &&
    document.trim() &&
    !HTTP_URL.test(document.trim())
      ? { graphql: document }
      : provider.cli === undefined
        ? connectionSource(kind, fields)
        : { cli: provider.cli }
  if (
    Object.keys(target).length !== 1 ||
    !Object.entries(expected).every(([k, v]) => Object.hasOwn(target, k) && target[k] === v)
  )
    throw new InvalidConnection(`connection '${name}' does not match this source or destination`)
  if (Object.keys(config).some((key) => !provider.tool?.includes(key)))
    throw new InvalidConnection('unsupported connection setting')
  const settings: Record<string, T | string> = { ...config }
  if (provider.endpoints?.includes('base_url')) {
    if (typeof fields.base_url !== 'string')
      throw new InvalidConnection('missing connection base URL')
    settings.base_url = fields.base_url
  }
  return { source: expected, config: settings }
}

/** Resolve a mount's VFS and settings without changing the document. */
export function bindMount(
  name: string,
  connections: Readonly<Record<string, Connection>> | undefined,
  vfs: string | undefined,
  config: Readonly<Record<string, unknown>> = {},
): { vfs: string; config: Record<string, unknown> } {
  const [entry, provider] = account(name, connections)
  const target = mountTarget(name, entry.type, entry.fields, vfs, config)
  Object.assign(target.config, credentials(entry, provider))
  return target
}

/** Bind a tool only to its account CLI or pinned remote endpoint. */
export function bindTool(
  name: string,
  connections: Readonly<Record<string, Connection>> | undefined,
  source: string | Readonly<Record<string, unknown>>,
  config: Readonly<Record<string, unknown>> = {},
): {
  source: { cli: string } | { graphql: string } | { mcp: string } | { openapi: string }
  config: Record<string, unknown>
} {
  const [entry, provider] = account(name, connections)
  const target = toolTarget(name, entry.type, entry.fields, source, config)
  Object.assign(target.config, credentials(entry, provider))
  return target
}
