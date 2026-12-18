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

import { compileSpec } from '../../../commands/spec/compile.ts'
import {
  BZIP2_FAMILY,
  OPERAND,
  STANDARD_SPELLINGS,
  flagKwargName,
} from '../../../commands/spec/constants.ts'
import { flagOccurrences } from '../../../commands/spec/flag_view.ts'
import { parseCommand, parseToKwargs } from '../../../commands/spec/parser.ts'
import { shortFirstFlag } from '../../../commands/spec/standard.ts'
import {
  ambiguousOptionError,
  invalidArgumentError,
  invalidFloatError,
  invalidIntError,
  missingRequiredError,
  missingValueError,
  oldOptionError,
  unexpectedValueError,
  unknownOptionError,
  usageHint,
} from '../../../commands/spec/usage.ts'
import type { CommandSpec, FlagValue } from '../../../commands/spec/types.ts'
import type { ParsedCommand } from './types.ts'
import type { Context } from '../../../commands/config.ts'
import * as cp from '../../../commands/builtin/generic/cp.ts'
import * as diff from '../../../commands/builtin/generic/diff.ts'
import * as du from '../../../commands/builtin/generic/du.ts'
import * as head from '../../../commands/builtin/generic/head.ts'
import * as ls from '../../../commands/builtin/generic/ls.ts'
import * as sort from '../../../commands/builtin/generic/sort.ts'
import * as tail from '../../../commands/builtin/generic/tail/tail.ts'
import * as uniq from '../../../commands/builtin/generic/uniq.ts'
import * as wc from '../../../commands/builtin/generic/wc.ts'
import { decodeText } from '../../../shell/bytes.ts'
import { PathSpec } from '../../../types.ts'
import { dottedSpelling, resolvePath } from '../../../utils/path.ts'
import { rstripSlash } from '../../../utils/slash.ts'

// Expands one path operand as the line's glob rules do: a glob into its
// matches, an unmatched one into itself, like bash. Mirrors Python's
// `ExpandFn`.
type ExpandFn = (path: PathSpec) => Promise<PathSpec[]>

// The builtins whose own option loop checks each option as it is typed, each
// with what that loop refuses before the parser's first refusal. GNU reports
// whichever comes first on the line, so the loop reads the options typed
// before the word the parser refused. Each is handed the line's context, its
// flags as the loop reads them, and the parser's refusals as [tape entries
// read before it, the line getopt printed for it]: du's loop goes on past
// every one, and the others stop at the first; a loop that reads a file
// answers once it is read. Mirrors _OPTION_LOOPS in flags.py.
const OPTION_LOOPS = new Map<
  string,
  (
    ctx: Context,
    refusals: readonly (readonly [number, string])[],
  ) => Promise<[Uint8Array, number] | null> | [Uint8Array, number] | null
>([
  ['cp', cp.loopRefusal],
  ['diff', diff.loopRefusal],
  ['du', du.loopRefusal],
  ['head', head.loopRefusal],
  ['ls', ls.loopRefusal],
  ['sort', sort.loopRefusal],
  ['tail', tail.loopRefusal],
  ['uniq', uniq.loopRefusal],
  ['wc', wc.loopRefusal],
])

// Single-mount dispatch and cross-mount dispatch both parse through here,
// so flags, texts, and parser warnings cannot drift between the two paths
// (a cross-mount `grep --bogus` used to lose its warning). The spec comes
// from the owning mount on the single-mount path and the shared SPECS
// registry on the cross-mount path.
/**
 * A PathSpec for a path the classifier never saw: a relative value
 * cwd-resolved by `parseCommand`, or a spec-classified PATH operand the
 * upstream classifier left as text. `vfsPath` stays empty on
 * purpose: the mount stamps the backend key on every path at execute
 * time (`Mount.runCommand`), so a parse-time stamp is dead weight —
 * proven in both languages by running the full suite with this field
 * set to a sentinel. The empty name, which only an attached value can
 * spell (`--file=`), names nothing, however it resolved: its walk answers
 * ENOENT, as a typed '' operand's does. Mirrors `synthesize_path_spec` in
 * the Python executor.
 */
function synthesizePathSpec(value: string, rawPath = value, cwd = '/'): PathSpec {
  const slash = value.lastIndexOf('/')
  return new PathSpec({
    vfsPath: '',
    virtual: value,
    rawPath,
    directory: slash >= 0 ? value.slice(0, slash + 1) : '/',
    resolved: true,
    dotted: resolvePath(rawPath, cwd) === value ? dottedSpelling(rawPath, cwd) : null,
    walkError: rawPath === '' ? 'ENOENT' : null,
  })
}

/**
 * The next classified word spelling `value`, in argv order. Two words can
 * resolve to one path (`ls -d dir/ link/` with link -> dir, `tar -C dir .`),
 * each with its own spelling, so every consumer takes the next word for
 * its path off a queue rather than reading a lookup keyed by the path
 * alone, which handed them all the last spelling; the parser hands
 * positionals back in argv order, the guarantee argparse gives too. A path
 * no word spells (one the parser normalized, a followed link whose target
 * climbs through `..`) falls back to the map, which still serves a word
 * the classifier left as text, and is synthesized after that, since a
 * keyed backend cannot read `b/../a`. Mirrors `take_spelling`.
 */
function takeSpelling(
  spellings: Map<string, PathSpec[]>,
  scopeMap: Map<string, PathSpec>,
  value: string,
  rawPath?: string,
  cwd = '/',
): PathSpec {
  const taken = spellings.get(rstripSlash(value) || '/')?.shift()
  if (taken !== undefined) return taken
  return scopeMap.get(value) ?? synthesizePathSpec(value, rawPath, cwd)
}

/** A BZIP2_FAMILY program's refusal, as its own flag scan finds it: the
 * word that scan stops at, or none. Mirrors Python's `_short_first_refusal`. */
function shortFirstRefusal(
  spec: CommandSpec,
  argv: readonly string[],
  cmdName: string,
): [string[], string[]] {
  const stop = shortFirstFlag(spec, argv, STANDARD_SPELLINGS[cmdName] ?? {})
  if (stop === null || stop[1]) return [[], []]
  return [[stop[0]], ['invalid']]
}

export function parseFlags(
  parts: readonly (string | PathSpec)[],
  spec: CommandSpec | null,
  cmdName: string,
  cwd: string,
  // The session environment, so an option declaring one gets its value
  // from there. Filled inside the parse rather than after it, or an
  // env-supplied int would go unchecked and an env-supplied path would
  // stay a bare string.
  env?: Readonly<Record<string, string>>,
  // Whether another parser reads this line after mirage, passed straight to
  // parseCommand. True only for an installed CLI's node, whose spec is
  // deliberately partial.
  unknownIsOperand = false,
  // The program's own long-option table, when it resolves abbreviations
  // against it (git's parse-options), passed straight to parseCommand.
  abbreviations?: readonly string[],
): ParsedCommand {
  const argv: string[] = parts.map((item) =>
    item instanceof PathSpec ? (item.rawPath === '-' ? '-' : item.virtual) : item,
  )
  const scopeMap = new Map<string, PathSpec>()
  for (const item of parts) {
    if (item instanceof PathSpec) {
      scopeMap.set(item.virtual, item)
      const stripped = rstripSlash(item.virtual)
      if (stripped !== '' && stripped !== item.virtual) scopeMap.set(stripped, item)
    }
  }
  const spellings = new Map<string, PathSpec[]>()
  for (const item of parts) {
    if (item instanceof PathSpec) {
      const key = rstripSlash(item.virtual) || '/'
      const queue = spellings.get(key)
      if (queue === undefined) spellings.set(key, [item])
      else queue.push(item)
    }
  }

  if (spec !== null) {
    const parsed = parseCommand(spec, argv, cwd, cmdName, env, unknownIsOperand, abbreviations)
    // Widens from ParsedFlagValue to FlagValue: PATH values become PathSpec
    // just below.
    const flagKwargs: Record<string, FlagValue> = parseToKwargs(parsed)

    // Recover PathSpec for PATH flag values, each the word that spelled it,
    // so an error line names the path as typed; a relative value
    // cwd-resolved by parseCommand (csplit -f part -> /data/part) is
    // absent from scopeMap and is synthesized like a positional. A pair
    // option's list alternates name, value; only the values are paths (jq
    // --rawfile body /d/f.txt). An option's value is read before the
    // operands, which is POSIX order and the order -C requires (its value
    // moves the operands after it), so `tar -cf out.tar -C dir .` hands
    // `dir` to -C and `.` to the operand. A permuted line spelling one
    // path twice, once as an option's value typed after the operand, swaps
    // the two spellings and nothing else. Mirrors Python's parse_flags.
    const pathOptions = new Map(
      compileSpec(spec)
        .options.filter((opt) => opt.type === 'path')
        .flatMap((opt) => opt.names.map((name) => [flagKwargName(name), opt] as const)),
    )
    for (const [key, value] of Object.entries(flagKwargs)) {
      const option = pathOptions.get(key)
      if (option === undefined) continue
      const raw = parsed.rawPathFlags[key]
      const rawParts = Array.isArray(raw) ? raw : []
      if (Array.isArray(value)) {
        const kinds = option.valueTypes
        flagKwargs[key] = value.map((part, index) =>
          typeof part === 'string' && (kinds.length === 0 || kinds[index % kinds.length] === 'path')
            ? takeSpelling(spellings, scopeMap, part, rawParts[index], cwd)
            : part,
        )
      } else if (typeof value === 'string') {
        // A store default or environment fallback stays scalar,
        // even when typed values use fixed nargs lists.
        flagKwargs[key] = takeSpelling(
          spellings,
          scopeMap,
          value,
          typeof raw === 'string' ? raw : undefined,
          cwd,
        )
      }
    }
    // Every value still a string is text, with a classified word's path in
    // place of its spelling.
    for (const [key, value] of Object.entries(flagKwargs)) {
      if (typeof value === 'string') {
        const match = scopeMap.get(value)
        if (match !== undefined) flagKwargs[key] = match.virtual
      }
    }

    // Classify positional args: each operand takes its own word. The
    // spelling rides along for a word the classifier left as text (an
    // interpreter's bare script name under the shell's word policy), so
    // the handler still sees it as typed: CPython puts the operand
    // itself in argv[0].
    const paths: PathSpec[] = []
    const texts: string[] = []
    parsed.args.forEach(([value, kind], index) => {
      if (kind === 'path') {
        paths.push(takeSpelling(spellings, scopeMap, value, parsed.rawOperands[index]?.[0], cwd))
      } else {
        texts.push(value)
      }
    })
    const [invalidOptions, optionErrorKinds] =
      parsed.builtin && BZIP2_FAMILY.has(cmdName)
        ? shortFirstRefusal(spec, argv, cmdName)
        : [parsed.invalidOptions, parsed.optionErrorKinds]
    return {
      paths,
      texts,
      flagKwargs,
      warnings: parsed.warnings,
      invalidOptions,
      ambiguousOptions: parsed.ambiguousOptions,
      optionErrorKinds,
      needsValueOptions: parsed.needsValueOptions,
      invalidValueOptions: parsed.invalidValueOptions,
      ambiguousValueOptions: parsed.ambiguousValueOptions,
      invalidIntOptions: parsed.invalidIntOptions,
      invalidFloatOptions: parsed.invalidFloatOptions,
      missingRequiredOptions: parsed.missingRequiredOptions,
      oldOptionNeedsValue: parsed.oldOptionNeedsValue,
      oldOptionRefusal: parsed.oldOptionRefusal,
      refusedAt: parsed.refusedAt,
      missingRequiredOperands: parsed.missingRequiredOperands,
      typedDests: parsed.typedDests,
      builtin: parsed.builtin,
      envDests: parsed.envDests,
    }
  }

  const paths: PathSpec[] = []
  const texts: string[] = []
  for (const item of parts) {
    if (item instanceof PathSpec) paths.push(item)
    else texts.push(item)
  }
  return {
    paths,
    texts,
    flagKwargs: {},
    warnings: [],
    invalidOptions: [],
    ambiguousOptions: [],
    optionErrorKinds: [],
    needsValueOptions: [],
    invalidValueOptions: [],
    ambiguousValueOptions: [],
    invalidIntOptions: [],
    invalidFloatOptions: [],
    missingRequiredOptions: [],
    oldOptionNeedsValue: null,
    oldOptionRefusal: null,
    refusedAt: [],
    missingRequiredOperands: [],
    typedDests: [],
    builtin: false,
    envDests: [],
  }
}

// GNU-shaped refusal for option errors the parser reported. The builtin
// find is exempt: its expression tokens are validated by
// parseFindExpression, which raises the GNU predicate error itself. A
// command registered under a builtin's name is refused like any other
// custom command, so every renderer takes the parse's `builtin` bit.
// Takes the whole ParsedCommand, mirroring Python's
// `option_error(cmd_name, parsed)`.
// The parsed flags with each path operand on their tape as the program's argv
// holds it, a glob spread over its matches and each word as typed, and each
// refusal's place on that tape. That is how a program's option loop counts and
// names its operands: `uniq a b c --nope` refuses the extra operand 'c', and so
// does `uniq ? --nope` where a, b and c match. Mirrors _operands_as_typed in
// flags.py.
async function operandsAsTyped(
  parsed: ParsedCommand,
  expand: ExpandFn,
): Promise<[Record<string, FlagValue>, number[]]> {
  const spellings = new Map<string, string[][]>()
  for (const path of parsed.paths) {
    const matches = path.pattern !== null ? await expand(path) : [path]
    const queue = spellings.get(path.virtual) ?? []
    queue.push(matches.map((match) => match.rawPath))
    spellings.set(path.virtual, queue)
  }
  const bag = { ...parsed.flagKwargs }
  const places: number[] = []
  const tape = flagOccurrences(bag)
  for (const [name, value] of flagOccurrences(parsed.flagKwargs)) {
    places.push(tape.length)
    const words =
      name === OPERAND && typeof value === 'string' ? spellings.get(value)?.shift() : undefined
    if (words === undefined) tape.push([name, value])
    else tape.push(...words.map((word): [string, typeof value] => [OPERAND, word]))
  }
  places.push(tape.length)
  return [bag, parsed.refusedAt.map((at) => places[at] ?? tape.length)]
}

// Each refusal the parser made, rendered as it is reported, in the order the
// parser made them. The kinds tape holds one tag per refusal in scan order and
// each list is in scan order too, so a tag's detail is the next entry of that
// tag's list. "invalid" and "unexpected_value" share invalidOptions: a boolean
// long handed a value is not an unrecognized option, and getopt_long words it
// differently (`grep --byte-offset=2`). Mirrors _refusals in flags.py.
function refusals(
  cmdName: string,
  parsed: ParsedCommand,
  builtin: boolean,
): [Uint8Array, number][] {
  const taken = new Map<string, number>()
  const rendered: [Uint8Array, number][] = []
  for (const kind of parsed.optionErrorKinds) {
    const group = kind === 'unexpected_value' ? 'invalid' : kind
    const at = taken.get(group) ?? 0
    taken.set(group, at + 1)
    if (kind === 'ambiguous') {
      const ambiguous = parsed.ambiguousOptions[at]
      if (ambiguous !== undefined)
        rendered.push(ambiguousOptionError(cmdName, ...ambiguous, builtin))
    } else if (kind === 'unexpected_value') {
      rendered.push(unexpectedValueError(cmdName, parsed.invalidOptions[at] ?? '', builtin))
    } else if (kind === 'invalid') {
      rendered.push(unknownOptionError(cmdName, parsed.invalidOptions[at] ?? '', builtin))
    } else if (kind === 'needs_value') {
      rendered.push(missingValueError(cmdName, parsed.needsValueOptions[at] ?? '', builtin))
    } else if (kind === 'int') {
      const badInt = parsed.invalidIntOptions[at]
      if (badInt !== undefined) rendered.push(invalidIntError(cmdName, ...badInt, builtin))
    } else if (kind === 'float') {
      const badFloat = parsed.invalidFloatOptions[at]
      if (badFloat !== undefined) rendered.push(invalidFloatError(cmdName, ...badFloat, builtin))
    } else if (kind === 'value') {
      const badValue = parsed.invalidValueOptions[at]
      if (badValue !== undefined) {
        rendered.push(invalidArgumentError(cmdName, ...badValue, undefined, 'invalid', builtin))
      }
    } else if (kind === 'ambiguous_value') {
      // GNU's other wording for the same refusal, reached only by a
      // word-choice table: the value is a prefix of two candidates or more.
      const badValue = parsed.ambiguousValueOptions[at]
      if (badValue !== undefined) {
        rendered.push(invalidArgumentError(cmdName, ...badValue, undefined, 'ambiguous', builtin))
      }
    }
  }
  return rendered
}

export function optionError(cmdName: string, parsed: ParsedCommand): [Uint8Array, number] | null {
  const builtin = parsed.builtin
  if (builtin && cmdName === 'find') return null
  // An old-style cluster short of an argument outranks every scan error
  // below: tar counts the cluster's needs before argp validates a letter,
  // so `tar Qf` and `tar fQ` both name f, not Q.
  if (parsed.oldOptionNeedsValue !== null) {
    return oldOptionError(cmdName, parsed.oldOptionNeedsValue, builtin)
  }
  // head and tail read their first word as an obsolete count before
  // getopt runs, so what they refuse there outranks the scan too.
  if (parsed.oldOptionRefusal !== null) {
    return [new TextEncoder().encode(`${parsed.oldOptionRefusal}\n`), 1]
  }
  const rendered = refusals(cmdName, parsed, builtin)
  // The first refusal on the line, whichever check made it: GNU stops at
  // the first offending token, so `grep --c --bogus` reports the
  // ambiguity, the reversed line reports --bogus, and `numfmt --from=bad
  // --bogus` reports the value.
  const first = rendered[0]
  if (first !== undefined) return first
  if (parsed.missingRequiredOptions.length > 0) {
    return missingRequiredError(cmdName, parsed.missingRequiredOptions[0] ?? '', builtin)
  }
  return null
}

/**
 * `optionError`, with what a builtin's own option loop refuses before the
 * parser's first refusal reported ahead of it. GNU reports whichever comes
 * first on the line, so the loop reads the options typed before the word the
 * parser refused, in the session's locale and through its files: `diff -X pats
 * --nope a b` reads pats first, and refuses it if it cannot. `ctx` is the
 * line's environment, files and input, its flags set here; `expand` expands a
 * glob operand, which the loop reads as its matches. Mirrors Python's
 * `loop_option_error`.
 */
export async function loopOptionError(
  cmdName: string,
  parsed: ParsedCommand,
  ctx: Context,
  expand: ExpandFn,
): Promise<[Uint8Array, number] | null> {
  const loop = parsed.builtin ? OPTION_LOOPS.get(cmdName) : undefined
  if (
    loop === undefined ||
    parsed.oldOptionNeedsValue !== null ||
    parsed.oldOptionRefusal !== null
  ) {
    return optionError(cmdName, parsed)
  }
  const rendered = refusals(cmdName, parsed, true)
  if (rendered.length > 0) {
    if (parsed.refusedAt.length !== rendered.length) {
      throw new Error(
        `${cmdName}: ${String(rendered.length)} refusals at ${String(parsed.refusedAt.length)} places`,
      )
    }
    const [bag, places] = await operandsAsTyped(parsed, expand)
    const hint = `${usageHint(cmdName, true)}\n`
    const earlier = await loop(
      { ...ctx, flags: bag },
      rendered.map(([message], index): [number, string] => {
        const text = decodeText(message)
        const line = text.endsWith(hint) ? text.slice(0, -hint.length) : text
        return [places[index] ?? 0, line.replace(/\n+$/, '')]
      }),
    )
    if (earlier !== null) return earlier
  }
  return optionError(cmdName, parsed)
}
