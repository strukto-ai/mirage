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

import { findLayout } from '../../../rs/find.ts'
import { recurses } from '../../../commands/builtin/generic/grep.ts'
import { runMode } from '../../../commands/builtin/generic/rg.ts'
import { PROGRAM_FILE_KEYS } from '../../../commands/builtin/constants.ts'
import type { CLI } from '../../../commands/cli/types.ts'
import { SPECS } from '../../../commands/spec/index.ts'
import { isBuiltinGrammar, isSearchCommand } from '../../../commands/spec/builtins.ts'
import {
  OWN_OPTION_LOOP,
  REFUSED,
  STDIN_DASH_COMMANDS,
  STDIN_DASH_LEADING,
} from '../../../commands/spec/constants.ts'
import { type CommandSpec, WordKind } from '../../../commands/spec/types.ts'
import { FlagView } from '../../../commands/spec/flag_view.ts'
import { parseCommand, parseToKwargs } from '../../../commands/spec/parser.ts'
import { SharedInput } from '../../../io/async_line_iterator.ts'
import { DeviceInput, DirectoryInput, UnreadableInput, type ByteSource } from '../../../io/types.ts'
import { STDIN_ENTRY, STDIN_PATHS } from '../../../shell/constants.ts'
import { dotRefusal } from '../../../commands/builtin/utils/paths.ts'
import { attachedStat, stdinTarget } from '../../../commands/builtin/utils/stream.ts'
import { classify } from '../../../errors/classify.ts'
import { Follow, PathSpec, type StatFn } from '../../../types.ts'
import type { NamespaceReader } from '../../dispatcher/reader.ts'
import { type MountRegistry } from '../../mount/registry.ts'
import type { SessionAccess } from '../../../view/types.ts'
import { classifyBarePath } from '../../expand/classify/index.ts'
import { isAssignment } from '../../../commands/builtin/generic/awk.ts'

// The commands that follow an operand naming standard input to what it has
// open, where their options follow a link; any other reads it as its input.
export const STDIN_FOLLOWERS: ReadonlySet<string> = new Set(['ls', 'dir', 'vdir', 'find', 'du'])

// Commands a bare invocation points at the working directory, mapped to
// the typed spelling their synthetic operand carries. GNU find/tree/du/
// ls behave exactly as if `.` had been typed (./-prefixed output); GNU
// grep -r and bare rg print bare relative names (empty raw). Two gates:
// grep only defaults under -r/-R (and ignores stdin, GNU's rule); rg
// yields to an attached stdin, even an empty one (its readable-stdin
// rule), unless `-f -` reads it for patterns or --files lists. All pinned
// on debian:stable-slim / ripgrep 14.
export const CWD_DEFAULT_RAW: Record<string, string> = {
  grep: '',
  rg: '',
  find: '.',
  tree: '.',
  du: '.',
  ls: '.',
  dir: '.',
  vdir: '.',
}

// The path options whose file the handler itself reads or writes through
// the dispatcher, keyed by command, valued by kwarg name: curl's -o and -D,
// jq's --rawfile and --slurpfile, rg's --ignore-file, and grep's
// --exclude-from, which the executor reads with the pattern files. Like a
// program file, such a file is no operand of the mount the line runs on, so
// it routes nothing: the line runs where its positional operands (or the
// cwd) put it, and `-o` and `-D` on two mounts, or `--slurpfile` over a
// process substitution, is not cross-mount.
export const DISPATCH_FLAG_KEYS: Readonly<Record<string, readonly string[]>> = {
  curl: ['output', 'dump_header'],
  grep: ['exclude_from'],
  rg: ['ignore_file'],
  jq: ['rawfile', 'slurpfile'],
}

// The synthetic cwd operand for a CWD_DEFAULT_RAW command typed bare.
// Injected before routing, so mount resolution, fan-out across
// descendant mounts, and respellRaw treat it exactly like a typed
// operand; backends never see the difference.
export function defaultCwdOperand(
  parts: readonly (string | PathSpec)[],
  cmdName: string,
  registry: MountRegistry,
  cwd: string,
  stdin: ByteSource | null,
): PathSpec | null {
  const spec = SPECS[cmdName]
  if (spec === undefined) return null
  // A typed `-` goes back to the parser as itself, as it does from
  // parseFlags, so `rg -f -` reads as stdin rather than a file `/-`.
  let argv = parts
    .slice(1)
    .map((p) => (typeof p === 'string' ? p : p.rawPath === '-' ? '-' : p.virtual))
  if (cmdName === 'find') {
    // Only the words before the expression can be start points: an
    // `-exec` command word or a `-newer` reference is the parser's.
    // -files0-from names the start points in their place.
    const start = findLayout(argv).start
    if (argv.slice(start).includes('-files0-from')) return null
    argv = argv.slice(0, start)
  }
  const parsed = parseCommand(spec, argv, cwd, cmdName)
  if (parsed.paths().length > 0) return null
  // --type-list reads no path, so there is no cwd to walk.
  if (cmdName === 'rg' && runMode(new FlagView(parseToKwargs(parsed), spec)) === 'type_list') {
    return null
  }
  // The list names the operands in the cwd's place.
  if (
    cmdName === 'du' &&
    new FlagView(parseToKwargs(parsed), spec).raw('files0_from') !== undefined
  ) {
    return null
  }
  if (cmdName === 'grep') {
    if (!recurses(new FlagView(parseToKwargs(parsed), spec))) return null
  } else if (
    cmdName === 'rg' &&
    stdin !== null &&
    !(stdin instanceof DeviceInput || stdin instanceof DirectoryInput) &&
    !(stdin instanceof UnreadableInput && stdin.closed)
  ) {
    const fl = new FlagView(parseToKwargs(parsed), spec)
    // `-f -` reads the attached stdin for patterns first, and --files lists
    // rather than searches, and either leaves ripgrep nothing to do with
    // stdin but walk the cwd instead. A stdin that is no file, FIFO or socket
    // (`< /dev/null`, `< dir`), or no descriptor at all (`<&-`), is not
    // searched either (grep_cli::is_readable_stdin, ripgrep 14.1.1).
    if (!fl.asList('file').includes('-') && runMode(fl) !== 'files') return null
  }
  const operand = classifyBarePath('.', registry, cwd)
  if (typeof operand === 'string') return null
  return new PathSpec({
    virtual: operand.virtual,
    directory: operand.directory,
    vfsPath: operand.vfsPath,
    pattern: operand.pattern,
    resolved: operand.resolved,
    rawPath: CWD_DEFAULT_RAW[cmdName] ?? '',
  })
}

/**
 * A command's words with each operand whose dots lead to standard input
 * (`nope/../dev/stdin`) walked, and one the walk refuses marked so: no
 * dispatched read of the descriptor would walk it. Mirrors Python's
 * walked_stdin.
 */
export async function walkedStdin(
  parts: readonly (string | PathSpec)[],
  stdin: ByteSource | null,
  stat: StatFn,
  follow: (path: string) => string,
): Promise<(string | PathSpec)[]> {
  const words = [...parts]
  for (const [at, word] of parts.entries()) {
    if (!(word instanceof PathSpec) || !STDIN_PATHS.has(word.virtual) || word.dotted === null)
      continue
    const refusal = await dotRefusal(attachedStat(stat, stdin), word, follow)
    if (refusal === null) continue
    const why = classify(refusal)
    words[at] = new PathSpec({
      virtual: word.virtual,
      directory: word.directory,
      vfsPath: word.vfsPath,
      rawPath: word.rawPath,
      dotted: word.dotted,
      walkError: why === 'ENOTDIR' || why === 'ELOOP' ? why : 'ENOENT',
    })
  }
  return words
}

/**
 * A command's words with each operand naming standard input resolved as
 * Linux resolves its link to the descriptor. The descriptor's own entry
 * (`/dev/fd/0`) is not there with no descriptor open (`<&-`). A slash after
 * the name lands on the directory a redirect opened (`< dir`), and is a walk
 * that fails anywhere else: ENOTDIR on what is open, ENOENT on none. A
 * command that follows the link (`follows`) lands on what the descriptor has
 * open, a file, device or directory, or on a directory alone where it
 * follows only to one (ls); an operand that lands keeps the name typed, and
 * one neither resolves stands as the link itself. Mirrors Python's
 * followed_stdin.
 */
export function followedStdin(
  parts: readonly (string | PathSpec)[],
  stdin: ByteSource | null,
  follows: Follow,
): (string | PathSpec)[] {
  const directory =
    stdin instanceof DirectoryInput ? stdin : stdin instanceof SharedInput ? stdin.directory : null
  const folder = directory?.path ?? null
  const target = stdinTarget(stdin)
  return parts.map((word) => {
    if (!(word instanceof PathSpec) || !STDIN_PATHS.has(word.virtual) || word.walkError !== null)
      return word
    const slash = word.rawPath.endsWith('/')
    const lands =
      slash || follows === Follow.DIRECTORY
        ? folder
        : follows === Follow.LAST && target?.startsWith('/') === true
          ? target
          : null
    const dangles =
      lands === null &&
      target === null &&
      (slash || follows === Follow.LAST || word.virtual === STDIN_ENTRY)
    if (lands === null && !dangles && !slash) return word
    const named = lands === null ? word : PathSpec.fromStrPath(lands)
    return new PathSpec({
      virtual: named.virtual,
      directory: named.directory,
      vfsPath: named.vfsPath,
      rawPath: word.rawPath,
      dotted: named.dotted,
      walkError: lands !== null ? null : dangles ? 'ENOENT' : 'ENOTDIR',
    })
  })
}

export function pathFlagScopes(cmdName: string, argv: string[], cwd: string): PathSpec[] {
  const spec = SPECS[cmdName]
  if (spec === undefined) return []
  const parsed = parseCommand(spec, argv, cwd, cmdName)
  const kwargs = parseToKwargs(parsed)
  const flagPaths = [...parsed.pathFlagValues]
  // A program file and a dispatched option's file are read or written through the
  // dispatcher, not on the line's mount. A pair's name slots are words, never
  // resolved paths, so they match nothing here.
  for (const key of [PROGRAM_FILE_KEYS[cmdName], ...(DISPATCH_FLAG_KEYS[cmdName] ?? [])]) {
    if (key === undefined) continue
    const value = kwargs[key]
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item !== 'string') continue
      const index = flagPaths.indexOf(item)
      if (index >= 0) flagPaths.splice(index, 1)
    }
  }
  return flagPaths.map(
    (value) =>
      new PathSpec({
        virtual: value,
        directory: value,
        vfsPath: '',
        rawPath: value,
      }),
  )
}

/**
 * The path operands a line names positionally, flag values left out.
 *
 * Classification turns every path-shaped word into a PathSpec, including the
 * value of a path-valued flag, so the classified word list cannot tell
 * `tar -xf a.tar -C /mnt` (extract INTO a mount) from `tar -cf a.tar /mnt`
 * (archive a whole mount). Only the spec knows which slot a word filled, so
 * this asks it and keeps the classified spec for each surviving operand,
 * whose `rawPath` is what a message should name.
 */
export function positionalScopes(
  cmdName: string,
  argv: string[],
  cwd: string,
  words: readonly (string | PathSpec)[],
): PathSpec[] {
  const spec = SPECS[cmdName]
  if (spec === undefined) {
    return words.filter((p): p is PathSpec => p instanceof PathSpec)
  }
  const parsed = parseCommand(spec, argv, cwd, cmdName)
  const byVirtual = new Map<string, PathSpec>()
  for (const word of words) {
    if (word instanceof PathSpec) byVirtual.set(word.virtual, word)
  }
  return parsed.args
    .filter(([, kind]) => kind === 'path')
    .map(
      ([value]) =>
        byVirtual.get(value) ??
        new PathSpec({ virtual: value, directory: value, vfsPath: '', rawPath: value }),
    )
}

/** The handler will answer help, version or a refusal before reading any input files. */
export function optionLoopExits(
  cmdName: string,
  spec: CommandSpec | null,
  argv: string[],
  cwd: string,
): boolean {
  if (spec === null || !OWN_OPTION_LOOP.has(cmdName) || !isBuiltinGrammar(cmdName, spec))
    return false
  const parsed = parseCommand(spec, argv, cwd, cmdName)
  const fl = new FlagView(parseToKwargs(parsed), spec)
  return fl.occurrences('help', 'version', REFUSED).length > 0
}

/**
 * The classified path words that route a line. Classification makes a dispatched
 * option's file a path word like any other, so a command in DISPATCH_FLAG_KEYS
 * routes by its positional operands alone; every other command by all its
 * path words.
 */
export function routedOperands(
  cmdName: string,
  argv: string[],
  cwd: string,
  words: readonly (string | PathSpec)[],
  pathScopes: PathSpec[],
): PathSpec[] {
  if (!(cmdName in DISPATCH_FLAG_KEYS)) return pathScopes
  return positionalScopes(cmdName, argv, cwd, words)
}

/**
 * Drop the operands that name no path from a line's routing words. An awk
 * `var=value` operand is an assignment awk makes when its input reaches
 * it, so it routes nowhere: `awk p /data/a x=1 /data/b` runs on /data like
 * the same line without it. A lone `-` is standard input to the commands in
 * STDIN_DASH_COMMANDS, so it routes nowhere either, past STDIN_DASH_LEADING's
 * leading operands only where it names an output (split's PREFIX). Builtin
 * searches also read named stdin aliases from the descriptor.
 */
export function routableScopes(cmdName: string, scopes: PathSpec[]): PathSpec[] {
  if (isSearchCommand(cmdName)) {
    return scopes.filter((path) => path.rawPath !== '-' && !STDIN_PATHS.has(path.virtual))
  }
  const leading = STDIN_DASH_LEADING.get(cmdName) ?? scopes.length
  const routed = STDIN_DASH_COMMANDS.has(cmdName)
    ? scopes.filter((s, index) => s.rawPath !== '-' || index >= leading)
    : scopes
  if (cmdName !== 'awk') return routed
  return routed.filter((s) => !isAssignment(s.rawPath))
}

/** Whether the followed, routable operands span visible owners. */
export function operandsSpanMounts(operands: PathSpec[], reader: NamespaceReader): boolean {
  let firstOwner: string | null = null
  for (const path of operands) {
    const owner = reader.mountOf(path)
    if (owner === null) continue
    if (firstOwner === null) firstOwner = owner
    else if (firstOwner !== owner) return true
  }
  return false
}

/** Combine positional and path-flag scopes, keeping operand order. */
export function mergeScopes(positional: PathSpec[], flagScopes: PathSpec[]): PathSpec[] {
  const merged = [...positional]
  const seen = new Set(merged.map((p) => p.virtual))
  for (const scope of flagScopes) {
    if (!seen.has(scope.virtual)) {
      seen.add(scope.virtual)
      merged.push(scope)
    }
  }
  return merged
}

/**
 * The command tree a head word walks: an installed CLI's, else one the
 * mount serving the name registered (`MountEntry.cliFor`). A tree on a mount
 * runs on the mount that serves its name, the working directory's when it
 * has one, else the first that does, never by operand path: its walk, not a
 * spec, says which words are paths. Mirrors Python's `command_tree`.
 */
export function commandTree(
  registry: MountRegistry,
  name: string,
  cwd: string,
  argv?: readonly string[],
  access?: SessionAccess,
): CLI | null {
  const install = registry.tools.get(name)
  if (install !== null) return install.cli
  if (!registry.servesTree(name)) return null
  const mount =
    argv === undefined
      ? registry.commandMount(name, [], cwd, access)
      : registry.invocationMount(name, [], cwd, argv, access)
  return mount?.cliFor(name) ?? null
}

/**
 * The classified path words a builtin's grammar reads as path operands. Read
 * by position, so neither an option's value nor a text operand (grep's
 * pattern) counts even where its spelling repeats a path operand's, and a
 * word the classifier left as text never counts.
 */
export function operandPaths(
  cmdName: string,
  words: readonly (string | PathSpec)[],
  cwd: string,
): PathSpec[] {
  const spec = SPECS[cmdName]
  if (spec === undefined) return words.filter((p): p is PathSpec => p instanceof PathSpec)
  const argv = words.map((p) => (typeof p === 'string' ? p : p.virtual))
  const parsed = parseCommand(spec, argv, cwd, cmdName)
  return words.filter(
    (p, i): p is PathSpec =>
      p instanceof PathSpec &&
      parsed.wordRoles[i] === WordKind.OPERAND &&
      parsed.wordKinds[i] === 'path',
  )
}
