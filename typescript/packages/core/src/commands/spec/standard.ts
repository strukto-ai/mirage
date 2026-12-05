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

import { VERSION } from '../../version.ts'
import { ROOT_CWD } from '../constants.ts'
import { isBuiltinGrammar, registeredSpec } from './builtins.ts'
import {
  BZIP2_FAMILY,
  EXTRA_STANDARD,
  HELP_OPTION,
  STANDARD_AFTER_SCAN,
  STANDARD_BEFORE_SCAN,
  STANDARD_LAST_WINS,
  STANDARD_SPELLINGS,
  VERSION_OPTION,
} from './constants.ts'
import { FlagView } from './flag_view.ts'
import { renderHelp } from './help.ts'
import { type ParsedArgs, parseCommand, parseToKwargs } from './parser.ts'
import { SYNOPSES } from './synopsis.ts'
import { type Argument, type CommandSpec, UsageStyle } from './types.ts'

const ENC = new TextEncoder()

/** The `--version` answer of a command. */
export function versionLine(name: string): string {
  return `${name} (Mirage) ${VERSION}\n`
}

/** The `--pcre2-version` answer: mirage translates PCRE2 patterns and has no JIT. */
export function pcre2Line(): string {
  return `PCRE2 (Mirage) ${VERSION} is available (JIT is unavailable)\n`
}

/**
 * The `--help` page of a command.
 *
 * The page lists `--help` and `--version` as well. Only the builtin itself
 * gets GNU's synopsis line; a mount command that borrows the name keeps the
 * line its own spec renders.
 */
export function helpPage(name: string, spec: CommandSpec): string {
  const synopsis = isBuiltinGrammar(name, spec) ? SYNOPSES[name] : undefined
  return renderHelp(name, registeredSpec(name, spec), [], UsageStyle.ARGPARSE, synopsis)
}

/** Whether the registration answers `--help` for this spec. */
export function hasInjectedHelp(spec: CommandSpec | null): boolean {
  return spec?.arguments.some((o) => o === HELP_OPTION) ?? false
}

/** Whether the registration answers `--version` for this spec. */
export function hasInjectedVersion(spec: CommandSpec | null): boolean {
  return spec?.arguments.some((o) => o === VERSION_OPTION) ?? false
}

function spelled(option: Argument): string {
  return option.names.find((n) => n.startsWith('--')) ?? option.names[0] ?? ''
}

/**
 * Where a BZIP2_FAMILY program's flag scan stops: it reads every short
 * cluster, letter by letter, and then every long option by its whole word,
 * each pass in line order up to `--`. A standard option stops it with the
 * option it answers as and true; a flag it does not know, with the word it
 * sits in and false. Null when it reads the line through. Mirrors Python's
 * `short_first_flag`.
 */
export function shortFirstFlag(
  spec: CommandSpec,
  argv: readonly string[],
  spellings: Readonly<Record<string, string>>,
): readonly [string, boolean] | null {
  const declared = new Map(spec.arguments.flatMap((o) => o.names.map((n) => [n, spelled(o)])))
  const end = argv.indexOf('--')
  const words = end < 0 ? argv : argv.slice(0, end)
  const shorts = words.filter((w) => w.startsWith('-') && !'-'.includes(w.slice(1, 2)))
  const flags: [string, string][] = shorts.flatMap((w) =>
    Array.from(w.slice(1), (letter): [string, string] => [w, `-${letter}`]),
  )
  for (const w of words) if (w.startsWith('--')) flags.push([w, w])
  for (const [word, flag] of flags) {
    const name = declared.get(flag)
    if (name === undefined) return [word, false]
    const option = spellings[name] ?? name
    if (option === '--help' || option === '--version') return [option, true]
  }
  return null
}

function parse(name: string, spec: CommandSpec, words: string[]): ParsedArgs {
  return parseCommand(spec, words, ROOT_CWD.virtual, name)
}

function hasOptionError(parsed: ParsedArgs): boolean {
  return (
    parsed.optionErrorKinds.length > 0 ||
    parsed.oldOptionNeedsValue !== null ||
    parsed.oldOptionRefusal !== null
  )
}

function answer(name: string, spec: CommandSpec, option: string): Uint8Array {
  if (option === '--help') return ENC.encode(helpPage(name, spec))
  return ENC.encode(option === '--pcre2-version' ? pcre2Line() : versionLine(name))
}

/**
 * The standard option a STANDARD_AFTER_SCAN program answers once its loop is
 * done: the last one read, or the version over the help page. Mirrors
 * Python's `_loop_answer`.
 */
function loopAnswer(
  name: string,
  spec: CommandSpec,
  whole: ParsedArgs,
  offered: string[],
  shorts: Readonly<Record<string, string>>,
): string | null {
  const keys = new Map(
    offered.map((option) => [option.replace(/^-+/, '').replaceAll('-', '_'), option]),
  )
  const fl = new FlagView(parseToKwargs(whole), spec)
  const typed: string[] = []
  for (const [key, value] of fl.occurrences(...keys.keys())) {
    const option = keys.get(key)
    if (option !== undefined && value === true) typed.push(shorts[option] ?? option)
  }
  if (typed.length === 0) return null
  if (STANDARD_LAST_WINS.has(name)) return typed.at(-1) ?? null
  return typed.includes('--version') ? '--version' : (typed[0] ?? null)
}

/** The letters a cluster may spell `option` with. */
function letters(spec: CommandSpec, option: string): Set<string> {
  const found = new Set<string>()
  for (const o of spec.arguments) {
    if (spelled(o) !== option) continue
    for (const n of o.names)
      if (n.length === 2 && n.startsWith('-') && n !== '--') found.add(n[1] ?? '')
  }
  return found
}

function spells(word: string, chars: ReadonlySet<string>): boolean {
  return (
    word.startsWith('-') && word[1] !== '-' && Array.from(word.slice(1)).some((c) => chars.has(c))
  )
}

/**
 * Where the parser first reads `option`: the word's index, and how much of a
 * cluster it had read, 0 for a word it takes whole (part of `--version` is
 * another option). A cluster holding one of its letters is read letter
 * by letter, as getopt reads it, so of two letters in one cluster the earlier
 * one comes first (`xz -hV` prints the help page, `xz -Vh` the version) and a
 * bad letter after it comes too late (`xz -hx` prints the help page).
 *
 * Parsing growing prefixes of the line, instead of looking for the spelling,
 * leaves `--`, a remainder operand and an option's value to the parser:
 * `sort -o --version --version` writes to a file named `--version` and
 * answers the second one.
 */
function position(
  name: string,
  spec: CommandSpec,
  argv: string[],
  option: string,
): readonly [number, number] | null {
  const chars = letters(spec, option)
  for (const [index, word] of argv.entries()) {
    if (spells(word, chars)) {
      for (let read = 2; read <= word.length; read++) {
        const words = [...argv.slice(0, index), word.slice(0, read)]
        if (parse(name, spec, words).typedDests.includes(option)) return [index, read]
      }
    } else if (parse(name, spec, argv.slice(0, index + 1)).typedDests.includes(option)) {
      return [index, 0]
    }
  }
  return null
}

/**
 * The `--help` page or version line that `argv` asks for, or null to run the
 * command as usual.
 *
 * The executor asks before routing, since neither answer belongs to a
 * backend: `rm --version /ro/x` must not meet the read-only refusal, and
 * `mv --help /ram/a /disk/b` must not move the file. The rules are GNU's
 * getopt loop (coreutils 9.7):
 *
 * - the standard option the parser reaches first answers, so
 *   `cat --help --version` prints the help page;
 * - an option error ahead of it wins, so `cat --bogus --version` is a usage
 *   error, while `cat --version --bogus` prints the version;
 * - a word counts only if the parser reads it as the option, so
 *   `grep -e --version` searches for `--version`.
 *
 * Builtins in STANDARD_BEFORE_SCAN answer ahead of every option, and those in
 * STANDARD_AFTER_SCAN only when the whole line parses, with the option
 * `loopAnswer` picks. ripgrep's --pcre2-version is one of its standard
 * options (EXTRA_STANDARD). A BZIP2_FAMILY program answers where its own
 * scan stops (`shortFirstFlag`).
 */
export function standardRequest(
  name: string,
  spec: CommandSpec | null,
  argv: string[],
): Uint8Array | null {
  if (spec === null) return null
  const offered: string[] = []
  if (hasInjectedHelp(spec)) offered.push('--help')
  if (hasInjectedVersion(spec)) offered.push('--version')
  const builtin = isBuiltinGrammar(name, spec)
  const shorts = builtin ? (STANDARD_SPELLINGS[name] ?? {}) : {}
  for (const [short, long] of Object.entries(shorts))
    if (offered.includes(long)) offered.push(short)
  if (builtin) for (const item of EXTRA_STANDARD[name] ?? []) offered.push(item)
  if (offered.length === 0) return null
  if (builtin && BZIP2_FAMILY.has(name)) {
    const stop = shortFirstFlag(spec, argv, shorts)
    if (stop === null || !stop[1] || !offered.includes(stop[0])) return null
    return answer(name, spec, stop[0])
  }
  const whole = parse(name, spec, argv)
  if (builtin && STANDARD_AFTER_SCAN.has(name)) {
    if (hasOptionError(whole)) return null
    const option = loopAnswer(name, spec, whole, offered, shorts)
    return option === null ? null : answer(name, spec, option)
  }
  let first: { index: number; read: number; option: string } | null = null
  const clusters = argv.filter((word) => word.startsWith('-') && word[1] !== '-')
  for (const option of offered) {
    if (!whole.typedDests.includes(option)) {
      const chars = clusters.length > 0 ? letters(spec, option) : new Set<string>()
      if (!clusters.some((word) => spells(word, chars))) continue
    }
    const reached = position(name, spec, argv, option)
    if (reached === null) continue
    const [index, read] = reached
    if (first === null || index < first.index || (index === first.index && read < first.read))
      first = { index, read, option }
  }
  if (first === null) return null
  const ahead =
    first.read > 2
      ? [...argv.slice(0, first.index), (argv[first.index] ?? '').slice(0, first.read - 1)]
      : argv.slice(0, first.index)
  if (!(builtin && STANDARD_BEFORE_SCAN.has(name)) && hasOptionError(parse(name, spec, ahead))) {
    return null
  }
  return answer(name, spec, shorts[first.option] ?? first.option)
}
