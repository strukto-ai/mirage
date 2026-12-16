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

import { declaredFacts, declaredStream } from '../../commands/builtin/generic_bind/factory.ts'
import { FlagView, SPECS, WordKind, parseCommand } from '../../commands/spec/index.ts'
import { parseToKwargs } from '../../commands/spec/parser.ts'
import type { FlagValue } from '../../commands/spec/types.ts'
import { compileSpec } from '../../commands/spec/compile.ts'
import { PARSES_KEPT } from '../../commands/spec/constants.ts'
import { BUILTIN_GROUP } from '../../shell/constants.ts'
import { BuiltinGroup, ShellBuiltin } from '../../shell/types.ts'
import { type FilterStream, Follow, LineFacts, type PathSpec } from '../../types.ts'
import { ProgramLookup, type WrapperOptions } from './types.ts'

// Bash builtins the parser accepts but the executor cannot honor; they
// still lookup to the shell layer so the error names a capability gap.
export const UNSUPPORTED_BUILTINS: ReadonlySet<string> = new Set([
  'bg',
  'fg',
  'complete',
  'compgen',
  'ulimit',
])

export const NAMESPACE_COMMANDS: ReadonlySet<string> = new Set([
  'getfattr',
  'ln',
  'readlink',
  'setfattr',
])

// The namespace programs a machine answers for a path that is its own: a
// link there is the machine's real link, not one in the namespace's table.
export const MACHINE_ANSWERED: ReadonlySet<string> = new Set(['readlink'])

// The commands of Mirage's own that report on the machine they run on, which
// is no fact of Mirage's: over machines that take programs they run on the
// one the command is about (`factMachine`).
export const MACHINE_FACTS: ReadonlySet<string> = new Set(['arch', 'uname'])

// The commands of Mirage's own that reach a server by its address. One asked
// for `localhost` means the machine the command is about, where the
// session's programs listen, so it runs there.
export const NETWORK_CLIENTS: ReadonlySet<string> = new Set(['curl', 'wget'])

// A word that addresses the machine it is typed on: `localhost`, a `127.`
// address or `[::1]`, with or without a scheme, a user and a port.
export const LOCALHOST_WORD =
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/@]*@)?(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#].*)?$/i

// The mount commands that touch nothing but the paths their words name, so a
// line of one naming only absolute paths does the same from any folder: a
// machine holding them all runs it from `/` when the session's folder is not
// its own (`cd /data && ls -l /tmp`). The rest may use the folder unasked:
// they write into it (`tar -x`, `unzip`, `split`, `ln /tmp/a`), run a script
// or a program there (`sed`, `awk`, `find -exec`, `rg --pre`), or read more
// names from a file (`md5sum -c`, `wc --files0-from`), so they run on a
// machine only from a folder of its own.
export const FOLDER_FREE: ReadonlySet<string> = new Set([
  'cat',
  'dir',
  'grep',
  'head',
  'ls',
  'readlink',
  'stat',
  'tail',
  'vdir',
])

// Programs the router answers by name from the mount table and the attr
// overlay (node/command_dispatch), with spec-classified words like a mount
// command's. No mount registers them, so lookup names them here for `type`,
// `command -v` and the /usr/bin listing.
export const ROUTED_COMMANDS: ReadonlySet<string> = new Set([
  'chgrp',
  'chmod',
  'chown',
  'df',
  'mount',
  'touch',
])

// The namespace and routed programs that change what they name. No mount
// registers them, so no handler declares the write; policy reads it here.
export const WRITING_PROGRAMS: ReadonlySet<string> = new Set([
  'chgrp',
  'chmod',
  'chown',
  'ln',
  'setfattr',
  'touch',
])

// The programs Debian ships as a script that runs another one with an option
// put first: egrep is `exec grep -E "$@"`, so grep is what parses the line and
// answers it, its refusals and --help included (grep 3.11, gzip 1.13). Each
// is a program wherever the one it runs is a mount command.
export const EXEC_WRAPPERS: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['egrep', ['grep', '-E']],
  ['fgrep', ['grep', '-F']],
  ['zegrep', ['zgrep', '-E']],
  ['zfgrep', ['zgrep', '-F']],
  ['rgrep', ['grep', '-r']],
  ['uncompress', ['gzip', '-d']],
])

// Interpreter names select runtime adapters; session builtins stay in Mirage.
export const INTERPRETER_NAMES: ReadonlySet<string> = new Set(
  [...BUILTIN_GROUP]
    .filter(([, group]) => group === BuiltinGroup.INTERPRETERS)
    .map(([name]) => name),
)

// bash reserved words that mirage's grammar implements. The parser, not
// the executor, consumes them, so they never reach lookup; `type` reports
// them and the CLI registry refuses them as head words. `coproc` is omitted
// because its construct is not implemented.
export const KEYWORDS: ReadonlySet<string> = new Set([
  'time',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'case',
  'esac',
  'for',
  'select',
  'while',
  'until',
  'do',
  'done',
  'in',
  'function',
  '{',
  '}',
  '!',
  '[[',
  ']]',
])

// ShellBuiltin subset handled through the job table in the executor.
export const JOB_BUILTINS: ReadonlySet<string> = new Set([
  'wait',
  'fg',
  'kill',
  'jobs',
  'disown',
  'ps',
  'pgrep',
  'pkill',
  'pidof',
  'killall',
])

// Builtins that report on the machines programs run on.
export const MACHINE_BUILTINS: ReadonlySet<string> = new Set(['free', 'uptime', 'top'])

// Those with nothing to say of the workspace itself, so a workspace that runs
// programs on no machine has no such command.
export const MACHINE_ONLY_BUILTINS: ReadonlySet<string> = new Set(['uptime', 'top'])

// A program of each machine's that Mirage also answers for all of them, when
// the line asks nothing the program alone can say.
export const MACHINE_VIEW = 'lscpu'

// Shell words a remote runtime's captures can take from the session: the
// interpreters, the process tools whose host programs see that runtime's
// own processes rather than mirage's managed runners, and `which`, a
// program on a machine that searches that machine's PATH (it then knows
// none of Mirage's own programs, which is what capturing it asks for).
export const CAPTURABLE_BUILTINS: ReadonlySet<string> = new Set([
  ...INTERPRETER_NAMES,
  'ps',
  'kill',
  'pgrep',
  'pkill',
  'pidof',
  'killall',
  'which',
  ...MACHINE_BUILTINS,
])

// Commands the router must not resolve the last component for, even
// under a trailing slash, because none of them acts on the link's
// target and each says so in its own words. GNU tar strips the slash
// and archives the link (`tar -cf a.tar dlink/` == `tar -cf a.tar
// dlink`; only -h descends). The four destructive ones refuse outright:
// `rm dlink/` is "Is a directory", `rm -r dlink/` and `mv dlink/ d` and
// `unlink dlink/` are "Not a directory", and `rmdir dlink/` has a
// message of its own, "Symbolic link not followed". Probed on GNU
// coreutils 9.4 / tar 1.35. mkdir is here for the same reason it is in
// SELF_RESOLVING: it lstats the name it is creating, so `mkdir -p
// dangle/` collides with the link exactly as `mkdir -p dangle` does.
// Info-ZIP is the counter-example and is deliberately absent:
// `zip -y -r a.zip dlink/` descends where `zip -y -r a.zip dlink`
// stores the link.
export const SLASH_KEEPS_LAST: ReadonlySet<string> = new Set([
  'tar',
  'rm',
  'rmdir',
  'mv',
  'unlink',
  'mkdir',
])

// Commands that decide the last component for themselves, so the router
// resolves only the prefix for them. chmod/chown/chgrp read -h off their
// own line (GNU `chgrp -h ops link` writes the link, not its target),
// touch reads -h the same way, ln and link are creating the name in their
// second operand, readlink's whole subject is the link it was handed, and
// mkdir is naming something that must not exist yet -- resolving its
// last component would make `mkdir -p dangle` create the link's missing
// target where GNU answers "File exists". getfattr and setfattr read -h
// off their own line and hand the dispatcher the link or its target.
// A trailing slash still applies to most of them: these are
// lstat-by-default, not slash-proof (`touch dlink/` succeeds against the
// target directory, `touch flink/` is "Not a directory"), which is why
// this is separate from SLASH_KEEPS_LAST.
const SELF_RESOLVING: ReadonlySet<string> = new Set([
  'chmod',
  'chown',
  'chgrp',
  'touch',
  'ln',
  'link',
  'readlink',
  'mkdir',
  'getfattr',
  'setfattr',
])

/**
 * What a line of a builtin does, read off its parsed flags by the command's
 * own facts; a wrapper does what the program it runs does. Mirrors Python's
 * `facts_of`.
 */
export function factsOf(
  name: string,
  bag: Record<string, FlagValue>,
  operands: readonly (string | PathSpec)[],
): LineFacts {
  const runs = EXEC_WRAPPERS.get(name)?.[0] ?? name
  const declared = declaredFacts(runs)
  const facts =
    declared instanceof LineFacts ? declared : declared(new FlagView(bag, SPECS[runs]), operands)
  if (SELF_RESOLVING.has(name)) return facts.with({ follows: Follow.NONE })
  return facts
}

/**
 * What a command line does, read off its words by the command's own grammar
 * and facts (`factsOf`), so an abbreviation, a long spelling and an option's
 * attached value read as the handler will read them: `grep --recur` and
 * `grep -d recurse` walk, `grep -ephrase` does not. A command that decides
 * its operand's last component itself (`SELF_RESOLVING`) follows no link.
 * An operand classified as a path carries whether it is a pattern still to
 * expand; `cwd` is what a path option's value (`mv -t`) resolves against.
 * Mirrors Python's `line_facts`.
 */
export function lineFacts(
  name: string,
  words: readonly (string | PathSpec)[],
  cwd: string,
): LineFacts {
  const [runs, first] = EXEC_WRAPPERS.get(name) ?? [name, undefined]
  const spec = SPECS[runs]
  if (spec === undefined || (runs !== 'ls' && declaredFacts(runs) instanceof LineFacts)) {
    return factsOf(name, {}, [])
  }
  const typed = first === undefined ? words.slice(1) : [first, ...words.slice(1)]
  const argv = typed.map((w) => (typeof w === 'string' ? w : w.rawPath))
  const parsed = parseCommand(spec, argv, cwd, runs)
  const operands = typed.filter((_, i) => parsed.wordRoles[i] === WordKind.OPERAND)
  // The parse is keyed by the words, the cwd (which `mv -t` resolves in) and
  // the grammar; a fact reads beyond it only the name it was typed as (a
  // wrapper, a self-resolving command) and which operands are patterns,
  // never a path's value. A word list typed with its patterns quoted every
  // way keeps PARSES_KEPT readings, as a spec does.
  const key = JSON.stringify([
    name,
    operands.map((w) => typeof w !== 'string' && w.pattern !== null),
  ])
  let kept = parsed.facts.get(key)
  if (kept === undefined) {
    kept = factsOf(name, parseToKwargs(parsed), operands)
    if (parsed.facts.size >= PARSES_KEPT) parsed.facts.clear()
    parsed.facts.set(key, kept)
  }
  return kept
}

/**
 * The stream a command line runs as when it reads nothing but its standard
 * input, read off `words`, those after `name` expanded, by the command's own
 * grammar and its generic's `filterStream`, `cwd` its working directory and
 * `env` the environment it is handed: null where it declares none, where the
 * grammar refuses a word or warns of one, where an option names a file, which
 * the line reads or writes, and for `--help` and `--version`, which the
 * command path answers itself. Mirrors Python's `line_stream`.
 */
export function lineStream(
  name: string,
  words: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
): FilterStream | null {
  const read = declaredStream(name)
  const spec = SPECS[name]
  if (read === null || spec === undefined) return null
  const parsed = parseCommand(spec, [...words], cwd, name, env)
  const refused =
    parsed.optionErrorKinds.length > 0 ||
    parsed.missingRequiredOptions.length > 0 ||
    parsed.missingRequiredOperands.length > 0 ||
    parsed.warnings.length > 0 ||
    parsed.oldOptionNeedsValue !== null ||
    parsed.oldOptionRefusal !== null ||
    Object.keys(parsed.rawPathFlags).length > 0 ||
    parsed.suppliedPathValues.length > 0
  const flags = parseToKwargs(parsed)
  if (refused || flags.help === true || flags.version === true) return null
  const operands = words.filter((_, i) => parsed.wordRoles[i] === WordKind.OPERAND)
  return read(new FlagView(flags, spec), operands, env, cwd)
}

// Options whose argument is a program, so the words after it are that
// program's argv rather than the command's own: python3's -c and -m
// (`python3 -c 'code' -u x` hands -u to the code). This is a table
// rather than a spec field on purpose. argparse cannot express it at
// all (`add_argument("-c")` beside `nargs=REMAINDER` answers
// `unrecognized arguments: -u`), and CPython parses its own command
// line in C for the same reason, so it is one command's rule and not
// part of the shared grammar.
const PROGRAM_OPTIONS: Record<string, readonly string[]> = {
  python: ['-c', '-m'],
  python3: ['-c', '-m'],
}

/**
 * Where a short cluster's program value ends, or null if it has none.
 *
 * Args:
 *   word: the option word, dash included.
 *   index: the word's position in the command's words.
 *   carriers: the spellings whose value is a program.
 *   valueSpellings: every short spelling that takes a value.
 */
function clusterHandoff(
  word: string,
  index: number,
  carriers: readonly string[],
  valueSpellings: readonly string[],
): number | null {
  for (let j = 1; j < word.length; j++) {
    const letter = `-${word[j] ?? ''}`
    // Attached (`-cCODE`) carries its value in this word; the detached
    // form takes the next one.
    if (carriers.includes(letter)) return word.slice(j + 1) !== '' ? index + 1 : index + 2
    if (valueSpellings.includes(letter)) return null
  }
  return null
}

/**
 * How many words a short cluster with no program value consumes.
 *
 * Args:
 *   word: the option word, dash included.
 *   valueSpellings: every short spelling that takes a value.
 */
function clusterWords(word: string, valueSpellings: readonly string[]): number {
  for (let j = 1; j < word.length; j++) {
    if (valueSpellings.includes(`-${word[j] ?? ''}`)) return word.slice(j + 1) !== '' ? 1 : 2
  }
  return 1
}

// As GNU coreutils 9.7 and util-linux 2.41 answer on debian:stable-slim.
export const PROGRAM_WRAPPERS: ReadonlyMap<string, WrapperOptions> = new Map([
  [
    'nice',
    {
      values: ['-n', '--adjustment'],
      flags: [],
      stops: [],
      status: 125,
      cannotRun: "nice: '{name}': {reason}\n",
    },
  ],
  [
    'nohup',
    {
      values: [],
      flags: [],
      stops: [],
      status: 125,
      cannotRun: "nohup: failed to run command '{name}': {reason}\n",
    },
  ],
  [
    'stdbuf',
    {
      values: ['-i', '-o', '-e', '--input', '--output', '--error'],
      flags: [],
      stops: [],
      status: 125,
      cannotRun: "stdbuf: failed to run command '{name}': {reason}\n",
    },
  ],
  [
    'ionice',
    {
      values: ['-c', '-n', '--class', '--classdata'],
      flags: ['-t', '--ignore'],
      stops: ['-p', '-P', '-u', '--pid', '--pgid', '--uid'],
      status: 1,
      cannotRun: 'ionice: failed to execute {name}: {reason}\n',
    },
  ],
  [
    'setsid',
    {
      values: [],
      flags: ['-c', '-f', '-w', '--ctty', '--fork', '--wait'],
      stops: [],
      status: 1,
      cannotRun: 'setsid: failed to execute {name}: {reason}\n',
    },
  ],
])

// Every command and option that looks a program up by its name, and what it
// asks (`ProgramLookup`, whose docstring holds the rule they all answer by),
// by command, then by the option that decides the question, "" for the
// command with none. `which`, `type` and `command` read a machine's answer
// by their row: a PATH answer is a path a line, a KIND one names the path
// after `NAME is `. Pinned against bash 5.2, debianutils `which`, GNU
// coreutils 9.7, findutils 4.10 and util-linux 2.41 on debian:stable-slim.
export const PROGRAM_LOOKUPS: ReadonlyMap<string, ReadonlyMap<string, ProgramLookup>> = new Map([
  [
    'which',
    new Map([
      ['', ProgramLookup.PATH],
      ['-a', ProgramLookup.PATH],
      ['-s', ProgramLookup.PATH],
    ]),
  ],
  [
    'type',
    new Map([
      ['-p', ProgramLookup.PATH],
      ['-P', ProgramLookup.PATH],
      ['', ProgramLookup.KIND],
      ['-t', ProgramLookup.KIND],
      ['-a', ProgramLookup.KIND],
    ]),
  ],
  [
    'command',
    new Map([
      ['-v', ProgramLookup.PATH],
      ['-V', ProgramLookup.KIND],
    ]),
  ],
  ['exec', new Map([['', ProgramLookup.EXISTS]])],
  [
    'find',
    new Map([
      ['-exec', ProgramLookup.EXISTS],
      ['-execdir', ProgramLookup.EXISTS],
      ['-ok', ProgramLookup.EXISTS],
      ['-okdir', ProgramLookup.EXISTS],
    ]),
  ],
  ['xargs', new Map([['', ProgramLookup.EXISTS]])],
  ['timeout', new Map([['', ProgramLookup.EXISTS]])],
  ['env', new Map([['', ProgramLookup.EXISTS]])],
  ...[...PROGRAM_WRAPPERS.keys()].map((name): [string, ReadonlyMap<string, ProgramLookup>] => [
    name,
    new Map([['', ProgramLookup.EXISTS]]),
  ]),
])

const SIZE = /^\s*\+?(\d*)(?:([kKMGTPEZYRQ])(B|iB)?)?$/

// The wrappers that answer for themselves with no program left to run: `nice`
// alone prints the niceness, the rest refuse the line.
export const RUNNERS: ReadonlySet<string> = new Set(['nice', 'nohup', 'setsid', 'stdbuf'])
export const LOWEST_PRIORITY = 19
export const DEFAULT_NICENESS = 10

/** The niceness change a `nice` line asks for, null when it asks for none:
 * the last one typed, in any of its spellings. Mirrors Python's
 * `nice_adjustment`. */
export function niceAdjustment(words: readonly string[]): number | null {
  let found: number | null = null
  let i = 0
  while (i < words.length) {
    const word = words[i] ?? ''
    i += 1
    if (word === '--') break
    let given: string | null = null
    if (word.startsWith('--adjustment=')) given = word.slice('--adjustment='.length)
    else if (word.length > 2 && '--adjustment'.startsWith(word)) {
      given = words[i] ?? ''
      i += 1
    } else if (word === '-n') {
      given = words[i] ?? ''
      i += 1
    } else if (word.startsWith('-n')) given = word.slice(2)
    else if (/^\d+$/.test(word.slice(1))) given = word.slice(1)
    if (given !== null) found = Number.parseInt(given, 10)
  }
  return found
}

/**
 * Where the program a wrapper runs stands in its words, and the stderr its
 * first bad option or value gets; null for either when there is none. An
 * option that runs no program (`--help`, `ionice -p`) leaves both null.
 * Mirrors Python's `read_wrapper`.
 *
 * Args:
 *   name: a `PROGRAM_WRAPPERS` name.
 *   words: the wrapper's words, argv[0] excluded.
 */
export function readWrapper(
  name: string,
  words: readonly string[],
): [number | null, string | null] {
  const grammar = PROGRAM_WRAPPERS.get(name)
  if (grammar === undefined) return [null, null]
  const usage = `Try '${name} --help' for more information.\n`
  const stops = [...grammar.stops, '--help', '--version']
  const spellings = [...grammar.values, ...grammar.flags, ...stops].filter((o) => o[1] === '-')
  let error: string | null = null
  let moded = false
  let i = 0
  while (i < words.length) {
    const word = words[i] ?? ''
    if (word === '--') {
      i += 1
      break
    }
    if (!word.startsWith('-') || word === '-') break
    i += 1
    if (name === 'nice' && /^\d+$/.test(word.slice(1))) continue
    if (word.startsWith('--')) {
      const cut = word.indexOf('=')
      const option = cut < 0 ? word : word.slice(0, cut)
      const known = spellings.find((o) => o.startsWith(option))
      if (known === undefined) {
        error ??= `${name}: unrecognized option '${word}'\n${usage}`
        continue
      }
      if (stops.includes(known)) return [null, null]
      if (grammar.values.includes(known)) {
        let given = cut < 0 ? '' : word.slice(cut + 1)
        if (cut < 0) {
          if (i === words.length) {
            return [null, error ?? `${name}: option '${known}' requires an argument\n${usage}`]
          }
          given = words[i] ?? ''
          i += 1
        }
        error ??= badValue(name, known, given, usage)
        moded = true
      }
      continue
    }
    for (let j = 1; j < word.length; j++) {
      const letter = word[j] ?? ''
      const option = `-${letter}`
      if (stops.includes(option)) return [null, null]
      if (grammar.flags.includes(option)) continue
      if (!grammar.values.includes(option)) {
        error ??= `${name}: invalid option -- '${letter}'\n${usage}`
        continue
      }
      let given = word.slice(j + 1)
      if (given === '') {
        if (i === words.length) {
          return [null, error ?? `${name}: option requires an argument -- '${letter}'\n${usage}`]
        }
        given = words[i] ?? ''
        i += 1
      }
      error ??= badValue(name, option, given, usage)
      moded = true
      break
    }
  }
  if (i === words.length) return [null, error]
  if (name === 'stdbuf' && !moded)
    error ??= `stdbuf: you must specify a buffering mode option\n${usage}`
  return [i, error]
}

/** The stderr a wrapper's option value gets, null when it is good. */
function badValue(name: string, option: string, value: string, usage: string): string | null {
  if (name === 'nice') {
    return /^\s*[+-]?\d+$/.test(value) ? null : `nice: invalid adjustment '${value}'\n`
  }
  if (name === 'ionice' && (option === '-c' || option === '--class')) {
    if (/^\s*\d+$/.test(value)) {
      const number = Number.parseInt(value, 10)
      return number <= 3 ? null : `ionice: unknown prio class ${String(number)}\n`
    }
    if (['none', 'realtime', 'best-effort', 'idle'].includes(value.toLowerCase())) return null
    return `ionice: unknown scheduling class: '${value}'\n`
  }
  if (name === 'ionice') {
    return /^\s*[+-]?\d+$/.test(value) ? null : `ionice: invalid class data argument: '${value}'\n`
  }
  if (value === 'L') {
    return option === '-i' || option === '--input'
      ? `stdbuf: line buffering stdin is meaningless\n${usage}`
      : null
  }
  const size = SIZE.exec(value)
  if (size === null || (size[1] === '' && size[2] === undefined)) {
    return `stdbuf: invalid mode '${value}'\n`
  }
  const power = size[2] === undefined ? 0 : 'KMGTPEZYRQ'.indexOf(size[2].toUpperCase()) + 1
  const base = size[3] === 'B' ? 1000n : 1024n
  if (BigInt(size[1] === '' ? 1 : (size[1] ?? 1)) * base ** BigInt(power) >= 2n ** 64n) {
    return `stdbuf: invalid mode '${value}': Value too large for defined data type\n`
  }
  return null
}

/**
 * Insert POSIX's `--` after a program-carrying option's value.
 *
 * The handoff already has a spelling every parser honors, so the rule is
 * applied by writing one down rather than by teaching the parser a new
 * kind of option. The marker is inserted unconditionally, never skipped
 * because the line already carries one: CPython stops parsing at -c and
 * passes a later `--` through as data (`python3 -c p -- -u` gives the
 * program `['-c', '--', '-u']`), so the parser must consume exactly the
 * one added here and leave any typed one alone.
 *
 * Only the option run before the first operand is scanned. A -c after an
 * operand belongs to the program (`python3 s.py -c x`), and the operand
 * already ended option parsing by itself.
 *
 * The scan walks a short cluster letter by letter rather than matching
 * the word's prefix, because the carrier need not be first: CPython
 * reads `python3 -uc 'p' -v` and `python3 -uc'p' -v` the same way it
 * reads the unclustered forms, handing `-v` to the program.
 */
export function endOptionsAfterProgram(name: string, words: string[]): string[] {
  const carriers = PROGRAM_OPTIONS[name]
  if (carriers === undefined) return words
  // Value spellings say which words carry a value, so `-W ignore -c p`
  // steps over `ignore` instead of reading it as the first operand.
  const spec = SPECS[name]
  if (spec === undefined) return words
  const compiled = compileSpec(spec)
  let i = 0
  while (i < words.length) {
    const word = words[i] ?? ''
    if (word === '--') return words
    // The first operand, which ended option parsing by itself.
    if (!word.startsWith('-') || word === '-') return words
    if (word.startsWith('--')) {
      const attached = word.includes('=')
      const longName = word.split('=', 1)[0] ?? word
      i += attached || !compiled.longValueSpellings.has(longName) ? 1 : 2
      continue
    }
    const after = clusterHandoff(word, i, carriers, compiled.valueSpellings)
    if (after === null) {
      i += clusterWords(word, compiled.valueSpellings)
      continue
    }
    // Nothing to hand over, and a detached form with no value at all is
    // the parser's refusal to report, not ours to turn into a program
    // named `--`.
    if (after >= words.length) return words
    return [...words.slice(0, after), '--', ...words.slice(after)]
  }
  return words
}

// bash 5.2's own builtins (`compgen -b` on debian:stable-slim). `type`
// calls one of these a shell builtin and `command -v` prints it bare,
// even where a program of the same name is on PATH too (echo, test,
// pwd); any other word mirage runs is a program, reported by its path.
export const BASH_BUILTINS: ReadonlySet<string> = new Set([
  '.',
  ':',
  '[',
  'alias',
  'bg',
  'bind',
  'break',
  'builtin',
  'caller',
  'cd',
  'command',
  'compgen',
  'complete',
  'compopt',
  'continue',
  'declare',
  'dirs',
  'disown',
  'echo',
  'enable',
  'eval',
  'exec',
  'exit',
  'export',
  'false',
  'fc',
  'fg',
  'getopts',
  'hash',
  'help',
  'history',
  'jobs',
  'kill',
  'let',
  'local',
  'logout',
  'mapfile',
  'popd',
  'printf',
  'pushd',
  'pwd',
  'read',
  'readarray',
  'readonly',
  'return',
  'set',
  'shift',
  'shopt',
  'source',
  'suspend',
  'test',
  'times',
  'trap',
  'true',
  'type',
  'typeset',
  'ulimit',
  'umask',
  'unalias',
  'unset',
  'wait',
])

// The builtins that are the shell's own, which no program loader can
// find: `find -exec` execs through execvp and sees nothing the shell
// defined, so these heads are `find: 'cd': No such file or directory`
// (findutils 4.10 on debian:stable-slim, where `kill` is bash's alone
// since procps is absent), while `echo`, `sh`, `xargs` or `python3` are
// programs there as well as builtins here.
export const SHELL_ONLY_BUILTINS: ReadonlySet<string> = new Set([
  '.',
  ':',
  'alias',
  'bg',
  'break',
  'builtin',
  'cd',
  'command',
  'compgen',
  'complete',
  'continue',
  'declare',
  'disown',
  'eval',
  'exec',
  'exit',
  'export',
  'fg',
  'getopts',
  'hash',
  'help',
  'history',
  'jobs',
  'kill',
  'let',
  'local',
  'mapfile',
  'read',
  'readarray',
  'readonly',
  'return',
  'set',
  'shift',
  'shopt',
  'source',
  'trap',
  'type',
  'typeset',
  'ulimit',
  'umask',
  'unalias',
  'unset',
  'wait',
])

export const SHELL_NAMES: ReadonlySet<string> = new Set([
  ...Object.values(ShellBuiltin),
  ...UNSUPPORTED_BUILTINS,
])

/**
 * Head words no CLI is installed under (`ToolRegistry.checkName`): a
 * builtin, a keyword or a namespace command answers first.
 */
export const NOT_INSTALLABLE: ReadonlySet<string> = new Set([
  ...SHELL_NAMES,
  ...JOB_BUILTINS,
  ...KEYWORDS,
  ...NAMESPACE_COMMANDS,
])
