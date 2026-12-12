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

import { SeedError } from './kit/errors.ts'
import { SCHEMA_PIN, TABLE_SUFFIX, schemaDigest } from './kit/fixture.ts'
import { SEQ_FIELD, rootModel } from './kit/seed.ts'
import type { Dmmf, DmmfField, DmmfModel } from './kit/seed.ts'
import { TENANT_FIELD } from './kit/tenant.ts'
import type { KitConfig } from './kit/config.ts'

// What a service's README.md is written from: its schema, and the names its
// fake gives the tables.
export interface Described {
  config: KitConfig
  dmmf: Dmmf
  seedRoots?: Record<string, string>
}

// A column's type as a Hugging Face dataset card names it. A binary column is
// base64 text in a JSONL row, so the card types it as a string.
const TYPES: Record<string, [string, string]> = {
  String: ['string', 'string'],
  Int: ['int64', 'int64'],
  BigInt: ['int64', 'int64'],
  Float: ['float64', 'float64'],
  Boolean: ['bool', 'bool'],
  Bytes: ['binary', 'string'],
}

function typeOf(field: DmmfField): [string, string] {
  const known = TYPES[field.type]
  if (known === undefined) throw new SeedError(`no data type for a ${field.type} column`)
  return known
}

function resolves(fake: Described, key: string, model: DmmfModel): boolean {
  try {
    return rootModel(fake.dmmf, key, fake.seedRoots ?? {}).name === model.name
  } catch (err: unknown) {
    if (err instanceof SeedError) return false
    throw err
  }
}

// The tables a model's rows are read from: the names its fake declares, or
// the model's own name in the plural.
function tablesOf(fake: Described, model: DmmfModel): string[] {
  const declared = Object.entries(fake.seedRoots ?? {})
    .filter(([, name]) => name === model.name)
    .map(([key]) => key)
  if (declared.length > 0) return declared
  const base = model.name.charAt(0).toLowerCase() + model.name.slice(1)
  const plural = base.endsWith('y') ? `${base.slice(0, -1)}ies` : `${base}s`
  return [[plural, `${base}s`, base].find((key) => resolves(fake, key, model)) ?? base]
}

function modelOf(dmmf: Dmmf, name: string): DmmfModel {
  const found = dmmf.datamodel.models.find((m) => m.name === name)
  if (found === undefined) throw new SeedError(`no model ${name} in schema`)
  return found
}

function columns(model: DmmfModel): DmmfField[] {
  return model.fields.filter((f) => f.kind !== 'object' && f.name !== TENANT_FIELD)
}

function keyOf(model: DmmfModel): string[] {
  const named =
    model.primaryKey?.fields ?? model.fields.filter((f) => f.isId === true).map((f) => f.name)
  return named.filter((name) => name !== TENANT_FIELD)
}

function defaultOf(field: DmmfField): string {
  if (field.hasDefaultValue !== true) return ''
  const value = field.default
  if (typeof value === 'object' && 'name' in value) return `\`${value.name}()\``
  return `\`${JSON.stringify(value)}\``
}

function file(table: string): string {
  return `\`${table}${TABLE_SUFFIX}\``
}

// Each column that names a row of another table, with the table and column
// it names.
function links(fake: Described, model: DmmfModel): Map<string, string> {
  const out = new Map<string, string>()
  for (const field of model.fields) {
    const from = field.relationFromFields ?? []
    if (field.kind !== 'object' || from.length === 0) continue
    const [table] = tablesOf(fake, modelOf(fake.dmmf, field.type))
    from.forEach((name, at) => {
      const to = field.relationToFields?.[at]
      if (name !== TENANT_FIELD && to !== undefined && table !== undefined) {
        out.set(name, `${file(table)} \`${to}\``)
      }
    })
  }
  return out
}

// The tables whose rows may sit in a list under this model's row instead of
// in a file of their own.
function nests(fake: Described, model: DmmfModel): string[] {
  const out: string[] = []
  for (const field of model.fields) {
    if (field.kind !== 'object' || (field.relationFromFields ?? []).length > 0) continue
    const [table] = tablesOf(fake, modelOf(fake.dmmf, field.type))
    if (table !== undefined) out.push(`\`${field.name}\` (${file(table)})`)
  }
  return out
}

function section(fake: Described, model: DmmfModel): string[] {
  const [table, ...others] = tablesOf(fake, model)
  const linked = links(fake, model)
  const key = keyOf(model)
  const lines = [`## ${file(table ?? model.name)}`, '']
  const facts = [`Table \`${model.name}\``]
  if (key.length > 0) facts.push(`key ${key.map((name) => `\`${name}\``).join(', ')}`)
  if (others.length > 0) facts.push(`also read from ${others.map(file).join(', ')}`)
  lines.push(`${facts.join('; ')}.`, '')
  lines.push('| Column | Type | Required | Default | Notes |', '| --- | --- | --- | --- | --- |')
  for (const field of columns(model)) {
    const required = field.isRequired === true && field.hasDefaultValue !== true
    const filled = field.name === SEQ_FIELD
    const note = filled ? 'its line number unless stated' : (linked.get(field.name) ?? '')
    const cells = [
      `\`${field.name}\``,
      typeOf(field)[0],
      required && !filled ? 'yes' : 'no',
      defaultOf(field),
      note,
    ]
    lines.push(`| ${cells.join(' | ')} |`)
  }
  const nested = nests(fake, model)
  if (nested.length > 0) lines.push('', `A row may nest ${nested.join(', ')}.`)
  lines.push('')
  return lines
}

function card(fake: Described): string[] {
  const configs: string[] = ['configs:']
  const info: string[] = ['dataset_info:']
  for (const model of fake.dmmf.datamodel.models) {
    for (const table of tablesOf(fake, model)) {
      configs.push(`  - config_name: ${table}`, `    data_files: ${table}${TABLE_SUFFIX}`)
      info.push(`  - config_name: ${table}`, '    features:')
      for (const field of columns(model)) {
        info.push(`      - name: ${field.name}`, `        dtype: ${typeOf(field)[1]}`)
      }
    }
  }
  return [...configs, ...info]
}

// A service's README.md: its data format, a table a section, and the header a
// world published as a Hugging Face dataset carries.
export function dataReadme(fake: Described): string {
  const { service, tenantKind } = fake.config
  const models = fake.dmmf.datamodel.models
  const rules = [
    'A row states its columns by name; one it leaves out takes its default.',
    ...(tenantKind === 'none'
      ? []
      : ['No row states `tenant`: it is the account the world is loaded into.']),
    'A column given an object or a list keeps it as JSON text.',
    'A `binary` column takes base64 text.',
    "A child row names its parent by the parent's key column, or sits in a list under its parent's row.",
  ]
  const lines = [
    `# ${service} fake data`,
    '',
    'Generated by `pnpm run world readme` from `schema.prisma`; edit that, not this.',
    '',
    'A world is a folder of JSONL files, one file per table and one row per line:',
    '',
    '```',
    `<fixture root>/${service}/<world>/<table>${TABLE_SUFFIX}`,
    '```',
    '',
    ...rules.map((rule) => `- ${rule}`),
    '',
    `Schema sha256: \`${schemaDigest(fake.config.schema)}\`. A world that holds another digest in a`,
    `\`${SCHEMA_PIN}\` file beside its tables is refused.`,
    '',
    '| File | Table | Key |',
    '| --- | --- | --- |',
  ]
  for (const model of models) {
    const key = keyOf(model)
      .map((name) => `\`${name}\``)
      .join(', ')
    for (const table of tablesOf(fake, model)) {
      lines.push(`| ${file(table)} | \`${model.name}\` | ${key} |`)
    }
  }
  lines.push('')
  for (const model of models) lines.push(...section(fake, model))
  lines.push(
    '## Dataset card',
    '',
    "To publish a world on the Hugging Face Hub, put this at the top of the world's `README.md`,",
    'between `---` lines, and drop the tables it has no file for.',
    '',
    '```yaml',
    ...card(fake),
    '```',
    '',
  )
  return lines.join('\n')
}
