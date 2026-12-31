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

import { cliSpecFor, knownCliNames } from '@struktoai/mirage-core/commands/cli/specs'
import { NAME as MCP_CLI } from '@struktoai/mirage-core/commands/cli/mcp/constants'
import { NAME as GRAPHQL_CLI } from '@struktoai/mirage-core/commands/cli/graphql/constants'
import { NAME as OPENAPI_CLI } from '@struktoai/mirage-core/commands/cli/openapi/constants'
import { GhConfig } from '@struktoai/mirage-core/core/github/config'
import { MCPConfig } from '@struktoai/mirage-core/core/mcp/config'
import { GraphQLConfig } from '@struktoai/mirage-core/core/graphql/config'
import { OpenAPIConfig } from '@struktoai/mirage-core/core/openapi/config'
import { MachineConfig } from '@struktoai/mirage-core/machine/config'
import { knownProviders, machineClass } from '@struktoai/mirage-core/machine/registry'
import { CONNECTION_PROVIDERS } from '@struktoai/mirage-core/auth/constants'
import type { EntryKind } from '@struktoai/mirage-core/resources/types'
import type { ConfigFields } from '@struktoai/mirage-core/runtime/config'
import {
  HOST,
  IN_PROCESS,
  REMOTE,
  SECRET_CONFIG_FIELDS,
} from '@struktoai/mirage-core/runtime/constants'
import {
  inProcessRuntimes,
  knownRuntimes,
  runtimeClass,
} from '@struktoai/mirage-core/runtime/table'
import type { JsonObject } from '@struktoai/mirage-core/types'
import { normalizedKey, snakeToCamel } from '@struktoai/mirage-core/utils/normalize'
import { isPlainObject } from '@struktoai/mirage-core/utils/records'
import * as z from '@struktoai/mirage-core/zod'
import { FIELD_NORMALIZERS } from '@struktoai/mirage-core/vfs/secrets'
import type { ServerHost } from '../routes.ts'
import type { Field, FieldType, TypeTable } from './types.ts'
import { compareCodePoints } from '@struktoai/mirage-core/stdlib/str'

type Schema = z.ZodType

function def(s: Schema): Record<string, unknown> {
  return (
    (s as unknown as { def?: Record<string, unknown> }).def ??
    (s as unknown as { _zod?: { def?: Record<string, unknown> } })._zod?.def ??
    {}
  )
}

/**
 * The schema under its optional, nullable and default wrappers, and the
 * default they give. A transform has no type of its own, so a pipe into one
 * is read as what goes in, and any other pipe as what comes out.
 */
function unwrap(s: Schema): { inner: Schema; fallback: unknown } {
  let fallback: unknown
  let at = s
  for (;;) {
    if (at instanceof z.ZodOptional || at instanceof z.ZodNullable) {
      at = at.unwrap() as Schema
      continue
    }
    if (at instanceof z.ZodDefault) {
      const d = def(at).defaultValue
      fallback = typeof d === 'function' ? (d as () => unknown)() : d
    }
    const pipe = def(at)
    if (pipe.type === 'pipe') {
      const out = pipe.out as Schema
      at = def(out).type === 'transform' ? (pipe.in as Schema) : out
      continue
    }
    const inner = def(at).innerType as Schema | undefined
    if (inner === undefined) return { inner: at, fallback }
    at = inner
  }
}

function meta(s: Schema): Record<string, unknown> {
  return s.meta() ?? {}
}

/** A key as a config file spells it: `mount_type` for `mountType`, and for itself. */
export function snakeName(key: string): string {
  return snakeToCamel(key).replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
}

/** `baseUrl` as a config writes it: `base_url`, or the schema's own rename, never an alias. */
function configName(camel: string, schema: Schema): string {
  const rename: Record<string, string> = FIELD_NORMALIZERS.get(schema)?.rename ?? {}
  const given = Object.entries(rename).find(([, to]) => to === camel)?.[0]
  const snake = given ?? snakeName(camel)
  return normalizedKey(snake, { rename }) === camel ? snake : camel
}

/**
 * A block with each entry as `written` gives it. Throws when two entries come
 * out under one name: a loader would take whichever is last.
 */
export function rewritten(
  block: JsonObject,
  written: (key: string, value: unknown) => [name: string, value: unknown],
): JsonObject {
  const from = new Map<string, string>()
  return Object.fromEntries(
    Object.entries(block).map(([key, value]) => {
      const entry = written(key, value)
      const first = from.get(entry[0])
      if (first !== undefined) throw new Error(`'${first}' and '${key}' name the same setting`)
      from.set(entry[0], key)
      return entry
    }),
  )
}

/**
 * A config as a config file writes it: each key, and those of its blocks,
 * under the name `typesOf` lists, whichever of its names it came under. A
 * key the schema lacks stays. Mirrors Python's `written_config`.
 */
export function writtenConfig(schema: Schema, config: JsonObject): JsonObject {
  const object = unwrap(schema).inner
  if (!(object instanceof z.ZodObject)) return config
  const shape = object.shape as Record<string, Schema>
  return rewritten(config, (key, value) => {
    const name = Object.hasOwn(shape, key) ? key : normalizedKey(key, FIELD_NORMALIZERS.get(object))
    const field = Object.hasOwn(shape, name) ? shape[name] : undefined
    if (field === undefined) return [key, value]
    return [configName(name, object), isPlainObject(value) ? writtenConfig(field, value) : value]
  })
}

/** The field type a config writes for a schema, with its options, or null for one it cannot write. */
function kindOf(inner: Schema): { type: FieldType; options?: string[] } | null {
  if (inner instanceof z.ZodString) return { type: 'string' }
  if (inner instanceof z.ZodNumber) return { type: 'number' }
  if (inner instanceof z.ZodBoolean) return { type: 'boolean' }
  if (inner instanceof z.ZodEnum) {
    return { type: 'string', options: (inner.options as unknown[]).map(String) }
  }
  if (inner instanceof z.ZodLiteral) {
    const values = [...(def(inner).values as unknown[])]
    return {
      type: values.every((v) => typeof v === 'number') ? 'number' : 'string',
      options: values.map(String),
    }
  }
  if (inner instanceof z.ZodArray && unwrap(inner.element as Schema).inner instanceof z.ZodString) {
    return { type: 'list' }
  }
  if (
    inner instanceof z.ZodUnion &&
    (def(inner).options as Schema[]).some((o) => unwrap(o).inner instanceof z.ZodString)
  ) {
    return { type: 'string' }
  }
  return null
}

/** A field as the form displays it. Only scalar defaults can travel on the wire, never a secret's. */
function described(
  name: string,
  kind: { type: FieldType; options?: readonly string[] | undefined },
  secret: boolean,
  required: boolean,
  description: unknown,
  fallback: unknown,
): Field {
  const field: Field = { name, type: kind.type, secret, required }
  if (kind.options !== undefined) field.options = [...kind.options]
  if (typeof description === 'string' && description !== '') field.description = description
  if (
    !secret &&
    (typeof fallback === 'string' || typeof fallback === 'number' || typeof fallback === 'boolean')
  ) {
    field.default = fallback
  }
  return field
}

/**
 * A config schema's fields as a config writes them: python spellings, a
 * nested block's fields as `block.field` in its `group`, and only the
 * fields a config can hold. Mirrors Python's `model_fields`.
 */
function modelFields(schema: Schema, group?: string): Field[] {
  const object = unwrap(schema).inner
  if (!(object instanceof z.ZodObject)) return []
  const out: Field[] = []
  for (const [camel, raw] of Object.entries(object.shape as Record<string, Schema>)) {
    const { inner, fallback } = unwrap(raw)
    const name = configName(camel, object)
    if (inner instanceof z.ZodObject) {
      for (const f of modelFields(inner, name)) out.push({ ...f, name: `${name}.${f.name}` })
      continue
    }
    const kind = kindOf(inner)
    if (kind === null) continue
    const field = described(
      name,
      kind,
      meta(inner).mirageSecret === true,
      !raw.safeParse(undefined).success,
      raw.description ?? inner.description ?? meta(inner).description,
      meta(raw).default ?? meta(inner).default ?? fallback,
    )
    if (group !== undefined) field.group = group
    out.push(field)
  }
  return out
}

/** Every VFS the host builds from a config schema, with its fields. */
async function vfsTypes({
  vfsSchemas: schemas,
}: Pick<ServerHost, 'vfsSchemas'>): Promise<TypeTable> {
  const out: TypeTable = {}
  for (const name of Object.keys(schemas).sort(compareCodePoints)) {
    const load = schemas[name]
    if (load !== undefined) out[name] = modelFields(await load())
  }
  return out
}

/** Connection settings and the credentials each provider accepts. */
function connectionTypes(): TypeTable {
  const out: TypeTable = {}
  for (const [kind, provider] of CONNECTION_PROVIDERS) {
    if (kind === 'github') {
      out[kind] = modelFields(GhConfig).filter(
        (f) => f.name === provider.credential || f.group === 'app',
      )
      continue
    }
    const fields = (provider.endpoints ?? []).map((name): Field => ({
      name,
      type: 'string',
      secret: false,
      required: true,
    }))
    if (provider.authTypes) {
      const auth = { type: 'string', secret: false, required: false, group: 'auth' } as const
      fields.push(
        {
          ...auth,
          name: 'auth.type',
          default: provider.authTypes[0],
          options: [...provider.authTypes],
        },
        { ...auth, name: 'auth.name' },
        { ...auth, name: 'auth.username' },
      )
    }
    fields.push({ name: provider.credential, type: 'string', secret: true, required: true })
    out[kind] = fields
  }
  return out
}

/**
 * Configuration fields for registered tool sources.
 * An MCP entry names its server by URL or command. The workspace tool
 * block names the machine that runs the command.
 */
function toolTypes(): TypeTable {
  const out: TypeTable = {
    [MCP_CLI]: modelFields(MCPConfig).filter((field) => field.name !== 'machine'),
    [GRAPHQL_CLI]: modelFields(GraphQLConfig),
    [OPENAPI_CLI]: modelFields(OpenAPIConfig).sort(
      (a, b) => Number(b.name === 'spec') - Number(a.name === 'spec'),
    ),
  }
  for (const name of knownCliNames()) {
    const model = cliSpecFor(name).configModel
    if (model instanceof z.ZodObject) out[name] = modelFields(model)
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => compareCodePoints(a, b)))
}

/** The fields a config takes, a map field left out as a form cannot write one. */
function configFields(config: ConfigFields): Field[] {
  const fields: Field[] = []
  for (const [camel, field] of Object.entries(config)) {
    if (field.type === 'map') continue
    const snake = snakeName(camel)
    fields.push(
      described(
        snake,
        { type: field.type, options: field.options },
        SECRET_CONFIG_FIELDS.has(snake),
        field.required ?? false,
        undefined,
        field.default,
      ),
    )
  }
  return fields
}

// The keys only a `remote` machine takes.
const REMOTE_KEYS: readonly string[] = ['url', 'api_key']

/**
 * Every machine provider and engine provider, with its fields: an
 * `in_process` machine's are those of each runtime it may run, none
 * required, a host's where this host registers its own programs, its
 * `sandbox` block's as `sandbox.<field>` in that group, and a `remote`
 * machine's the runtime it names and monty's.
 */
function machineTypes(): TypeTable {
  const captures: Field = { name: 'captures', type: 'list', secret: false, required: false }
  const inProcess = inProcessRuntimes()
  const engine = new Map<string, Field>()
  const monty = runtimeClass('monty')
  for (const name of inProcess) {
    for (const field of configFields(runtimeClass(name).configFields)) {
      if (runtimeClass(name) === monty && REMOTE_KEYS.includes(field.name)) continue
      if (!engine.has(field.name)) engine.set(field.name, { ...field, required: false })
    }
  }
  const out: TypeTable = {
    [IN_PROCESS]: [
      { name: 'runtime', type: 'string', secret: false, required: true, options: inProcess },
      ...engine.values(),
      captures,
    ],
    [REMOTE]: [
      { name: 'runtime', type: 'string', secret: false, required: true, options: ['monty'] },
      ...configFields(monty.configFields),
      captures,
    ],
  }
  if (knownRuntimes().includes('local')) {
    const sandbox = knownRuntimes().includes('sandlock')
      ? configFields(
          Object.fromEntries(
            Object.entries(runtimeClass('sandlock').configFields).filter(
              ([name]) => !(name in MachineConfig),
            ),
          ),
        ).map((field) => ({ ...field, name: `sandbox.${field.name}`, group: 'sandbox' }))
      : []
    out[HOST] = [...configFields(runtimeClass('local').configFields), ...sandbox, captures]
  }
  for (const provider of knownProviders())
    out[provider] = configFields(machineClass(provider).configFields)
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => compareCodePoints(a, b)))
}

const TYPES: Partial<
  Record<EntryKind, (host: Pick<ServerHost, 'vfsSchemas'>) => TypeTable | Promise<TypeTable>>
> = {
  connection: connectionTypes,
  vfs: vfsTypes,
  tool: toolTypes,
  machine: machineTypes,
}

/**
 * The types an entry of `kind` can be, each with its fields, read off
 * mirage's registries and config schemas; a VFS's off the schemas of the
 * ones `host` builds.
 */
export async function typesOf(
  kind: EntryKind,
  host: Pick<ServerHost, 'vfsSchemas'>,
): Promise<TypeTable> {
  const fields = TYPES[kind]
  if (fields === undefined) throw new Error(`${kind} entries have no types`)
  return fields(host)
}
