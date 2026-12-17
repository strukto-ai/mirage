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

import { HEADER_VALUE } from '../core/api/constants.ts'
import { isConfigPointer } from '../secrets/sources.ts'
import type { JsonValue } from '../types.ts'
import { CONNECTION_PROVIDERS } from './constants.ts'
import { InvalidConnection } from './errors.ts'
import type { ConnectionProvider } from './types.ts'

function endpoint(value: JsonValue | undefined): value is string {
  return (
    typeof value === 'string' &&
    !/\p{C}/u.test(value) &&
    /^https:\/\/[^/\\?#@%\s]+(?:\/[^\\?#\s]*)?$/.test(value) &&
    URL.canParse(value) &&
    new URL(value).port !== '0'
  )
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

/** Validate a public record that survived deletion of its credentials. */
export function validatePublicConnection(
  kind: string,
  fields: Readonly<Record<string, JsonValue>>,
): void {
  const keys = Object.keys(fields)
  if (kind === 'github' && keys.length) {
    githubApp(fields)
    return
  }
  const urls = providerEndpoints(kind, fields)
  if (keys.some((name) => !Object.hasOwn(urls, name))) {
    throw new InvalidConnection('invalid connection fields')
  }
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
  const endpoints = provider.endpoints ?? []
  if (
    Object.keys(fields).length !== endpoints.length + 1 ||
    !Object.hasOwn(fields, provider.credential) ||
    !endpoints.every((name) => Object.hasOwn(fields, name))
  ) {
    throw new InvalidConnection('invalid connection fields')
  }
  const token = fields[provider.credential]
  if (
    !(
      (typeof token === 'string' && HEADER_VALUE.test(token)) ||
      (allowPointers && isConfigPointer(token))
    )
  ) {
    throw new InvalidConnection('invalid connection token')
  }
  providerEndpoints(kind, fields)
  return provider
}
