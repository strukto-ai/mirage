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
import { type LineFacts, PathSpec } from '../../types.ts'
import { resolvePath } from '../../utils/path.ts'
import { isBuiltinGrammar } from './builtins.ts'
import { checkValue } from './checks.ts'
import { type CompiledSpec, compileSpec, positionalName, positionalRequired } from './compile.ts'
import {
  ARG_PLACEHOLDER,
  flagKwargName,
  IN_ORDER_OPERANDS,
  MODE_OPTIONS,
  OBSOLETE_COUNTS,
  OPERAND,
  PARSE_KEPT_CHARS,
  PARSES_KEPT,
  STDIN_SCRIPT_COMMANDS,
  STDOUT_DASH_OPTIONS,
} from './constants.ts'
import { flagOccurrences } from './flag_view.ts'
import { expandObsoleteCount, expandOldStyle } from './oldstyle.ts'
import { Scan } from './scan.ts'
import {
  type Argument,
  type Attached,
  type CommandSpec,
  type ParsedFlagValue,
  type ValueType,
  WordKind,
} from './types.ts'
import type { WordChoices } from './word_choice.ts'

export class ParsedArgs {
  readonly flags: Record<string, ParsedFlagValue>
  readonly args: [string, ValueType][]
  /** Selected PATH option values before cwd resolution, keyed like parseToKwargs. */
  readonly rawPathFlags: Record<string, ParsedFlagValue>
  readonly pathFlagValues: string[]
  readonly rawOperands: [string, ValueType][]
  readonly textFlagValues: string[]
  readonly warnings: string[]
  readonly wordKinds: (ValueType | null)[]
  // Per-position base directory, aligned with wordKinds: the absolute
  // path a word resolves against when an operandBase option (tar's -C)
  // moved it, and null when the session cwd still applies. Only a spec
  // declaring operandBase ever fills this.
  readonly wordBases: (string | null)[]
  // Per-position role, aligned with wordKinds: OPTION for a word the scan
  // read as an option, VALUE for an option's detached value, OPERAND for an
  // argument, null for a word the scan never reads.
  readonly wordRoles: (WordKind | null)[]
  // Each value typed onto its option word (`--file=x`, `-fx`), in scan
  // order. `wordPaths` reads the PATH ones.
  readonly attached: Attached[]
  // PATH values no word typed, which a default or the environment
  // supplied, resolved.
  readonly suppliedPathValues: string[]
  // GNU-shaped option errors, reported (never thrown) by the parser:
  // undeclared options ('--bogus' or the offending cluster char 'Y'),
  // abbreviated longs matching several options (typed prefix, matched
  // spellings in declaration order), declared value flags that ran out
  // of line ('--max-depth', 'm'), values outside a declared choices set
  // (canonical spelling, value, allowed values), non-integer values on
  // int-typed options (canonical spelling, value), and absent required
  // options (canonical spelling).
  readonly invalidOptions: string[]
  readonly ambiguousOptions: [string, readonly string[]][]
  // One tag per refusal in scan encounter order ("invalid",
  // "unexpected_value", "ambiguous", "needs_value", "int", "float",
  // "value"), so the refusal names the FIRST offending token like GNU (grep
  // --c --bogus reports --c; reversed reports --bogus; numfmt --from=bad
  // --bogus reports the value). Each tag's detail is the next entry of that
  // tag's own list. "unexpected_value" is a boolean
  // long handed a value, which getopt_long refuses in its own words rather
  // than as an unrecognized option; its entry in invalidOptions is the
  // option's canonical spelling with the typed value ("--byte-offset=2"),
  // so the two tags share one list and the renderer tells them apart by
  // the tag.
  readonly optionErrorKinds: string[]
  // How many tape entries (`flagOccurrences(flags)`) the scan had read when
  // it made each refusal, one per `optionErrorKinds` tag. GNU's getopt loop
  // stops at the first word it refuses, after it has taken every option
  // before it, so a program that checks its own options in the order typed
  // (sort) reads these first: `sort --sort=bogus -S` refuses the word, not
  // the missing value. du's loop goes on past each one, so it reads them
  // all.
  readonly refusedAt: readonly number[]
  readonly needsValueOptions: string[]
  readonly invalidValueOptions: [string, string, WordChoices][]
  readonly ambiguousValueOptions: [string, string, WordChoices][]
  readonly invalidIntOptions: [string, string][]
  readonly invalidFloatOptions: [string, string][]
  readonly missingRequiredOptions: string[]
  readonly missingRequiredOperands: string[]
  readonly typedDests: string[]
  // Dests the session environment filled (`Argument.env`) because the
  // line typed none of them, in declaration order: on the line as far as
  // a rule reads it, which a declared default is not.
  readonly envDests: string[]
  // The old-style cluster letter whose argument ran off the end of the
  // line (`tar xzf` with no archive). Its own report because GNU tar
  // words it differently and exits differently from every getopt refusal
  // above, and because it outranks all of them: tar counts the cluster's
  // argument needs before argp ever validates a letter, so `tar Qf` and
  // `tar fQ` both name f, not Q.
  readonly oldOptionNeedsValue: string | null
  // What head or tail says of an obsolete count it cannot take (`head
  // -2x`, a count tail cannot hold), exit 1. It outranks every scan
  // refusal: the program reads its first word before getopt runs.
  readonly oldOptionRefusal: string | null
  readonly builtin: boolean
  // What a line of this parse does (`lineFacts`), kept beside the parse so
  // every reader of one command shares one reading and lives and dies with
  // it; keyed by what a fact reads beyond the parse, at most PARSES_KEPT of
  // them. Not enumerable, so it is no part of the parse a comparison or a
  // serialization reads.
  declare readonly facts: Map<string, LineFacts>

  constructor(
    init: Pick<ParsedArgs, 'flags' | 'args'> &
      Partial<
        Pick<
          ParsedArgs,
          | 'rawPathFlags'
          | 'pathFlagValues'
          | 'rawOperands'
          | 'textFlagValues'
          | 'warnings'
          | 'wordKinds'
          | 'wordBases'
          | 'wordRoles'
          | 'attached'
          | 'suppliedPathValues'
          | 'invalidOptions'
          | 'ambiguousOptions'
          | 'optionErrorKinds'
          | 'refusedAt'
          | 'needsValueOptions'
          | 'invalidValueOptions'
          | 'ambiguousValueOptions'
          | 'invalidIntOptions'
          | 'invalidFloatOptions'
          | 'missingRequiredOptions'
          | 'missingRequiredOperands'
          | 'typedDests'
          | 'envDests'
          | 'oldOptionNeedsValue'
          | 'oldOptionRefusal'
          | 'builtin'
        >
      >,
  ) {
    this.flags = init.flags
    this.args = init.args
    this.rawPathFlags = init.rawPathFlags ?? {}
    this.pathFlagValues = init.pathFlagValues ?? []
    this.rawOperands = init.rawOperands ?? []
    this.textFlagValues = init.textFlagValues ?? []
    this.warnings = init.warnings ?? []
    this.wordKinds = init.wordKinds ?? []
    this.wordBases = init.wordBases ?? []
    this.wordRoles = init.wordRoles ?? []
    this.attached = init.attached ?? []
    this.suppliedPathValues = init.suppliedPathValues ?? []
    this.invalidOptions = init.invalidOptions ?? []
    this.ambiguousOptions = init.ambiguousOptions ?? []
    this.optionErrorKinds = init.optionErrorKinds ?? []
    this.refusedAt = init.refusedAt ?? []
    this.needsValueOptions = init.needsValueOptions ?? []
    this.invalidValueOptions = init.invalidValueOptions ?? []
    this.ambiguousValueOptions = init.ambiguousValueOptions ?? []
    this.invalidIntOptions = init.invalidIntOptions ?? []
    this.invalidFloatOptions = init.invalidFloatOptions ?? []
    this.missingRequiredOptions = init.missingRequiredOptions ?? []
    this.missingRequiredOperands = init.missingRequiredOperands ?? []
    this.typedDests = init.typedDests ?? []
    this.envDests = init.envDests ?? []
    this.oldOptionNeedsValue = init.oldOptionNeedsValue ?? null
    this.oldOptionRefusal = init.oldOptionRefusal ?? null
    this.builtin = init.builtin ?? false
    Object.defineProperty(this, 'facts', { value: new Map<string, LineFacts>() })
  }

  paths(): string[] {
    return this.args.filter(([, k]) => k === 'path').map(([v]) => v)
  }

  texts(): string[] {
    return this.args.filter(([, k]) => k !== 'path').map(([v]) => v)
  }
}

/** Each spec's readings, keyed by spec as `compileSpec` keys its tables. */
const PARSES = new WeakMap<CommandSpec, Map<string, ParsedArgs>>()

/**
 * Read one command line against a spec.
 *
 * `unknownIsOperand` says whether another parser reads this line after
 * mirage. False is a GNU command, where mirage is the only parser the line
 * will meet, so a dashed word the spec does not declare is `unrecognized
 * option`. True is an installed CLI's node, where the spec is deliberately
 * partial: mirage's `git log` declares the flags mirage enforces and git owns
 * the rest, so an undeclared dashed word is handed back as an operand for git
 * to refuse in git's own words and exit (`fatal: unrecognized argument: -p`).
 * It comes last and defaults to the GNU answer, because it is a fact about
 * the call rather than about the spec, and nothing on CommandSpec may say it:
 * the shared grammar stays what POSIX and argparse can both express. It says
 * nothing about `choices`, which compares the whole word for every spec
 * unless the option declaring the set is one of the builtin word-choice
 * declarations -- an identity the spec itself settles, so it is not a fact
 * about the caller at all.
 *
 * `abbreviations` is the same kind of fact about the program reading the
 * line: its own full table of long options (git's `--[no-]` notation), when it
 * resolves an abbreviated long option against that table the way git's
 * parse-options does. A partial spec cannot answer whether `--no-m` is
 * ambiguous, since the option git would also match is one mirage never
 * declared, so the program's table is what is asked; an empty table is a
 * program that takes whole words only (git's revision walkers). Undefined
 * leaves the getopt_long reading against the spec.
 *
 * The reading is kept per spec, keyed by everything it depends on (the
 * environment only through the variables the spec declares), so every reader
 * of one command shares one parse: read it, never change it. Words longer
 * than PARSE_KEPT_CHARS in all are read afresh each time.
 *
 * `parse_command` in parser.py is the twin.
 */
export function parseCommand(
  spec: CommandSpec,
  argv: string[],
  cwd: string,
  cmdName = '',
  env?: Readonly<Record<string, string>>,
  unknownIsOperand = false,
  abbreviations?: readonly string[],
): ParsedArgs {
  const cs = compileSpec(spec)
  const fresh = (): ParsedArgs =>
    parseLine(spec, cs, argv, cwd, cmdName, env, unknownIsOperand, abbreviations)
  if (argv.reduce((chars, word) => chars + word.length, 0) > PARSE_KEPT_CHARS) return fresh()
  const key = JSON.stringify([
    argv,
    cwd,
    cmdName,
    unknownIsOperand,
    abbreviations ?? null,
    [...cs.envByDest.values()].map((variable) => env?.[variable] ?? null),
  ])
  let parses = PARSES.get(spec)
  if (parses === undefined) {
    parses = new Map()
    PARSES.set(spec, parses)
  }
  let kept = parses.get(key)
  if (kept === undefined) {
    kept = fresh()
    if (parses.size >= PARSES_KEPT) parses.clear()
    parses.set(key, kept)
  }
  return kept
}

/** One parse, read afresh (`parseCommand`). Mirrors Python's `_parse_line`. */
function parseLine(
  spec: CommandSpec,
  cs: CompiledSpec,
  argv: string[],
  cwd: string,
  cmdName: string,
  env: Readonly<Record<string, string>> | undefined,
  unknownIsOperand: boolean,
  abbreviations: readonly string[] | undefined,
): ParsedArgs {
  const builtin = isBuiltinGrammar(cmdName, spec)
  // tar's old option style is expanded before anything else reads the line, so
  // classification, routing and dispatch all scan the same dashed words.
  const old = spec.oldOptionStyle
    ? expandOldStyle(cs, argv)
    : builtin && OBSOLETE_COUNTS.has(cmdName)
      ? expandObsoleteCount(cmdName, argv)
      : null
  const scan = new Scan(
    spec,
    cs,
    argv,
    old,
    cwd,
    builtin && !unknownIsOperand ? cmdName : '',
    unknownIsOperand,
    abbreviations,
  )
  scan.run()
  const flags = scan.flags
  // Snapshot before defaults land, because "typed" and "present" stop being
  // the same set one line below. A dialect that echoes the options a line
  // carried (clap's missing-argument usage) needs the former, and key order is
  // the order they were scanned in.
  const typedDests = Object.keys(flags)
  const envDests = fillAbsent(flags, cs, env)
  checkFilled(scan, typedDests)
  const slots = suppliedSlots(cs, flags, scan.rawArgs.length, scan.program)
  const args = classifyOperands(scan, slots, builtin && STDIN_SCRIPT_COMMANDS.has(cmdName))
  const rawPathFlags: Record<string, ParsedFlagValue> = {}
  for (const [name, kind] of cs.kindByDest) {
    const value = flags[name]
    if (kind === 'path' && value !== undefined) rawPathFlags[flagKwargName(name)] = value
  }
  const pathFlagValues = resolvePathFlags(flags, cs, cwd, cmdName)
  const refusals = scan.refusals
  return new ParsedArgs({
    flags,
    args,
    rawPathFlags,
    pathFlagValues,
    rawOperands: args.map(([word, kind], index) => [scan.rawArgs[index] ?? word, kind]),
    textFlagValues: [...cs.kindByDest].flatMap(([name, kind]) =>
      kind === 'path' ? [] : bagValues(flags, name),
    ),
    wordKinds: scan.wordKinds,
    wordBases: scan.wordBases,
    wordRoles: wordRoles(scan),
    attached: scan.attached,
    suppliedPathValues: suppliedPaths(flags, cs, typedDests),
    invalidOptions: scan.invalidOptions,
    ambiguousOptions: scan.ambiguousOptions,
    optionErrorKinds: refusals.kinds,
    refusedAt: refusals.at,
    needsValueOptions: scan.needsValueOptions,
    invalidValueOptions: refusals.values,
    ambiguousValueOptions: refusals.ambiguousValues,
    invalidIntOptions: refusals.ints,
    invalidFloatOptions: refusals.floats,
    missingRequiredOptions: cs.requiredDests.filter((name) => !(name in flags)),
    missingRequiredOperands: missingOperands(cs, slots, scan.rawArgs.length),
    typedDests,
    envDests,
    oldOptionNeedsValue: old?.needsValue ?? null,
    oldOptionRefusal: old?.refusal ?? null,
    builtin,
  })
}

/**
 * The values the bag holds for one dest. The bare boolean form of an
 * optional-value flag is exempt from the per-value checks, so it reads as no
 * value at all.
 */
function bagValues(flags: Record<string, ParsedFlagValue>, destName: string): string[] {
  const value = flags[destName]
  if (Array.isArray(value)) return value
  return typeof value === 'string' ? [value] : []
}

/**
 * Fill the options the line left out from the variables they declare, then
 * from their defaults, and return the dests a variable filled.
 *
 * Both land as if typed, before the choices and required checks and before
 * PATH values are resolved, so a PATH default routes and a default always
 * satisfies required. A variable goes in first because it outranks a default.
 * A multiple dest holds lists, so what fills it is a one-element list.
 */
function fillAbsent(
  flags: Record<string, ParsedFlagValue>,
  cs: CompiledSpec,
  env: Readonly<Record<string, string>> | undefined,
): string[] {
  const supplied = [...cs.envByDest]
    .map(([name, variable]): [string, string] => [name, env?.[variable] ?? ''])
    .filter(([name, value]) => value !== '' && !(name in flags))
  for (const [name, value] of [...supplied, ...cs.defaults]) {
    if (!(name in flags)) flags[name] = cs.multipleDests.has(name) ? [value] : value
  }
  return supplied.map(([name]) => name)
}

/**
 * Check what a default or the environment filled in; every typed value was
 * checked as it was read. A word-choice dest canonicalizes here too, so a
 * default spelled as a prefix reaches the command as the candidate it names.
 */
function checkFilled(scan: Scan, typedDests: readonly string[]): void {
  const { cs, flags } = scan
  for (const name of new Set([...cs.intDests, ...cs.floatDests, ...cs.choicesByDest.keys()])) {
    if (typedDests.includes(name)) continue
    const values = bagValues(flags, name)
    const stored = values.map((part) =>
      checkValue(scan.refusals, cs, scan.wordChoiceDests, name, part),
    )
    if (stored.some((word, at) => word !== values[at])) {
      flags[name] = Array.isArray(flags[name]) ? stored : (stored[0] ?? '')
    }
  }
}

/**
 * The operand slots this line's operands go to, in order. A flag that stands
 * in for a slot (`providedBy`) leaves it out, one of a program's
 * `MODE_OPTIONS` only as the last of them typed, and an optional slot takes
 * only a word no required slot needs. `count` is how many operands the line
 * carries.
 */
function suppliedSlots(
  cs: CompiledSpec,
  flags: Readonly<Record<string, ParsedFlagValue>>,
  count: number,
  program: string,
): Argument[] {
  const modes = new Set((MODE_OPTIONS.get(program) ?? []).map((name) => cs.destOf(name)))
  const overridden = new Set(
    Object.keys(flags)
      .filter((name) => modes.has(name))
      .slice(0, -1),
  )
  const standsIn = (name: string): boolean => {
    const dest = cs.destOf(name)
    return dest in flags && !overridden.has(dest)
  }
  const slots = cs.positional.filter((op) => !op.providedBy.some(standsIn))
  let required =
    slots.filter(positionalRequired).length +
    Number(cs.rest !== null && positionalRequired(cs.rest))
  const supplied: Argument[] = []
  for (const op of slots) {
    if (positionalRequired(op)) required -= 1
    else if (count - supplied.length <= required) continue
    supplied.push(op)
  }
  return supplied
}

/** The required slots the line left empty, by display name. */
function missingOperands(cs: CompiledSpec, slots: readonly Argument[], count: number): string[] {
  return [...slots, ...(cs.rest === null ? [] : [cs.rest])]
    .filter((op, index) => positionalRequired(op) && count <= index)
    .map((op) => positionalName(op) || ARG_PLACEHOLDER)
}

// The first operand a textWhen option turns textual, or null. Called after
// the scan, when the bag holds every option the line carried and its tape
// every option occurrence and operand in scan order. A program that reads its
// whole line first (tar's -x) turns every operand textual, wherever the option
// sits; one that files each operand as it reads it (IN_ORDER_OPERANDS) turns
// only the operands typed after the first such option. `_first_text_operand`
// in parser.py is the twin.
function firstTextOperand(
  flags: Record<string, ParsedFlagValue>,
  cs: CompiledSpec,
  textWhen: readonly string[],
  inOrder: boolean,
): number | null {
  const dests = new Set(textWhen.map((name) => cs.destOf(name)))
  if (!inOrder) return [...dests].some((dest) => dest in flags) ? 0 : null
  let operands = 0
  for (const [name] of flagOccurrences(flags)) {
    if (dests.has(name)) return operands
    if (name === OPERAND) operands += 1
  }
  return null
}

/**
 * Each operand with its kind, a path resolved against the base an operandBase
 * option left in effect where it stood. The scan's word tables take each
 * operand's kind and base; `stdinScript` says a lone `-` is standard input,
 * which names no path.
 *
 * Overflow operands past the declared slots pass through classified like the
 * last slot (TEXT when there is none), so a fixed-arity command receives them
 * and raises its own extra-operand UsageError (#452). The parser classifies,
 * it never drops or raises.
 */
function classifyOperands(
  scan: Scan,
  slots: readonly Argument[],
  stdinScript: boolean,
): [string, ValueType][] {
  const cs = scan.cs
  // A flag can turn the rest slot textual for this line only: tar's -x makes
  // every operand a member name rather than a file, and jq's --args makes the
  // operands typed after it positional strings rather than input files. Only
  // classification moves: unknown dash tokens stay as strict as the declared
  // kind makes them.
  const textFrom =
    cs.rest === null
      ? null
      : firstTextOperand(scan.flags, cs, cs.rest.textWhen, IN_ORDER_OPERANDS.has(scan.program))
  const pastSlots = cs.restKind ?? slots.at(-1)?.type ?? 'str'
  return scan.rawArgs.map((word, index) => {
    const own = slots[index]
    const slot = own ?? cs.rest
    // Expression syntax is an operand, which a rule may name, but never one of
    // the declared kind: `find /d \( -name x \) ! -empty` starts at /d alone.
    const expression = scan.spec.ignoreTokens.has(word)
    if (slot !== null && !expression) {
      checkValue(scan.refusals, cs, new Set(), slot.names[0] ?? '', word)
    }
    let kind = own?.type ?? (textFrom !== null && index >= textFrom ? 'str' : pastSlots)
    if (expression) kind = 'str'
    if (stdinScript && kind === 'path' && word === '-') kind = 'str'
    const position = scan.rawIndices[index] ?? -1
    scan.wordKinds[position] = kind
    if (kind !== 'path') return [word, kind]
    const base = scan.rawBases[index] ?? scan.cwd
    if (base !== scan.cwd) scan.wordBases[position] = base
    return [resolvePath(word, base), kind]
  })
}

/**
 * Resolve the PATH values in the flag bag and on its tape, and return those
 * the bag holds. `cmdName` says which options read their `-` as a standard
 * stream.
 */
function resolvePathFlags(
  flags: Record<string, ParsedFlagValue>,
  cs: CompiledSpec,
  cwd: string,
  cmdName: string,
): string[] {
  const stdoutDash = STDOUT_DASH_OPTIONS.get(cmdName)
  const pathValues: string[] = []
  for (const [name, kind] of cs.kindByDest) {
    const value = flags[name]
    if (kind !== 'path' || (value === '-' && name === stdoutDash)) continue
    if (Array.isArray(value)) {
      const kinds = cs.valueTypesByDest.get(name) ?? ['path']
      const dashReadsStdin =
        ['grep', 'rg', 'sed', 'awk'].includes(cmdName) && ['-f', '--file'].includes(name)
      flags[name] = value.map((part, index) => {
        if (kinds[index % kinds.length] !== 'path') return part
        const resolved = part === '-' && dashReadsStdin ? part : resolvePath(part, cwd)
        pathValues.push(resolved)
        return resolved
      })
    } else if (typeof value === 'string') {
      const resolved = resolvePath(value, cwd)
      flags[name] = resolved
      pathValues.push(resolved)
    }
  }
  for (const occurrence of flagOccurrences(flags)) {
    const [name, value] = occurrence
    if (
      cs.kindByDest.get(name) === 'path' &&
      typeof value === 'string' &&
      !(value === '-' && name === stdoutDash)
    )
      occurrence[1] = resolvePath(value, cwd)
  }
  return pathValues
}

/**
 * What each word of the line is: an operand, an option word, an option's
 * detached value, or null for one the scan never read.
 */
function wordRoles(scan: Scan): (WordKind | null)[] {
  const operands = new Set(scan.rawIndices)
  return scan.wordKinds.map((kind, position) => {
    if (operands.has(position)) return WordKind.OPERAND
    if (scan.scanned[position] === true) return WordKind.OPTION
    return kind === null ? null : WordKind.VALUE
  })
}

/** The PATH values no word typed, which a default or a variable supplied. */
function suppliedPaths(
  flags: Record<string, ParsedFlagValue>,
  cs: CompiledSpec,
  typedDests: readonly string[],
): string[] {
  return [...cs.kindByDest].flatMap(([name, kind]) => {
    if (kind !== 'path' || typedDests.includes(name)) return []
    const types = cs.valueTypesByDest.get(name) ?? ['path']
    return bagValues(flags, name).filter(
      (part, index) => part !== '-' && types[index % types.length] === 'path',
    )
  })
}

/**
 * The path each word of a parsed line names, aligned with argv. A PATH value
 * or operand resolves against its word's base and an attached value lands on
 * its option word. An empty value names no file, nor does a `-` operand
 * (standard input); an option's `-` resolves like any other value, since only
 * some commands read it as standard input (`cp -t -` copies into a directory
 * named `-`). Built on demand, because every line is parsed and only a reader
 * of its words needs this, and operands only when `operands` asks, because a
 * builtin's operand paths come from the classifier and a line can carry many
 * thousands of them. Mirrors Python's `word_paths`.
 */
export function wordPaths(
  parsed: ParsedArgs,
  argv: readonly string[],
  cwd: string,
  operands: boolean,
): (PathSpec | null)[] {
  const skip = new Set<WordKind | null>(
    operands ? [WordKind.OPTION] : [WordKind.OPTION, WordKind.OPERAND],
  )
  const typed: [number, string, string][] = []
  argv.forEach((word, slot) => {
    if (parsed.wordKinds[slot] === 'path' && !skip.has(parsed.wordRoles[slot] ?? null))
      typed.push([slot, word, parsed.wordBases[slot] ?? cwd])
  })
  const paths: (PathSpec | null)[] = new Array<PathSpec | null>(argv.length).fill(null)
  const attached = parsed.attached
    .filter((a) => a.kind === 'path')
    .map((a): [number, string, string] => [a.slot, a.value, a.base])
  for (const [slot, value, against] of [...typed, ...attached]) {
    const stdin = value === '-' && parsed.wordRoles[slot] === WordKind.OPERAND
    if (value !== '' && !stdin) paths[slot] = PathSpec.fromStrPath(value, undefined, against)
  }
  return paths
}

export function parseToKwargs(parsed: ParsedArgs): Record<string, ParsedFlagValue> {
  const result: Record<string, ParsedFlagValue> = {}
  for (const [key, value] of Object.entries(parsed.flags)) {
    result[flagKwargName(key)] = value
  }
  flagOccurrences(result).push(
    ...flagOccurrences(parsed.flags).map(([name, value]): [string, ParsedFlagValue] => [
      flagKwargName(name),
      value,
    ]),
  )
  return result
}
