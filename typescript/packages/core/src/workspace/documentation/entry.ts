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

import { FLAG_SCHEMA_HEADING, JSON_SCHEMA_HEADING } from '../../commands/cli/constants.ts'
import type { CLI } from '../../commands/cli/types.ts'
import { ownsArgv } from '../../commands/cli/walk.ts'
import type { Argument, CommandSpec } from '../../commands/spec/types.ts'
import type { JsonValue } from '../../types.ts'
import { isRecord } from '../../utils/records.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.documentation.entry')

// The words a note may share with its flag and command and still say
// nothing new.
const NOTE_STOP: ReadonlySet<string> = new Set([
  'the',
  'of',
  'a',
  'an',
  'to',
  'for',
  'in',
  'on',
  'is',
  'be',
  'name',
  'id',
  'ids',
  'identifier',
])
const NOTE_LIMIT = 100

const ENTRY_ACTIONS: ReadonlySet<string> = new Set(['store', 'store_true', 'append', 'extend'])
const SCHEMAS = new RegExp(
  `^(${[FLAG_SCHEMA_HEADING, JSON_SCHEMA_HEADING]
    .map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')}) \\(schema\\):\\n`,
  'm',
)

function entryArgument(argument: Argument): boolean {
  const option = (argument.names[0] ?? '').startsWith('-')
  const nargs: readonly (string | number | null)[] = option ? [null] : [null, '?', '*']
  return (
    ENTRY_ACTIONS.has(argument.action) &&
    argument.env === null &&
    argument.providedBy.length === 0 &&
    argument.textWhen.length === 0 &&
    !argument.numericShorthand &&
    argument.shortValue &&
    !argument.attachedOnly &&
    argument.choices.every((c) => /^[^|\s]+$/.test(c)) &&
    nargs.includes(argument.nargs)
  )
}

export function entryNode(node: CommandSpec): boolean {
  if (node.subcommands.length > 0)
    return node.arguments.length === 0 && node.subcommands.every(entryNode)
  return (
    !node.oldOptionStyle &&
    node.operandBase === null &&
    node.ignoreTokens.size === 0 &&
    node.arguments.every(entryArgument)
  )
}

/**
 * Whether one line per subcommand states the CLI's whole grammar: it parses
 * its arguments through its spec, no group above a subcommand takes options,
 * and every option is a plain flag, a boolean or a repeatable flag that
 * takes its value as the next word, with every choice a word holding no `|`.
 * Mirrors Python's `expressible`.
 */
export function expressible(cli: CLI): boolean {
  return !ownsArgv(cli) && entryNode(cli.spec)
}

/** Every subcommand under `node` that runs, with its verbs. */
export function* leaves(
  node: CommandSpec,
  path: readonly string[] = [],
): Generator<[readonly string[], CommandSpec]> {
  if (node.subcommands.length === 0) {
    yield [path, node]
    return
  }
  for (const child of node.subcommands) yield* leaves(child, [...path, child.name])
}

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z]+/g) ?? []
}

function typeWord(argument: Argument): string {
  if (argument.metavar === 'JSON') return 'json'
  if (argument.choices.length > 0) return argument.choices.join('|')
  if (argument.type === 'int') return 'int'
  if (argument.type === 'float') return 'num'
  return argument.type === 'path' ? 'path' : 'str'
}

function splitDefault(help: string | null): [string, string | null] {
  const text = (help ?? '').trim()
  const found = /\s*\(default: (.*)\)$/.exec(text)
  if (found === null || (found[1] ?? '').includes(' ')) return [text, null]
  const value = found[1] ?? ''
  return [text.slice(0, found.index).trim(), ['null', '[]', '""'].includes(value) ? null : value]
}

/**
 * The first sentence of a help text, link targets dropped, cut at a word past
 * `NOTE_LIMIT` characters; null when every word it has but a `NOTE_STOP` word
 * is already in `known`.
 */
export function noteOf(text: string, known: ReadonlySet<string>): string | null {
  const plain = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .split(/\s+/)
    .filter((w) => w !== '')
    .join(' ')
  const sentence = (plain.split(/(?<!e\.g\.)(?<!i\.e\.)(?<=[.!?])\s/)[0] ?? '').trim()
  if (words(sentence).every((w) => NOTE_STOP.has(w) || known.has(w))) return null
  const chars = Array.from(sentence)
  if (chars.length <= NOTE_LIMIT) return sentence
  const cut = chars.slice(0, NOTE_LIMIT + 1).lastIndexOf(' ')
  return chars.slice(0, cut > 0 ? cut : NOTE_LIMIT).join('') + '…'
}

/**
 * The keys a JSON value's schema names, as `{a, b: x|y}` or `[{…}]`, reading
 * a union with one non-null branch as that branch; `any JSON object` for an
 * object naming none; null for no shape.
 */
export function keysOf(schema: JsonValue | undefined): string | null {
  if (!isRecord(schema)) return null
  for (const union of ['anyOf', 'oneOf']) {
    const branches = schema[union]
    if (Array.isArray(branches)) {
      const kept = branches.filter(
        (b) => !(isRecord(b) && Object.keys(b).length === 1 && b.type === 'null'),
      )
      return kept.length === 1 ? keysOf(kept[0]) : null
    }
  }
  if (schema.type === 'array') {
    const inner = keysOf(schema.items)
    return inner === null ? null : `[${inner}]`
  }
  const props = schema.properties
  if (isRecord(props) && Object.keys(props).length > 0) {
    const keys = Object.entries(props).map(([key, prop]) => {
      const choices = isRecord(prop) && Array.isArray(prop.enum) ? prop.enum : []
      return choices.length > 0 && choices.every((c) => typeof c === 'string')
        ? `${key}: ${choices.join('|')}`
        : key
    })
    return `{${keys.join(', ')}}`
  }
  if (schema.type === 'object') return 'any JSON object'
  return null
}

function schemas(epilog: string | null): Readonly<Record<string, JsonValue>> {
  if (epilog === null) return {}
  const found = SCHEMAS.exec(epilog)
  if (found === null) return {}
  let parsed: JsonValue
  try {
    parsed = JSON.parse(epilog.slice(found.index + found[0].length)) as JsonValue
  } catch (error) {
    logger.debug?.(`skill entry: unreadable schema: ${String(error)}`)
    return {}
  }
  if (found[1] === JSON_SCHEMA_HEADING) return { '': parsed }
  return isRecord(parsed) ? parsed : {}
}

/**
 * One subcommand's entry: its complete usage on one line, then its
 * description and what each argument's help adds, then the keys of its JSON
 * values. Mirrors Python's `entry_of`.
 */
export function entryOf(path: readonly string[], spec: CommandSpec): string {
  const known = new Set(words(path.join(' ')))
  const booleans = new Set(
    spec.arguments.filter((a) => a.action === 'store_true').map((a) => a.names[0] ?? ''),
  )
  const paired = new Set(
    spec.arguments
      .filter((a) => a.action === 'store_true' && (a.names[0] ?? '').startsWith('--'))
      .map((a) => `--no-${(a.names[0] ?? '').slice(2)}`)
      .filter((name) => booleans.has(name)),
  )
  const either = new Set(
    spec.arguments
      .filter(
        (a) =>
          (a.action === 'append' || a.action === 'extend') &&
          (a.names[0] ?? '').startsWith('--') &&
          (a.help ?? '').includes('(required: '),
      )
      .map((a) => `--no-${(a.names[0] ?? '').slice(2)}`)
      .filter((name) => booleans.has(name)),
  )
  const shown = schemas(spec.epilog)
  const slots: string[] = []
  const notes: string[] = []
  const shapes: string[] = []
  for (const argument of spec.arguments) {
    const name = argument.names.find((n) => n.startsWith('--')) ?? argument.names[0] ?? ''
    if (name === '--help' || name === '-h' || paired.has(name)) continue
    let helpText = argument.help ?? ''
    if (argument.default !== null && !helpText.includes('(default: '))
      helpText = `${helpText} (default: ${argument.default})`
    const [text, fallback] = splitDefault(helpText)
    const own = new Set([...known, ...words(name)])
    if (!name.startsWith('-')) {
      const label =
        argument.metavar !== null && argument.metavar !== '' ? argument.metavar : name.toUpperCase()
      const word = argument.choices.length > 0 ? argument.choices.join('|') : label
      const slot = argument.nargs === '*' ? `${word}...` : word
      slots.push(argument.nargs === '?' || argument.nargs === '*' ? `[${slot}]` : slot)
      const note = text === '' ? null : noteOf(text, own)
      if (note !== null) notes.push(`${label}: ${note}`)
      const shape = keysOf(shown[''])
      if (shape !== null) shapes.push(`${label} ${shape}`)
      continue
    }
    const required = argument.required || text.includes('(required: ')
    let slot: string
    if (argument.action === 'store_true') {
      slot = paired.has(`--no-${name.slice(2)}`) ? `--[no-]${name.slice(2)}` : name
    } else {
      slot = `${name} ${typeWord(argument)}`
      if (fallback !== null) slot += `=${fallback}`
      if (argument.action === 'append' || argument.action === 'extend')
        slot += ` (repeat: ${name} a ${name} b)`
      if (either.has(`--no-${name.slice(2)}`)) slot = `(${slot} | --no-${name.slice(2)})`
    }
    if (!either.has(name)) slots.push(required ? slot : `[${slot}]`)
    let note = noteOf(text.replace(/\s*\(required: .*\)$/, ''), own)
    if (argument.action === 'store_true' && fallback !== null && fallback !== 'false')
      note = note === null ? `(default: ${fallback})` : `${note} (default: ${fallback})`
    if (note !== null) notes.push(`${name}: ${note}`)
    if (argument.metavar === 'JSON') {
      const shape = keysOf(shown[name])
      if (shape !== null) shapes.push(`${name} ${shape}`)
    }
  }
  const lines = [[...path, ...slots].join(' ')]
  const description = (spec.description ?? '')
    .split(/\s+/)
    .filter((w) => w !== '')
    .join(' ')
  const about = [description, ...notes].filter((t) => t !== '')
  if (about.length > 0)
    lines.push(`  ${about.map((t) => (/[.!?…]$/.test(t) ? t : `${t}.`)).join(' ')}`)
  if (shapes.length > 0) lines.push(`  ${shapes.join(' · ')}`)
  return lines.join('\n')
}
