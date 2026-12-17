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

import type { WorkspaceConfig } from '@struktoai/mirage-core/config'
import { resolveConnections } from '@struktoai/mirage-core/connections/config'
import { InvalidConnection } from '@struktoai/mirage-core/connections/errors'
import type { Connection } from '@struktoai/mirage-core/connections/types'
import type { ResourceStore } from '@struktoai/mirage-core/resources/base'
import { ENTRY_KINDS, NAME, STRUKTO } from '@struktoai/mirage-core/resources/constants'
import { ResourceError } from '@struktoai/mirage-core/resources/errors'
import type { Fields, RevealedEntry } from '@struktoai/mirage-core/resources/types'
import type { SecretSource } from '@struktoai/mirage-core/secrets/config'
import { SecretsError } from '@struktoai/mirage-core/secrets/errors'
import { isConfigPointer } from '@struktoai/mirage-core/secrets/sources'
import type { ResolvedSecret } from '@struktoai/mirage-core/secrets/types'
import type { JsonValue } from '@struktoai/mirage-core/types'
import * as z from '@struktoai/mirage-core/zod'
import { checkConfig } from '../schemas.ts'

/** The `strukto` secrets source's config: the fields of each saved entry a workspace's config names, the sealed ones opened. */
export const StruktoSourceConfig = z.object({
  entries: z.record(z.string(), z.record(z.string(), z.string())),
})
export type StruktoSourceConfig = z.infer<typeof StruktoSourceConfig>

/** The fields of the saved entry `ref`, as a workspace was handed them. */
export function fetchStrukto(config: StruktoSourceConfig, ref: string): Promise<ResolvedSecret> {
  const fields = Object.hasOwn(config.entries, ref) ? config.entries[ref] : undefined
  if (fields === undefined) return Promise.reject(new SecretsError(`no saved entry named '${ref}'`))
  return Promise.resolve({ fields })
}

/** A saved value as a secret's field holds it: a string as it is, anything else as JSON. */
function flat(value: JsonValue): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** `value` with each `{from: strukto, ref, key}` that names a plain field replaced by the field's value, its type kept. */
function inline(value: unknown, plain: ReadonlyMap<string, Fields>): unknown {
  if (Array.isArray(value)) return value.map((item) => inline(item, plain))
  if (value === null || typeof value !== 'object') return value
  const o = value as Record<string, unknown>
  if (isConfigPointer(o)) {
    const fields = typeof o.ref === 'string' ? plain.get(o.ref) : undefined
    const key = o.key as string
    if (o.from === STRUKTO && fields !== undefined && Object.hasOwn(fields, key)) return fields[key]
    return o
  }
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, inline(v, plain)]))
}

/**
 * The config to build, with the saved entries its `{from: strukto, ref,
 * key}` pointers name filled in. A pointer at a plain field becomes the
 * field's value, so a list stays a list; one at a sealed field, and a managed
 * `env` entry at any field, reads it from the `strukto` source, declared here
 * with each entry's fields and the sealed ones opened, as mirage reads any
 * secret's. Throws a ResourceError for a name not saved as a VFS, tool or
 * machine, or a saved value its field cannot take.
 */
export async function withEntries(
  store: ResourceStore,
  written: Record<string, JsonValue>,
  refs: readonly string[],
): Promise<WorkspaceConfig> {
  const { inlined, sources } = await openEntries(store, written, refs)
  let cfg: WorkspaceConfig
  try {
    cfg = checkConfig(inlined)
  } catch (e) {
    throw new ResourceError('invalid', (e as Error).message)
  }
  return { ...cfg, secrets: { ...(cfg.secrets ?? {}), ...sources } }
}

/**
 * Check every destination before fetching credentials from host sources.
 * Workspace declarations must never override a saved credential's source.
 */
export async function openConnections(
  store: ResourceStore,
  refs: readonly string[],
  targets: ReadonlyMap<string, Record<string, string>>,
): Promise<Record<string, Connection>> {
  const declared: Record<string, Fields & { type: string }> = {}
  for (const name of refs) {
    try {
      const entry = await store.revealEntry('connection', name)
      const approved = targets.get(name)
      if (
        approved &&
        Object.entries(approved).some(
          ([key, value]) => (key === 'type' ? entry.type : entry.fields[key]) !== value,
        )
      ) {
        throw new ResourceError('invalid', 'connection destination changed during admission')
      }
      declared[name] = { ...entry.fields, ...entry.sealed, type: entry.type }
    } catch (e) {
      if (!(e instanceof ResourceError) || e.code !== 'not_found') throw e
      throw new ResourceError('invalid', `unknown connection '${name}'`)
    }
  }
  try {
    return await resolveConnections(declared, undefined, undefined)
  } catch (e) {
    if (!(e instanceof SecretsError || e instanceof InvalidConnection)) throw e
    throw new ResourceError('invalid', 'cannot resolve saved connection credentials')
  }
}

/** Open only the entry named by a field pointer. */
async function savedEntry(store: ResourceStore, ref: string): Promise<RevealedEntry> {
  if (NAME.test(ref)) {
    // Preserve the last matching kind if files were created by hand.
    for (const kind of [...ENTRY_KINDS].reverse()) {
      if (kind === 'connection') continue
      try {
        return await store.revealEntry(kind, ref)
      } catch (err) {
        if (!(err instanceof ResourceError) || err.code !== 'not_found') throw err
      }
    }
  }
  throw new ResourceError('invalid', `${ref} is not saved as a VFS, tool or machine`)
}

/** Inline plain fields and keep sealed fields in a separate secret source. */
export async function openEntries(
  store: ResourceStore,
  written: Record<string, JsonValue>,
  refs: readonly string[],
): Promise<{ inlined: Record<string, JsonValue>; sources: Record<string, SecretSource> }> {
  const plain = new Map<string, Fields>()
  const opened: Record<string, Record<string, string>> = {}
  for (const ref of refs) {
    const entry = await savedEntry(store, ref)
    plain.set(ref, entry.fields)
    const every = { ...entry.fields, ...entry.sealed }
    opened[ref] = Object.fromEntries(Object.entries(every).map(([k, v]) => [k, flat(v)]))
  }
  return {
    inlined: inline(written, plain) as Record<string, JsonValue>,
    sources: { [STRUKTO]: { source: STRUKTO, config: { entries: opened } } },
  }
}
