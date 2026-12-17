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

import { NAME } from '../resources/constants.ts'
import { resolveConfigSecrets } from '../secrets/sources.ts'
import type { ResolvedSource } from '../secrets/types.ts'
import type { JsonValue } from '../types.ts'
import { isPlainObject } from '../utils/records.ts'
import type { Connection } from './types.ts'
import { validateConnection } from './validation.ts'

export function checkConnectionName(name: unknown): void {
  if (name != null && (typeof name !== 'string' || !NAME.test(name)))
    throw new Error('invalid connection name')
}

/** Check local declarations without reading any credential source. */
export function checkConnections(raw: unknown): void {
  if (!isPlainObject(raw)) throw new Error('connections must be a mapping')
  for (const [name, block] of Object.entries(raw)) {
    checkConnectionName(name)
    if (!isPlainObject(block) || typeof block.type !== 'string')
      throw new Error('a connection needs a provider type')
    const { type, ...fields } = block
    validateConnection(type, fields as Record<string, JsonValue>, true)
  }
}

/** Resolve a named account once for its mounts and tool registrations. */
export async function resolveConnections(
  declared: Readonly<Record<string, { type: string } & Record<string, unknown>>>,
  supplied: Readonly<Record<string, Connection>> | undefined,
  sources: Readonly<Record<string, ResolvedSource>> | undefined,
): Promise<Record<string, Connection>> {
  const accounts: Record<string, Connection> = { ...supplied }
  if (Object.keys(declared).some((name) => Object.hasOwn(accounts, name)))
    throw new Error('connection declared both in config and by the host')
  for (const [name, block] of Object.entries(declared)) {
    const { type, ...raw } = block
    const fields = (await resolveConfigSecrets(raw, sources, `connections.${name}`)) as Record<
      string,
      JsonValue
    >
    validateConnection(type, fields)
    accounts[name] = { type, fields }
  }
  return accounts
}
