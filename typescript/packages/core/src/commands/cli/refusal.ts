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

import {
  compileSpec,
  expandLong,
  argumentDest,
  optionSpellings,
  positionalName,
  positionalRequired,
} from '../spec/compile.ts'
import { flagKwargName, OPERAND } from '../spec/constants.ts'
import { FlagView } from '../spec/flag_view.ts'
import { COMMANDER_EXIT, missingValue, unknownOption } from './commander.ts'
import {
  CLAP_EXIT,
  CLICK_EXIT,
  GIT_LONG_OPTIONS,
  GIT_JOINED_VALUES,
  GIT_WALK_VALUES,
  GIT_WALKERS,
  GIT_SYNOPSES,
  GIT_USAGE_GAP,
  GIT_USAGE_WIDTH,
  HELP_EXIT,
  POPPLER_EXIT,
  USAGE_EXIT,
  SHORTLOG_JOINED_VALUES,
} from './constants.ts'
import {
  popplerHelp,
  clapUnexpectedArgument,
  operandSlot,
  optionMetavar,
  usageLine,
} from '../spec/help.ts'
import { type ParsedArgs, parseCommand } from '../spec/parser.ts'
import { type Argument, type CommandSpec, UsageStyle, WordKind } from '../spec/types.ts'
import type { ParsedCommand } from '../../workspace/executor/command/types.ts'
import { GroupedCommand, OptionalCommandRoot } from './types.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { encodeText } from '../../shell/bytes.ts'
import { posixPhrase } from '../../errors/posix.ts'
import type { FsCondition } from '../../errors/types.ts'

export const ARGPARSE_EXIT = 2
const LONG_PREFIX = '--'
const NEGATION = '--no-'
const END_OF_OPTIONS = '--'
export const HELP_SWITCH = '-h'

/** Click usage and rows shared by help and man, as in hf 1.16.4. */
export function clickParts(
  name: string,
  spec: CommandSpec,
): [string, [string, string][], [string, string][]] {
  const compiled = compileSpec(spec)
  const usage = [name]
  if (compiled.options.length > 0 || spec.addHelp) usage.push('[OPTIONS]')
  const operands: [string, string][] = []
  for (const arg of spec.arguments) {
    if (arg.names[0]?.startsWith('-')) continue
    let slot = positionalName(arg)
    const required = positionalRequired(arg)
    if (!required) slot = `[${slot}]`
    if (arg.nargs === '+' || arg.nargs === '*' || arg.nargs === 'REMAINDER') slot += '...'
    usage.push(slot)
    let text = arg.help ?? ''
    if (required) text = `${text}  [required]`.trimStart()
    operands.push([slot, text])
  }
  if (spec.subcommands.length > 0) {
    usage.push(spec instanceof OptionalCommandRoot ? '[COMMAND]' : 'COMMAND', '[ARGS]...')
  }
  const options: [string, string][] = []
  for (const opt of compiled.options) {
    let label = opt.names.join(', ')
    if (opt.action !== 'store_true' && opt.action !== 'count') {
      if (opt.choices.length > 0) label += ` [${opt.choices.join('|')}]`
      else label += opt.type === 'int' ? ' INTEGER' : ' TEXT'
    }
    let text = opt.help ?? ''
    if (opt.names.includes('--help')) text = 'Show this message and exit.'
    if (opt.default !== null) text = `${text}  [default: ${opt.default}]`.trimStart()
    options.push([label, text])
  }
  if (spec.addHelp && !compiled.dest.has('--help'))
    options.push(['-h, --help', 'Show this message and exit.'])
  return ['Usage: ' + usage.join(' '), operands, options]
}

/** Click's usage and diagnostic for the invoked command. */
export function clickError(name: string, spec: CommandSpec, message: string): string {
  const [usage] = clickParts(name, spec)
  return `${usage}\nTry '${name} --help' for help.\n\nError: ${message}\n`
}

/** Show hf's available commands or options from the installed tree. */
export function clickUnknown(
  name: string,
  spec: CommandSpec,
  token: string,
  command = false,
): string {
  const [usage, , options] = clickParts(name, spec)
  let rows = options
  let kind = command ? 'command' : 'option'
  if (!command) token = token.split('=', 1)[0] ?? token
  const lines = [usage, `Try '${name} --help' for help.`, '', `Error: No such ${kind} '${token}'.`]
  if (!command && spec.subcommands.length > 0 && !name.includes(' ')) return lines.join('\n') + '\n'
  if (spec.subcommands.length > 0) {
    kind = 'command'
    rows = [...spec.subcommands]
      .sort((a, b) => compareCodePoints(a.name, b.name))
      .map((child) => [child.name, child.description ?? ''])
  }
  if (rows.length > 0) {
    lines.push('', `Available ${kind}s for '${name}':`)
    for (const [label, text] of rows) lines.push(`  ${label.padEnd(30)} ${text}`)
    lines.push('', `Run '${name} --help' for full details.`)
  }
  if (!command && token.startsWith('--')) {
    const normalized = token.replaceAll('_', '-')
    const matches = compileSpec(spec)
      .options.filter((opt) => opt.names.some((s) => s.startsWith(normalized)))
      .flatMap((opt) => opt.names.filter((s) => s.startsWith('--')))
      .sort(compareCodePoints)
    if (matches.length > 0) lines.push('', `Did you mean: ${matches.join(', ')}?`)
  }
  return lines.join('\n') + '\n'
}

/** hf 1.16.4 checks output flags before Click handles help or operands.
 * Even a repeat of the same flag conflicts, with both spellings intact. */
export function hfFormatRefusal(
  name: string,
  spec: CommandSpec,
  words: readonly string[],
): string | null {
  const formats = compileSpec(spec).choicesByDest.get('--format')
  if (!formats) return null
  let first: string | undefined
  let unknown: string | undefined
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (word === undefined || word === END_OF_OPTIONS) break
    const flag = word.startsWith('--format=') ? '--format' : word
    if (flag !== '--format' && word !== '--json' && word !== '-q' && word !== '--quiet') {
      if (word.startsWith('-q') && unknown === undefined) unknown = '-q'
      continue
    }
    if (first !== undefined) return `Error: '${first}' and '${flag}' are mutually exclusive.\n`
    first = flag
    if (flag === '--format') {
      const mode = word === flag ? words[++i] : word.slice('--format='.length)
      if (mode === undefined) return "Error: Option '--format' requires a value.\n"
      if (!formats.includes(mode)) {
        return `Error: Invalid value for '--format': '${mode}'. Valid values: ${[...formats].sort(compareCodePoints).join(', ')}.\n`
      }
    }
  }
  return unknown === undefined ? null : clickUnknown(name, spec, unknown)
}

function clickLeafRefusal(
  prog: string,
  spec: CommandSpec,
  parsed: Pick<ParsedCommand, 'optionErrorKinds' | 'invalidOptions' | 'needsValueOptions'> &
    Partial<Pick<ParsedCommand, 'invalidIntOptions' | 'invalidValueOptions'>>,
): string | null {
  const kind = parsed.optionErrorKinds[0]
  const option = parsed.needsValueOptions[0]
  if (kind === 'needs_value' && option !== undefined)
    return `Error: Option '${option}' requires an argument.\n`
  const bad = parsed.invalidOptions[0]
  if ((kind === 'invalid' || kind === 'unexpected_value') && bad !== undefined) {
    let token = bad.split('=', 1)[0] ?? bad
    if (!token.startsWith('-')) token = '-' + token
    if (kind === 'unexpected_value') return `Error: Option '${token}' does not take a value.\n`
    return clickUnknown(prog, spec, token)
  }
  const integer = parsed.invalidIntOptions?.[0]
  if (kind === 'int' && integer !== undefined) {
    const [dest, raw] = integer
    return clickError(prog, spec, `Invalid value for '${dest}': '${raw}' is not a valid integer.`)
  }
  const value = parsed.invalidValueOptions?.[0]
  if (kind === 'value' && value !== undefined) {
    const [dest, raw] = value
    for (const opt of compileSpec(spec).options) {
      if (!opt.names.includes(dest)) continue
      const labels = opt.names.map((s) => `'${s}'`).join(' / ')
      const choices = opt.choices.map((s) => `'${s}'`).join(', ')
      return clickError(
        prog,
        spec,
        `Invalid value for ${labels}: '${raw}' is not one of ${choices}.`,
      )
    }
  }
  return null
}

/**
 * git's usage block for one verb, as parse-options prints it.
 *
 * The synopsis lines come first, the first after `usage: ` and each next one
 * after `   or: `, then a blank line, one row per option and a closing blank
 * line. The lines are git's own (`GIT_SYNOPSES`); the rows are the leaf's spec
 * in git's layout, so the block lists exactly the options mirage takes: four
 * spaces, the short and long spellings, `--[no-]` where the spec declares a
 * long's negation beside it, the value's name, then the description from
 * column 26, or under that column on a line of its own when the spellings run
 * past it. Pinned against git 2.47.3.
 *
 * @param path the verb's path under git ('branch', 'stash list')
 * @param spec the leaf's grammar
 */
export function gitUsage(path: string, spec: CommandSpec): string {
  const [first, ...rest] = GIT_SYNOPSES.get(path) ?? [`git ${path}`]
  let text = `usage: ${first ?? ''}\n` + rest.map((line) => `   or: ${line}\n`).join('')
  if (path === 'check-ref-format') return text
  const rows = gitRows(path, spec)
  if (rows.length > 0) text += '\n' + rows.join('')
  return text + '\n'
}

/**
 * One usage row per option, a negation folded where git folds it.
 *
 * git spells a long `--[no-]name` where its own table does
 * (`GIT_LONG_OPTIONS`), and the row then stands for the plain boolean
 * `--no-name` mirage declares beside it too. A `--no-` option git lists apart
 * (`--no-merges` filters rather than negates) keeps a row of its own.
 *
 * @param path the verb's path under git, for its table
 * @param spec the leaf's grammar
 */
function gitRows(path: string, spec: CommandSpec): string[] {
  const table = GIT_LONG_OPTIONS.get(path) ?? []
  const options = compileSpec(spec).options
  const negations = new Set<string>()
  for (const opt of options) {
    const [short, long] = optionSpellings(opt)
    if (
      long?.startsWith(NEGATION) &&
      short === null &&
      (opt.action === 'store_true' || opt.action === 'count') &&
      table.includes(`[no-]${long.slice(NEGATION.length)}`)
    )
      negations.add(long)
  }
  const rows: string[] = []
  for (const opt of options) {
    const [short, originalLong] = optionSpellings(opt)
    let long = originalLong
    if (long !== null && negations.has(long)) continue
    if (long !== null && negations.has(`${NEGATION}${long.slice(2)}`)) {
      long = `--[no-]${long.slice(2)}`
    }
    let spelled = [short, long].filter((name) => name !== null).join(', ')
    if (opt.action !== 'store_true' && opt.action !== 'count') {
      const named = argumentDest(opt).replace(/^-+/, '')
      const value = `<${opt.metavar ?? named}>`
      if (opt.nargs !== '?') spelled += ` ${value}`
      else spelled += long !== null ? `[=${value}]` : `[${value}]`
    }
    const left = `    ${spelled}`
    const gap =
      left.length <= GIT_USAGE_WIDTH + 1
        ? ' '.repeat(GIT_USAGE_WIDTH + GIT_USAGE_GAP - left.length)
        : '\n' + ' '.repeat(GIT_USAGE_WIDTH + GIT_USAGE_GAP)
    rows.push(`${left}${gap}${opt.help ?? ''}\n`)
  }
  return rows
}

/**
 * parse-options' answer to a word the verb does not take.
 *
 * `-h` asks for the usage block, which goes to stdout and exits 0 (git 2.56);
 * everything else here exits 129. A boolean long handed a value is refused on
 * one line, and so is an option that needs a value and ends
 * the line without one (it reaches the operands when the verb takes free text).
 * Anything else is an option the verb does not have: a long one is an "option"
 * and a short one a "switch", both named without their dashes and quoted with a
 * backquote-apostrophe pair, and the usage block follows on stderr. Pinned
 * against git 2.50.1 and 2.47.3.
 *
 * @param word the offending word with its dashes ('--nosuch', '-Z',
 *   '--quiet=1')
 * @param path the verb's path under git, for its synopsis
 * @param spec the leaf's grammar, for its rows
 * @returns the refusal's stdout and its stderr
 */
export function gitOptionRefusal(word: string, path: string, spec: CommandSpec): [string, string] {
  const usage = gitUsage(path, spec)
  if (word === HELP_SWITCH) return [usage, '']
  const eq = word.indexOf('=')
  const name = eq === -1 ? word : word.slice(0, eq)
  if (
    eq !== -1 &&
    name.startsWith(LONG_PREFIX) &&
    compileSpec(spec).options.some(
      (opt) => opt.names.includes(name) && (opt.action === 'store_true' || opt.action === 'count'),
    )
  ) {
    return ['', `error: option \`${name.slice(2)}' takes no value\n`]
  }
  const noun = word.startsWith(LONG_PREFIX) ? 'option' : 'switch'
  const last = word.startsWith(LONG_PREFIX) ? word : `-${word.slice(-1)}`
  if (
    eq === -1 &&
    compileSpec(spec).options.some(
      (opt) =>
        opt.names.includes(last) &&
        opt.action !== 'store_true' &&
        opt.action !== 'count' &&
        opt.nargs !== '?',
    )
  ) {
    return ['', `error: ${noun} \`${last.replace(/^-+/, '')}' requires a value\n`]
  }
  return ['', `error: unknown ${noun} \`${word.replace(/^-+/, '')}'\n${usage}`]
}

/**
 * A walk's answer to an option it does not have: one line for `log` and its kin, the
 * usage block alone for `rev-list`, and both for `shortlog`, which keeps the dashes
 * (git 2.50.1). The stderr and the exit code.
 */
function gitWalkRefusal(word: string, path: string, spec: CommandSpec): [Uint8Array, number] {
  if (path !== 'rev-list' && path !== 'shortlog')
    return [encodeText(`fatal: unrecognized argument: ${word}\n`), 128]
  const line = path === 'shortlog' ? `error: unknown option \`${word}'\n` : ''
  return [encodeText(line + gitUsage(path, spec)), USAGE_EXIT]
}

/**
 * The options a clap usage line echoes back, in clap's order.
 *
 * clap reprints the options the line carried, in the order they were typed,
 * then the ones an environment variable supplied. A *defaulted* option is not
 * among them: pinned against ntn 0.21.9, whose --limit declares `[default: 25]`
 * and never appears unless it was typed.
 *
 * @param spec the leaf's grammar, for spellings and value names
 * @param typed dests the line carried, in scan order (canonical dashed
 *   spellings, the key space the parser records flags under)
 * @param env the session environment, read for the options that declare one
 */
export function clapSupplied(
  spec: CommandSpec,
  typed: readonly string[],
  env: Readonly<Record<string, string>>,
): string[] {
  const byDest = new Map(compileSpec(spec).options.map((opt) => [argumentDest(opt), opt]))
  const bits: string[] = []
  for (const dest of typed) {
    const opt = byDest.get(dest)
    if (opt === undefined) continue
    bits.push(
      opt.action === 'store_true' || opt.action === 'count'
        ? dest
        : `${dest} <${optionMetavar(opt)}>`,
    )
  }
  for (const [dest, opt] of byDest) {
    if (opt.env === null || typed.includes(dest) || !(opt.env in env)) continue
    bits.push(`${dest} <${optionMetavar(opt)}>`)
  }
  return bits
}

/** Every operand slot of a leaf, as a clap usage line spells them. */
function clapOperands(spec: CommandSpec): string[] {
  const compiled = compileSpec(spec)
  const slots = compiled.positional.map((operand) => operandSlot(operand))
  const rest = compiled.rest
  if (rest !== null) slots.push(operandSlot(rest, !positionalRequired(rest)))
  return slots
}

/**
 * An option as a clap usage line names it: its long spelling, then the name
 * of the value it takes, in brackets after `=` when the value is optional, and
 * once for each value when it takes a fixed number (`--pair <V> <V>`).
 */
export function clapOption(opt: Argument): string {
  const dest = argumentDest(opt)
  if (opt.action === 'store_true' || opt.action === 'count') return dest
  if (opt.nargs === '?') return `${dest}[=<${optionMetavar(opt)}>]`
  const values = typeof opt.nargs === 'number' ? opt.nargs : 1
  return [dest, ...Array<string>(values).fill(`<${optionMetavar(opt)}>`)].join(' ')
}

function angled(slot: string): string {
  return slot.replaceAll('[', '<').replaceAll(']', '>')
}

/**
 * A leaf's `Usage:` line as clap prints it under a refusal.
 *
 * With nothing used, clap prints the leaf's own usage: `[OPTIONS]` when a line
 * may leave an option out (clap_builder's `needs_options_tag`: one neither
 * required, nor in the required group, nor help or version), the required
 * options, the required group, then every operand slot. Otherwise it
 * rebuilds the line as clap_builder's `get_required_usage_from` walks it: the
 * required options in declared order, then those a used option requires, then
 * what the line used, in the order it was typed, the group in place of any of
 * its members, and the operand slots, angled once typed: pinned against
 * ast-grep 0.51.3, himalaya 2.2.1 and clap_builder 4.6.7. Mirrors Python's
 * `clap_usage`.
 *
 * @param used options the line used, by canonical spelling in typed order;
 *   null prints the leaf's own usage
 * @param missing required options it did not supply
 * @param operands how many operands it typed
 * @param dropped options left out of the line, the later of two that conflict
 */
export function clapUsage(
  prog: string,
  spec: CommandSpec,
  used: readonly string[] | null = null,
  missing: readonly string[] = [],
  operands = 0,
  dropped: readonly string[] = [],
): string {
  const compiled = compileSpec(spec)
  const byDest = new Map(compiled.options.map((opt) => [argumentDest(opt), opt]))
  const group = spec instanceof GroupedCommand ? spec.requiredGroup : []
  const required = compiled.options.filter((opt) => opt.required).map((opt) => argumentDest(opt))
  const bits = [prog]
  const optional = compiled.options.some(
    (opt) =>
      !opt.required &&
      !group.includes(argumentDest(opt)) &&
      !opt.names.some((name) => name === '--help' || name === '--version'),
  )
  if (used === null && optional) bits.push('[OPTIONS]')
  const named = used === null ? required : [...required, ...missing, ...used]
  const shown: string[] = []
  for (const dest of named) {
    const opt = byDest.get(dest)
    if (
      opt !== undefined &&
      !group.includes(dest) &&
      !dropped.includes(dest) &&
      !shown.includes(dest)
    ) {
      shown.push(dest)
      bits.push(clapOption(opt))
    }
  }
  if (group.length > 0) {
    const members = group.flatMap((dest) => {
      const opt = byDest.get(dest)
      return opt === undefined ? [] : [clapOption(opt)]
    })
    bits.push(`<${members.join('|')}>`)
  }
  compiled.positional.forEach((operand, index) => {
    const slot = operandSlot(operand)
    bits.push(index < operands ? angled(slot) : slot)
  })
  const rest = compiled.rest
  if (rest !== null) {
    if (rest.nargs === 'REMAINDER') {
      bits.push(`[-- <${rest.names[0] ?? ''}>...]`)
    } else {
      const slot = operandSlot(rest, true)
      bits.push(operands > compiled.positional.length ? angled(slot) : slot)
    }
  }
  const line = bits.join(' ')
  if (used === null && spec instanceof GroupedCommand && spec.name === 'api') {
    return `Usage: ${line}\n       ${line} <COMMAND>`
  }
  return `Usage: ${line}`
}

/**
 * What clap's matcher holds once it has read `argv`: the options and operand
 * slots typed, in the order clap took them, less the one still pending. clap
 * commits a value only when it reads the next argument, so an option whose
 * value is the last word, or the slot the trailing run of operands fills, is
 * not in it yet.
 *
 * The operands are the words the whole line's parse reads as operands, at the
 * places it reads them: a prefix that stops inside an option's values
 * (`--pair left` of `--pair left right`) reads a value as an operand, so no
 * prefix can place one. An option once typed stays typed as the line goes on,
 * so the word each was first typed at is found by halving the line's prefixes
 * instead of parsing every one: a refusal after thousands of globbed paths
 * parses the line a few dozen times. Mirrors Python's `_matched`.
 */
function matched(spec: CommandSpec, argv: readonly string[]): string[] {
  const size = argv.length
  if (size === 0) return []
  const compiled = compileSpec(spec)
  const slots =
    compiled.rest === null ? [...compiled.positional] : [...compiled.positional, compiled.rest]
  const parses = new Map<number, ParsedArgs>()
  const prefix = (end: number): ParsedArgs => {
    let parsed = parses.get(end)
    if (parsed === undefined) {
      parsed = parseCommand(spec, argv.slice(0, end), '/')
      parses.set(end, parsed)
    }
    return parsed
  }
  const typedAt = (dest: string): number => {
    let low = 1
    let high = size
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (prefix(middle).typedDests.includes(dest)) high = middle
      else low = middle + 1
    }
    return low - 1
  }
  const whole = prefix(size)
  const operandAt: number[] = []
  whole.wordRoles.forEach((role, at) => {
    if (role === WordKind.OPERAND) operandAt.push(at)
  })
  const count = operandAt.length
  const events: { at: number; operand: number; rank: number; dest: string }[] = []
  whole.typedDests.forEach((dest, rank) => {
    events.push({ at: typedAt(dest), operand: 0, rank, dest })
  })
  slots.slice(0, count).forEach((slot, index) => {
    events.push({ at: operandAt[index] ?? 0, operand: 1, rank: index, dest: argumentDest(slot) })
  })
  let run = 0
  while (run < count && operandAt[count - 1 - run] === size - 1 - run) run += 1
  const pending =
    slots.length === 0 || run === 0
      ? 0
      : count > slots.length
        ? count - Math.max(slots.length, count - run + 1) + 1
        : 1
  const held = new Set(
    prefix(size - 1).needsValueOptions.map((word) =>
      compiled.dest.get(word.startsWith('-') ? word : `-${word}`),
    ),
  )
  events.sort((a, b) => a.at - b.at || a.operand - b.operand || a.rank - b.rank)
  const order: string[] = []
  for (const { at, operand, dest } of events) {
    if (operand === 1 && at >= size - pending) continue
    if (held.has(dest) && at >= size - 2) continue
    if (!order.includes(dest)) order.push(dest)
  }
  return order
}

/**
 * clap's refusal of a value attached to a flag that takes none (`--help=x`,
 * `--json=x`), as clap 4.6's `write_args` builds its usage line: every
 * required option, then the options the line gave before the flag, in order,
 * then the flag; then the groups, the required one first and the others in
 * the order a member was first typed, each in place of its members; then the
 * operand slots no group holds, angled once typed, and `<COMMAND>` where the
 * node needs a verb. What clap holds pending is not counted as typed
 * (`matched`). Mirrors Python's `clap_value_refusal`.
 */
export function clapValueRefusal(
  prog: string,
  spec: CommandSpec,
  argv: readonly string[],
  index: number,
  command = false,
): string {
  const word = String(argv[index])
  const flag = word.slice(0, word.indexOf('='))
  const value = word.slice(word.indexOf('=') + 1)
  const compiled = compileSpec(spec)
  const byDest = new Map(compiled.options.map((opt) => [argumentDest(opt), opt]))
  const slots =
    compiled.rest === null ? [...compiled.positional] : [...compiled.positional, compiled.rest]
  const bySlot = new Map(slots.map((slot) => [argumentDest(slot), slot]))
  const grouped = spec instanceof GroupedCommand ? spec : new GroupedCommand()
  const required = [
    ...compiled.options.filter((opt) => opt.required).map((opt) => argumentDest(opt)),
    ...[...bySlot].filter(([, slot]) => positionalRequired(slot)).map(([dest]) => dest),
  ]
  const entries: (string | readonly string[])[] = [...required]
  if (grouped.requiredGroup.length > 0) entries.push(grouped.requiredGroup)
  for (const dest of matched(spec, argv.slice(0, index))) {
    if (!required.includes(dest)) entries.push(dest)
    for (const group of grouped.groups) {
      if (group.includes(dest) && !entries.includes(group)) entries.push(group)
    }
  }
  entries.push(compiled.dest.get(flag) ?? flag)
  const groups = entries.filter((entry): entry is readonly string[] => typeof entry !== 'string')
  const members = new Set(groups.flat())
  const bits = [prog]
  for (const entry of entries) {
    if (typeof entry !== 'string' || members.has(entry) || bySlot.has(entry)) continue
    const opt = byDest.get(entry)
    const shown = opt === undefined ? entry : clapOption(opt)
    if (!bits.includes(shown)) bits.push(shown)
  }
  for (const group of new Set(groups)) {
    bits.push(`<${group.map((name) => groupMember(name, byDest, bySlot)).join('|')}>`)
  }
  const typed = new Set(entries.filter((entry) => typeof entry === 'string' && bySlot.has(entry)))
  for (const [dest, slot] of bySlot) {
    if (members.has(dest)) continue
    if (slot.nargs === 'REMAINDER') {
      bits.push(`[-- <${dest}>...]`)
      continue
    }
    const text = operandSlot(slot, slot === compiled.rest)
    const shut = typed.has(dest) && !grouped.emptyOperands.includes(dest)
    bits.push(shut ? angled(text) : text)
  }
  let usage = `Usage: ${bits.join(' ')}`
  if (command) usage += ' <COMMAND>'
  return (
    `error: unexpected value '${value}' for '${flag}' found; no more were expected\n\n` +
    `${usage}\n\nFor more information, try '--help'.\n`
  )
}

/**
 * One member of a group as clap's `format_group` names it: an option with its
 * value, an operand by its bare name. Mirrors Python's `_group_member`.
 */
function groupMember(
  name: string,
  byDest: ReadonlyMap<string, Argument>,
  bySlot: ReadonlyMap<string, Argument>,
): string {
  const opt = byDest.get(name)
  if (opt !== undefined) return clapOption(opt)
  const slot = bySlot.get(name)
  return slot === undefined ? name : positionalName(slot)
}

/**
 * clap's refusal of two options that cannot be used together: the earlier
 * one typed is named first, and the usage line leaves the later one out.
 * Mirrors Python's `clap_conflict`.
 */
export function clapConflict(
  prog: string,
  spec: CommandSpec,
  first: string,
  second: string,
  used: readonly string[],
  operands: number,
): string {
  const byDest = new Map(compileSpec(spec).options.map((opt) => [argumentDest(opt), opt]))
  const name = (dest: string): string => {
    const opt = byDest.get(dest)
    return opt === undefined ? dest : clapOption(opt)
  }
  const usage = clapUsage(prog, spec, used, [], operands, [second])
  return (
    `error: the argument '${name(first)}' cannot be used with '${name(second)}'\n\n${usage}\n\n` +
    "For more information, try '--help'.\n"
  )
}

/**
 * clap's refusal of required arguments a line left out: each named on a line
 * of its own, the options first and then the group.
 *
 * clap_builder's usage walks its required graph (what is required, and what a
 * typed option `requires`) before what the line used, and only then the
 * options required by another's value (`required_if_eq`). Mirrors Python's
 * `clap_missing`.
 *
 * @param missing required options left out: those the grammar or a typed
 *   option requires
 * @param group whether no option of the required group was typed
 * @param conditional options left out that are required once another option
 *   is typed
 */
export function clapMissing(
  prog: string,
  spec: CommandSpec,
  missing: readonly string[],
  group: boolean,
  used: readonly string[],
  operands: number,
  conditional: readonly string[] = [],
): string {
  const byDest = new Map(compileSpec(spec).options.map((opt) => [argumentDest(opt), opt]))
  const name = (dest: string): string => {
    const opt = byDest.get(dest)
    return opt === undefined ? dest : clapOption(opt)
  }
  const named = [...missing, ...conditional].map(name)
  if (group && spec instanceof GroupedCommand) {
    named.push(`<${spec.requiredGroup.map(name).join('|')}>`)
  }
  const lines = named.map((one) => `  ${one}`).join('\n')
  const usage = clapUsage(prog, spec, [...used, ...conditional], missing, operands)
  return (
    `error: the following required arguments were not provided:\n${lines}\n\n${usage}\n\n` +
    "For more information, try '--help'.\n"
  )
}

/**
 * The usage line clap prints under an unknown argument: the leaf's own when
 * nothing came before it, else one rebuilt from the options and operands the
 * line typed before it.
 */
function seenUsage(
  prog: string,
  spec: CommandSpec,
  argv: readonly string[],
  word: string,
  suggestion: string | undefined,
): string {
  const index = argv.findIndex((typed) => typed === word || typed.split('=', 1)[0] === word)
  const before = parseCommand(spec, argv.slice(0, Math.max(0, index)), '/')
  const used = [...before.typedDests]
  if (suggestion !== undefined) used.push(suggestion)
  if (used.length === 0 && before.args.length === 0) return clapUsage(prog, spec)
  return clapUsage(prog, spec, used, [], before.args.length)
}

/**
 * clap's refusal for required operands the line did not supply.
 *
 * Pinned against ntn 0.21.9: the empty slots are listed one per line under a
 * fixed heading, then a usage line that carries the options the line supplied
 * and every operand slot, then the "try --help" footer. The usage line names
 * only what was supplied, which is why it is rebuilt here rather than taken
 * from the help page.
 *
 * @param prog the full display path of the leaf ("ntn pages get")
 * @param spec the leaf's grammar
 * @param missing bare names of the empty required slots
 * @param typed dests the line carried, in scan order
 * @param env the session environment
 */
export function clapMissingOperands(
  prog: string,
  spec: CommandSpec,
  missing: readonly string[],
  typed: readonly string[],
  env: Readonly<Record<string, string>>,
): Uint8Array {
  const named = missing.map((name) => `  <${name}>`).join('\n')
  const usage = [prog, ...clapSupplied(spec, typed, env), ...clapOperands(spec)].join(' ')
  return encodeText(
    'error: the following required arguments were not provided:\n' +
      `${named}\n\nUsage: ${usage}\n\n` +
      "For more information, try '--help'.\n",
  )
}

/** Check clap's argument counts in order, stopping at help or a parse error. */
export function clapArgumentRefusal(
  prog: string,
  spec: CommandSpec,
  parsed: ParsedCommand,
  argv: readonly string[],
  mirageHelp: boolean,
): Uint8Array | null {
  const compiled = compileSpec(spec)
  const single = new Map<string, Argument>()
  for (const opt of compiled.options) {
    const dest = argumentDest(opt)
    if (!compiled.multipleDests.has(dest) && opt.action !== 'count')
      single.set(flagKwargName(dest), opt)
  }
  const fl = new FlagView(parsed.flagKwargs, spec)
  const names = [OPERAND, ...single.keys()]
  const firstError = parsed.refusedAt[0]
  const entries =
    firstError === undefined ? fl.occurrences(...names) : fl.occurrencesBefore(firstError, ...names)
  const counts = new Map<string, number>()
  let operands = 0
  let error: string | undefined
  for (const [name, value] of entries) {
    if (name === OPERAND) {
      operands++
      if (compiled.rest === null && operands > compiled.positional.length) {
        error = clapUnexpectedArgument(String(value))
        break
      }
      continue
    }
    if (mirageHelp && name === 'help') return null
    const opt = single.get(name)
    if (!opt) continue
    const count = (counts.get(name) ?? 0) + 1
    counts.set(name, count)
    if (count > (typeof opt.nargs === 'number' ? opt.nargs : 1)) {
      error = `error: the argument '${clapOption(opt)}' cannot be used multiple times`
      break
    }
  }
  if (error === undefined) {
    if (firstError !== undefined && mirageHelp && fl.asBool('help'))
      return clapLeafRefusal(prog, spec, parsed, argv)
    return null
  }
  const helpWord = spec instanceof GroupedCommand && spec.name === 'api' ? 'help' : '--help'
  return encodeText(
    `${error}\n\n${clapUsage(prog, spec)}\n\nFor more information, try '${helpWord}'.\n`,
  )
}

/** clap's refusal of an operand a `--`-only slot was typed without. */
export function clapStrayOperand(
  prog: string,
  spec: CommandSpec,
  typed: readonly string[],
  argv: readonly string[],
): Uint8Array | null {
  const rest = compileSpec(spec).rest
  if (rest?.nargs !== 'REMAINDER' || typed.length === 0) return null
  if (argv.includes(END_OF_OPTIONS)) return null
  const usage = usageLine(prog, spec, [], UsageStyle.CLAP)
  return encodeText(
    `${clapUnexpectedArgument(typed[0] ?? '')}\n\n${usage}\n\nFor more information, try '--help'.\n`,
  )
}

type ClapRefusalFacts = Pick<
  ParsedCommand,
  | 'invalidOptions'
  | 'ambiguousOptions'
  | 'optionErrorKinds'
  | 'needsValueOptions'
  | 'texts'
  | 'paths'
> &
  Partial<
    Pick<
      ParsedCommand,
      'invalidIntOptions' | 'invalidValueOptions' | 'missingRequiredOptions' | 'typedDests'
    >
  >

/**
 * clap's refusal for a leaf's option error, null when not one of them.
 * Pinned against himalaya 2.2.1 and ast-grep 0.51.3: a bad value names the
 * option with its placeholder and says no usage line; an unknown option prints
 * a usage line built from what came before it, with a tip to pass it after
 * `--` wherever the leaf takes operands; and a missing required option echoes
 * what the line supplied the way a missing operand does.
 *
 * @param argv the leaf's words, as typed
 */
export function clapLeafRefusal(
  prog: string,
  spec: CommandSpec,
  parsed: ClapRefusalFacts,
  argv: readonly string[] = [],
): Uint8Array | null {
  const api = spec instanceof GroupedCommand && spec.name === 'api'
  const footer = `\n\nFor more information, try '${api ? 'help' : '--help'}'.\n`
  const compiled = compileSpec(spec)
  const byDest = new Map(compiled.options.map((opt) => [argumentDest(opt), opt]))
  const shown = (spelling: string): string => {
    const word = spelling.startsWith('-') ? spelling : `-${spelling}`
    const dest = compiled.dest.get(word) ?? word
    const opt = byDest.get(dest)
    return opt === undefined ? word : `${dest} <${optionMetavar(opt)}>`
  }
  for (const kind of parsed.optionErrorKinds) {
    const needsValue = parsed.needsValueOptions[0]
    if (kind === 'needs_value' && needsValue !== undefined) {
      return encodeText(
        `error: a value is required for '${shown(needsValue)}' but none was supplied${footer}`,
      )
    }
    const token = parsed.invalidOptions[0]
    if ((kind === 'invalid' || kind === 'unexpected_value') && token !== undefined) {
      const valued = kind === 'unexpected_value' || (spec.addHelp && token.startsWith('--help='))
      if (valued && argv.includes(token)) {
        return encodeText(clapValueRefusal(prog, spec, argv, argv.indexOf(token)))
      }
      let word = token.startsWith('-') ? token : `-${token}`
      if (word.startsWith('--')) word = word.split('=', 1)[0] ?? word
      const matches = expandLong(compiled, word)
      let suggestion: string | undefined
      let tip = ''
      const [match] = matches
      if (matches.length === 1 && match !== undefined && match !== word) {
        suggestion = compiled.dest.get(match)
        tip = `\n\n  tip: a similar argument exists: '${match}'`
      } else if (compiled.positional.length > 0 || compiled.rest !== null) {
        tip = `\n\n  tip: to pass '${word}' as a value, use '-- ${word}'`
      }
      const usage =
        api && !word.startsWith('--')
          ? clapUsage(prog, spec)
          : seenUsage(prog, spec, argv, word, suggestion)
      return encodeText(`${clapUnexpectedArgument(word)}${tip}\n\n${usage}${footer}`)
    }
    const badInt = parsed.invalidIntOptions?.[0]
    if (kind === 'int' && badInt !== undefined) {
      const [dest, value] = badInt
      return encodeText(
        `error: invalid value '${value}' for '${shown(dest)}': invalid digit found in string${footer}`,
      )
    }
    const badValue = parsed.invalidValueOptions?.[0]
    if (kind === 'value' && badValue !== undefined) {
      const [dest, value] = badValue
      const allowed = (byDest.get(dest)?.choices ?? []).join(', ')
      return encodeText(
        `error: invalid value '${value}' for '${shown(dest)}'\n  [possible values: ${allowed}]${footer}`,
      )
    }
  }
  const missingOptions = parsed.missingRequiredOptions ?? []
  if (missingOptions.length > 0) {
    const wanted = missingOptions.map(shown)
    const missing = wanted.map((one) => `  ${one}`).join('\n')
    const usage = clapUsage(
      prog,
      spec,
      parsed.typedDests ?? [],
      missingOptions,
      parsed.texts.length + parsed.paths.length,
    )
    return encodeText(
      `error: the following required arguments were not provided:\n${missing}\n\n${usage}${footer}`,
    )
  }
  return null
}

/** A leaf's option refusal in commander's words. */
export function commanderLeafRefusal(
  argparseMessage: Uint8Array,
  parsed: Pick<ParsedCommand, 'invalidOptions' | 'optionErrorKinds' | 'needsValueOptions'>,
  spec: CommandSpec,
): [Uint8Array, number, Uint8Array | null] {
  const kind = parsed.optionErrorKinds[0]
  const token = parsed.invalidOptions[0]
  if ((kind === 'invalid' || kind === 'unexpected_value') && token !== undefined) {
    const word = token.startsWith('-') ? token : `-${token}`
    return [encodeText(unknownOption(word, [spec])), COMMANDER_EXIT, null]
  }
  const needy = parsed.needsValueOptions[0]
  if (kind === 'needs_value' && needy !== undefined) {
    const worded = missingValue(needy.startsWith('-') ? needy : `-${needy}`, spec)
    if (worded !== null) return [encodeText(worded), COMMANDER_EXIT, null]
  }
  return [argparseMessage, COMMANDER_EXIT, null]
}

/**
 * The message and exit code a leaf answers a bad option with.
 *
 * A leaf usage error exits 2 under argparse's style regardless of the GNU
 * USAGE_EXIT table, because an installed CLI name is never a GNU tool with its
 * own pinned exit. git exits 129 for the same mistake, which is neither that
 * nor its own 128 for a fatal. clap exits 2, agreeing with argparse by
 * coincidence rather than by lineage. poppler's readers print their help page
 * and exit 99.
 *
 * git answers in parse-options' words, and some of them print the verb's
 * usage block: after an unknown option or an ambiguous abbreviation on
 * stderr, and on stdout for `-h`, which exits 0 (git 2.56). A missing value is
 * one line, a long named an "option" and a short one a "switch" (pinned
 * against git 2.50.1).
 *
 * @param style the dialect the CLI's root declares
 * @param argparseMessage the message the spec machinery built, used as-is for
 *   argparse and for anything another style words the same
 * @param parsed the parse, read for the offending tokens when the style
 *   rewrites the message
 * @param path the leaf's path under its head word, for git's synopsis
 * @param spec the leaf's grammar, for git's option rows
 * @returns the stderr, the exit code and the stdout, null when the refusal
 *   writes nothing there
 */
export function leafRefusal(
  style: UsageStyle,
  argparseMessage: Uint8Array,
  parsed: Pick<
    ParsedCommand,
    'invalidOptions' | 'ambiguousOptions' | 'optionErrorKinds' | 'needsValueOptions'
  > &
    Partial<Pick<ParsedCommand, 'invalidIntOptions'>>,
  path: string,
  spec: CommandSpec,
  prog = '',
  argv: readonly string[] = [],
): [Uint8Array, number, Uint8Array | null] {
  if (style === UsageStyle.CLICK) {
    const click = clickLeafRefusal(prog, spec, parsed)
    return [click === null ? argparseMessage : encodeText(click), CLICK_EXIT, null]
  }
  if (style === UsageStyle.CLAP) {
    if (
      argparseMessage[0] === 0x65 &&
      new TextDecoder().decode(argparseMessage).startsWith('error:')
    ) {
      return [argparseMessage, CLAP_EXIT, null]
    }
    const worded = clapLeafRefusal(prog, spec, parsed as unknown as ClapRefusalFacts, argv)
    return [worded ?? argparseMessage, CLAP_EXIT, null]
  }
  if (style === UsageStyle.POPPLER) {
    return [encodeText(popplerHelp(prog, spec)), POPPLER_EXIT, null]
  }
  if (style === UsageStyle.COMMANDER) return commanderLeafRefusal(argparseMessage, parsed, spec)
  if (style !== UsageStyle.GIT) return [argparseMessage, ARGPARSE_EXIT, null]
  const kind = parsed.optionErrorKinds[0]
  const ambiguous = parsed.ambiguousOptions[0]
  if (kind === 'ambiguous' && ambiguous !== undefined) {
    const [token, [first = '', second = '']] = ambiguous
    const line = `error: ambiguous option: ${token.slice(2)} (could be ${first} or ${second})\n`
    return [encodeText(line + gitUsage(path, spec)), USAGE_EXIT, null]
  }
  const needy = parsed.needsValueOptions[0]
  if (kind === 'needs_value' && needy !== undefined) {
    if (needy === 'n' && ['log', 'reflog', 'rev-list'].includes(path))
      return [encodeText('error: -n requires an argument\n'), 128, null]
    const joined = path === 'shortlog' ? SHORTLOG_JOINED_VALUES : GIT_JOINED_VALUES
    if (joined.has(needy) && GIT_WALKERS.includes(path))
      return [...gitWalkRefusal(needy, path, spec), null]
    if (GIT_WALK_VALUES.has(needy) && GIT_WALKERS.includes(path))
      return [encodeText(`fatal: Option '${needy}' requires a value\n`), 128, null]
    const named = needy.startsWith(LONG_PREFIX)
      ? `option \`${needy.slice(2)}'`
      : `switch \`${needy.replace(/^-+/, '')}'`
    return [encodeText(`error: ${named} requires a value\n`), USAGE_EXIT, null]
  }
  const badInt = parsed.invalidIntOptions?.[0]
  if (kind === 'int' && badInt !== undefined && GIT_WALKERS.includes(path))
    return [encodeText(`fatal: '${badInt[1]}': not an integer\n`), 128, null]
  const token = parsed.invalidOptions[0]
  if ((kind === 'invalid' || kind === 'unexpected_value') && token !== undefined) {
    const word = token.startsWith('-') ? token : `-${token}`
    const [shown, refused] = gitOptionRefusal(word, path, spec)
    return [
      encodeText(refused),
      refused !== '' ? USAGE_EXIT : HELP_EXIT,
      shown !== '' ? encodeText(shown) : null,
    ]
  }
  return [argparseMessage, USAGE_EXIT, null]
}

/** Render failure to enter a CLI's declared operand base. */
export function directoryRefusal(
  prog: string,
  path: string,
  reason: FsCondition,
  style: UsageStyle,
): [Uint8Array, number] {
  return style === UsageStyle.GIT
    ? [encodeText(`fatal: cannot change to '${path}': ${posixPhrase(reason)}\n`), 128]
    : [encodeText(`${prog}: cannot change directory to '${path}': ${posixPhrase(reason)}\n`), 1]
}
