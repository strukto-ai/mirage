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

import { compactJsonText } from '../../core/render/json.ts'
import type { JsonObject, JsonValue } from '../../types.ts'
import { slug } from '../../utils/naming.ts'
import { isRecord } from '../../utils/records.ts'
import { flagKwargName } from '../spec/constants.ts'
import { Argument, CommandSpec, type ValueType } from '../spec/types.ts'
import { FLAG_SCHEMA_HEADING, JSON_SCHEMA_HEADING } from './constants.ts'
import type { FlagInput, FlagKind } from './types.ts'

/** The JSON Schema types a flag carries as one word, and how it reads it. */
const SCALAR_KINDS: Readonly<Record<string, FlagKind>> = {
  string: 'str',
  integer: 'int',
  number: 'float',
  boolean: 'bool',
}

/**
 * A leaf's first description line, and the rest followed by a schema under
 * its heading, cut past `limit` characters; no schema shows none.
 */
function epilog(
  description: string,
  heading: string,
  schema: Readonly<Record<string, JsonValue>> | null,
  limit: number | null,
): [string, string] {
  const text = description.trim()
  const cut = text.indexOf('\n')
  const first = cut === -1 ? text : text.slice(0, cut)
  const rest = cut === -1 ? '' : text.slice(cut + 1)
  if (schema === null) return [first, rest.trim()]
  const chars = Array.from(compactJsonText(schema))
  const cutSchema = limit !== null && chars.length > limit
  const label = cutSchema
    ? `${heading} (schema, cut at ${String(limit)} of ${String(chars.length)} characters):`
    : `${heading} (schema):`
  const shown = (cutSchema ? chars.slice(0, limit) : chars).join('')
  return [first, `${rest.trim()}\n\n${label}\n${shown}`.trimStart()]
}

/**
 * A subcommand taking one JSON object: the description's first line, then
 * the rest and the object's compact schema as its epilog; past `limit`
 * characters the schema is cut and the heading says so.
 */
export function jsonLeaf(
  name: string,
  description: string,
  schema: Readonly<Record<string, JsonValue>>,
  help: string,
  limit: number | null = null,
): CommandSpec {
  const [first, text] = epilog(description, JSON_SCHEMA_HEADING, schema, limit)
  return new CommandSpec({
    name,
    description: first,
    epilog: text,
    arguments: [new Argument('JSON', { nargs: '?', help })],
  })
}

/**
 * The line a source CLI's help ends with, saying how its subcommands take
 * their arguments.
 *
 * @param flags - whether each subcommand takes one flag per argument.
 * @param strings - with `flags`, the subcommands that keep a single JSON string.
 */
export function inputsNote(flags: boolean, strings: readonly string[] = []): string {
  if (flags && strings.length > 0) {
    const verb = strings.length === 1 ? 'takes' : 'take'
    return (
      `Each subcommand takes its arguments as flags, except ${strings.join(', ')}, ` +
      `which ${verb} a single JSON string; a subcommand's --help shows its usage.`
    )
  }
  return flags
    ? 'Each subcommand takes its arguments as flags; its --help lists them.'
    : 'Each subcommand takes its arguments as a single JSON string; its --help shows the schema.'
}

/**
 * Whether an object's arguments are its root `properties`, so each can become
 * a flag; a schema composed with `allOf`, `anyOf`, `oneOf`, `not` or `$ref`, or
 * one taking free-form keys (`additionalProperties` or `patternProperties`)
 * with no named `properties`, keeps its single JSON string.
 */
export function takesFlags(schema: Readonly<Record<string, JsonValue>>): boolean {
  if (['allOf', 'anyOf', 'oneOf', 'not', '$ref'].some((key) => key in schema)) return false
  const named = schema.properties
  if (isRecord(named) && Object.keys(named).length > 0) return true
  return (schema.additionalProperties ?? false) === false && !('patternProperties' in schema)
}

/**
 * The one schema a value matches once null is set aside: the only other
 * `anyOf` or `oneOf` branch, or the only other type of a type list; null for
 * a union of several.
 */
function nonNull(schema: unknown): JsonObject | null {
  if (!isRecord(schema)) return null
  const branches = schema.anyOf ?? schema.oneOf
  if (
    Array.isArray(branches) &&
    !['allOf', 'type', '$ref'].some((key) => key in schema) &&
    !('anyOf' in schema && 'oneOf' in schema)
  ) {
    const rest = branches.filter((branch) => !(isRecord(branch) && branch.type === 'null'))
    const inner = rest.length === 1 ? nonNull(rest[0]) : null
    const outer = schema.enum
    if (inner === null || !Array.isArray(outer)) return inner
    const own = inner.enum
    const allowed = Array.isArray(own)
      ? own.filter((item) => outer.some((value) => JSON.stringify(value) === JSON.stringify(item)))
      : outer
    return { ...inner, enum: allowed }
  }
  if (['anyOf', 'oneOf', 'allOf', '$ref'].some((key) => key in schema)) return null
  const kind = schema.type
  if (Array.isArray(kind)) {
    const rest = kind.filter((item) => item !== 'null')
    return rest.length === 1 ? { ...schema, type: rest[0] ?? null } : null
  }
  return schema
}

/**
 * The value's own schema where a property takes one scalar or a list of that
 * scalar (`anyOf` or `oneOf` of `T` and an array of `T`, null set aside); null
 * for any other schema.
 */
function valueOrList(schema: unknown): JsonObject | null {
  if (!isRecord(schema)) return null
  const branches = schema.anyOf ?? schema.oneOf
  if (
    !Array.isArray(branches) ||
    ['allOf', 'type', '$ref', 'enum'].some((key) => key in schema) ||
    ('anyOf' in schema && 'oneOf' in schema)
  ) {
    return null
  }
  const rest = branches
    .filter((branch) => !(isRecord(branch) && branch.type === 'null'))
    .map((branch) => nonNull(branch))
  const plain = rest.filter((branch): branch is JsonObject => branch !== null)
  if (rest.length !== 2 || plain.length !== 2) return null
  const lists = plain.filter((branch) => branch.type === 'array')
  const values = plain.filter((branch) => branch.type !== 'array')
  const [list] = lists
  const [value] = values
  if (lists.length !== 1 || values.length !== 1 || list === undefined || value === undefined) {
    return null
  }
  const [kind, many] = flagType(value)
  const [item, itemMany] = flagType(list.items)
  if (many || kind === 'bool' || kind === 'json' || item !== kind || itemMany) return null
  return value
}

/**
 * How a property becomes an option: the kind its value reads as, whether it
 * repeats (a list of scalars), and its choices (an enum of strings).
 * Anything else, an object or a union, reads as JSON.
 */
function flagType(schema: unknown): [FlagKind, boolean, string[]] {
  const plain = nonNull(schema)
  if (plain === null) return ['json', false, []]
  const kind = plain.type
  const members = Array.isArray(plain.enum) ? plain.enum.filter((item) => item !== null) : []
  const strings = members.filter((item): item is string => typeof item === 'string')
  const choices = members.length > 0 && strings.length === members.length ? strings : []
  if (kind === 'array') {
    const [item, many, inner] = flagType(plain.items)
    if (many || item === 'bool' || item === 'json') return ['json', false, []]
    return [item, true, inner]
  }
  if (kind === undefined && choices.length > 0) return ['str', false, choices]
  const scalar =
    typeof kind === 'string' && Object.hasOwn(SCALAR_KINDS, kind) ? SCALAR_KINDS[kind] : undefined
  if (scalar !== undefined) return [scalar, false, kind === 'string' ? choices : []]
  return ['json', false, []]
}

/**
 * The option each property becomes: its name in dashed words, or, where two
 * properties would read as one option, each its own name; each claims its
 * dest in `taken`. Throws when a property's option is empty, holds `=` or a
 * space, or reads as another's.
 */
function optionsOf(keys: readonly string[], taken: Set<string>): string[] {
  const dashed = keys.map((key) => `--${slug(key)}`)
  const dests = dashed.map((option) => flagKwargName(option))
  const counts = new Map<string, number>()
  for (const dest of dests) counts.set(dest, (counts.get(dest) ?? 0) + 1)
  const options = keys.map((key, index) => {
    const dest = dests[index] ?? ''
    const once = counts.get(dest) === 1
    return dest !== '' && !taken.has(dest) && once ? (dashed[index] ?? '') : `--${key}`
  })
  keys.forEach((key, index) => {
    const option = options[index] ?? ''
    const dest = flagKwargName(option)
    if (
      dest === '' ||
      taken.has(dest) ||
      option.startsWith('---') ||
      /[= \t\n\r\f\v]/.test(option)
    ) {
      throw new Error(`property '${key}' has no option name of its own`)
    }
    taken.add(dest)
  })
  return options
}

/** An option's help: its description's first line and its default. */
function flagHelp(schema: unknown): string | null {
  if (!isRecord(schema)) return null
  const described = schema.description
  let text = typeof described === 'string' ? (described.trim().split('\n')[0] ?? '') : ''
  if ('default' in schema) {
    text = `${text} (default: ${compactJsonText(schema.default ?? null)})`.trim()
  }
  return text === '' ? null : text
}

/**
 * A subcommand taking one option per property of its object, and how each
 * option sets its property.
 *
 * A property's option is its name in dashed words (`pull_number` and
 * `pullNumber` read `--pull-number`), or, where two would read as one
 * option, each its own name.
 * A boolean also takes `--no-<name>`, or `true` or `false` where another
 * property holds that name; a list of scalars repeats, as does a scalar
 * that may also come as a list of it, and its `--no-<name>`, where no other
 * property holds that name, sends it empty; an object or any other union
 * takes JSON text, whose schemas the epilog shows. Long options are
 * never abbreviated. Throws when a property has no usable
 * option name.
 */
export function flagLeaf(
  name: string,
  description: string,
  schema: Readonly<Record<string, JsonValue>>,
  limit: number | null = null,
): [CommandSpec, FlagInput[]] {
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const wanted = schema.required
  const required = new Set(
    (Array.isArray(wanted) ? wanted : []).filter((key) => typeof key === 'string'),
  )
  const taken = new Set([flagKwargName('--help')])
  const entries = Object.entries(properties)
  const options = optionsOf(
    entries.map(([key]) => key),
    taken,
  )
  const args: Argument[] = []
  const inputs: FlagInput[] = []
  const shown: Record<string, JsonValue> = {}
  entries.forEach(([key, prop], index) => {
    const option = options[index] ?? ''
    const either = valueOrList(prop)
    const [kind, repeats, choices] = flagType(either ?? prop)
    const many = repeats || either !== null
    const help = flagHelp(prop)
    const negation = `--no-${option.slice(2)}`
    if (kind === 'bool' && !taken.has(flagKwargName(negation))) {
      taken.add(flagKwargName(negation))
      const text = required.has(key)
        ? `${help ?? ''} (required: ${option} or ${negation})`.trim()
        : help
      args.push(new Argument(option, { action: 'store_true', help: text }))
      args.push(new Argument(negation, { action: 'store_true', help: `set ${option} to false` }))
      inputs.push({
        option,
        key,
        kind,
        many: false,
        bareWhenOne: false,
        negation,
        required: required.has(key),
      })
      return
    }
    if (kind === 'json') shown[option] = prop
    const emptied = many && !taken.has(flagKwargName(negation))
    if (emptied) taken.add(flagKwargName(negation))
    const text =
      emptied && required.has(key)
        ? `${help ?? ''} (required: ${option} or ${negation})`.trim()
        : help
    const type: ValueType = kind === 'int' || kind === 'float' ? kind : 'str'
    args.push(
      new Argument(option, {
        type,
        action: many ? 'append' : 'store',
        choices: kind === 'bool' ? ['true', 'false'] : choices,
        required: required.has(key) && !emptied,
        metavar: kind === 'json' ? 'JSON' : null,
        help: text,
      }),
    )
    if (emptied) {
      args.push(
        new Argument(negation, { action: 'store_true', help: `set ${option} to an empty list` }),
      )
    }
    inputs.push({
      option,
      key,
      kind,
      many,
      bareWhenOne: either !== null,
      negation: emptied ? negation : null,
      required: required.has(key) && emptied,
    })
  })
  const any = Object.keys(shown).length > 0
  for (const defs of ['$defs', 'definitions']) {
    if (any && defs in schema) shown[defs] = schema[defs] ?? null
  }
  const [first, text] = epilog(description, FLAG_SCHEMA_HEADING, any ? shown : null, limit)
  return [
    new CommandSpec({
      name,
      description: first,
      epilog: text === '' ? null : text,
      arguments: args,
      allowAbbrev: false,
    }),
    inputs,
  ]
}

/**
 * Why the subcommands some named things become cannot share one CLI: a name
 * that reads as an option, or two that become one; null when every one is
 * usable. `names` holds each thing's own name and its subcommand, in order.
 */
export function commandClash(
  names: readonly (readonly [string, string])[],
  noun: string,
): string | null {
  const seen = new Map<string, string>()
  for (const [own, command] of names) {
    if (command.startsWith('-')) return `${noun} '${own}' would become the option '${command}'`
    const first = seen.get(command)
    if (first !== undefined) return `${noun}s '${first}' and '${own}' both become '${command}'`
    seen.set(command, own)
  }
  return null
}
