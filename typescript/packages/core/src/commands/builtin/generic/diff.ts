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

import { chunks } from '../../../io/cooperative.ts'
import { MemoryExhausted, PipeClosed } from '../../../io/errors.ts'
import { OutputStream, closeQuietly, ensureStream } from '../../../io/stream.ts'
import { comparePair } from '../../../rs/diff.ts'
import type { DiffOptions, PairResult } from '../../../rs/diff_types.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { byteView, decodeText, encodeText, fromByteView, utf8Locale } from '../../../shell/bytes.ts'
import { refused } from '../../../rs/scan.ts'
import { openStreamSync } from '../../../rs/stream.ts'
import type { Argument } from '../../spec/types.ts'
import { compileSpec } from '../../spec/compile.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { mountKey, mountPrefixOf } from '../../../utils/key_prefix.ts'
import { concat } from '../../../utils/bytes.ts'
import { DirectoryInput, IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import {
  FileType,
  Follow,
  LINK_TARGET_KEY,
  LineFacts,
  type FileStat,
  PathSpec,
  type ReaddirFn,
  type StatFn,
} from '../../../types.ts'
import { gnuBasename } from '../../../utils/path.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import type { Context } from '../../types.ts'
import type { LinkView, StatPath } from '../../../view/types.ts'
import { formatFsError } from '../../../errors/render.ts'
import { ApiError } from '../../../core/api/errors.ts'
import { CommandTimeoutError } from '../../../errors/types.ts'
import { fsStrerror, isEnoent, isFsError } from '../../../errors/fs.ts'
import { posixPhrase } from '../../../errors/posix.ts'
import { followedStat } from '../../../view/namespace_view.ts'
import { extraOperandError, missingOperandError } from '../../spec/usage.ts'
import { isStdin, stdinStat, stdinStream } from '../utils/stream.ts'
import { UsageError } from '../../errors.ts'
import { beforeFullWalk, depthFirst } from '../utils/tree.ts'
import { CommandName, type FlagValue, type ParsedFlagValue } from '../../spec/types.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import { fnmatch } from '../../../utils/fnmatch.ts'
import { globLevel } from '../../../utils/glob_walk.ts'
import { shellQuote } from '../../../utils/quote.ts'
import { contextTime, fullIsoTime } from '../utils/formatting.ts'
import { zoneFromEnv, type Zone } from '../../../utils/timezone.ts'
import { linksOf, dispatchOf } from '../utils/links.ts'
import { vfsStatPath } from '../utils/paths.ts'
import { systemDate } from '../../../utils/clock.ts'
import { getLogger } from '../../../utils/log.ts'
import type { Nested } from '../utils/types.ts'

const logger = getLogger('mirage.commands.builtin.generic.diff')

const ENC = new TextEncoder()
const DEC = new TextDecoder('utf-8', { fatal: false })

/** diff's line, parsed: one output style, what the comparison sets aside,
 * and how lines are written; patterns and widths are spelled one character
 * per byte, as the engine reads them. Mirrors Python's DiffFlags. */
export interface DiffFlags {
  /** Every pair shares these options. Its own operands determine labels and headers. */
  readonly options: Omit<DiffOptions, 'old_label' | 'new_label' | 'old_header' | 'new_header'>
  readonly labels: readonly string[]
  readonly recursive: boolean
  /** -N reads a file missing on either side as empty. */
  readonly newFile: boolean
  /** --unidirectional-new-file (or -N) reads one missing from the first so. */
  readonly newFirst: boolean
  /** -s reports a pair that does not differ. */
  readonly identical: boolean
  /** Each -x pattern and each -X file, with whether it was typed where
   * --ignore-file-name-case held: such a pattern matches without case. */
  readonly exclude: readonly (readonly [string, boolean])[]
  readonly excludeFrom: readonly (readonly [PathSpec, boolean])[]
  /** -S starts a comparison of two directories at this name. */
  readonly startingFile: string | null
  /** --ignore-file-name-case pairs names that differ only by case. */
  readonly ignoreNameCase: boolean
  /** --no-dereference compares a link as itself: by the path it holds. */
  readonly noDereference: boolean
  /** --from-file compares it with each operand, --to-file each with it. */
  readonly fromFile: PathSpec | null
  readonly toFile: PathSpec | null
}

// The options diff checks where each was typed, by spec name: the engine
// reads them in that order and refuses the first that breaks a rule.
const TYPED: readonly string[] = [
  'normal',
  'ed',
  'rcs',
  'side_by_side',
  'c',
  'C',
  'context',
  'u',
  'U',
  'unified',
  'show_c_function',
  'width',
  'tabsize',
  'horizon_lines',
  'color',
  'label',
  'ignore_matching_lines',
  'show_function_line',
  'starting_file',
  'from_file',
  'to_file',
  'ifdef',
  'line_format',
  'old_line_format',
  'new_line_format',
  'unchanged_line_format',
  'old_group_format',
  'new_group_format',
  'unchanged_group_format',
  'changed_group_format',
]
// The options naming a file, whose word the engine compares as typed.
const WORDS: readonly string[] = ['from_file', 'to_file']

/** What the typed options settle: the output style, the context, the tab
 * stops, and a merged output's line and group formats. Mirrors Python's
 * `_Settled`. */
type Settled = Pick<
  DiffFlags['options'],
  'mode' | 'context' | 'tab_size' | 'line_formats' | 'group_formats'
>

// Each value the options were typed with, in order, null for a bare long
// one. Mirrors Python's `_typed`.
function typed(fl: FlagView, ...names: string[]): (string | null)[] {
  return fl
    .occurrences(...names)
    .filter(([, value]) => value !== false)
    .map(([, value]) => (value === true ? null : String(value)))
}

// diff's checked options in the order typed, `[name, value]` each: a bare
// option's value null, a file's the word typed, and any other one character
// per byte. `occurrences` are the options in TYPED that were read, in the
// order typed. Mirrors Python's `_typed_options`.
function typedOptions(
  fl: FlagView,
  occurrences: readonly [string, ParsedFlagValue][],
): [string, string | null][] {
  const words = new Map<string, string[]>()
  for (const option of WORDS) {
    words.set(
      option,
      fl.asPaths(option).map((p) => p.rawPath),
    )
  }
  const options: [string, string | null][] = []
  for (const [name, value] of occurrences) {
    if (value === false) continue
    const word = words.get(name)?.shift()
    if (word !== undefined) options.push([name, byteView(word)])
    else if (value === true) options.push([name, null])
    else options.push([name, byteView(String(value))])
  }
  return options
}

// What the options settle, each checked by the diff engine where it was
// typed and before any operand is read, a pattern as the comparison reads
// it; or diff's refusal of the first that breaks a rule, exit 2. Mirrors
// Python's `_settle`.
function settle(options: [string, string | null][], utf8: boolean): Settled | IOResult {
  let engine
  try {
    engine = openStreamSync('diff', { typed: options, utf8 })
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return refused(err)
  }
  try {
    return JSON.parse(DEC.decode(engine.metadata())) as Settled
  } finally {
    engine.close()
  }
}

// The -x patterns and the -X files, each with whether
// --ignore-file-name-case held where it was typed, and whether it holds at
// the line's end. Mirrors Python's `_excludes`.
function excludes(fl: FlagView): [[string, boolean][], [PathSpec, boolean][], boolean] {
  let folded = false
  const patterns: [string, boolean][] = []
  const files: boolean[] = []
  for (const [name, value] of fl.occurrences(
    'exclude',
    'exclude_from',
    'ignore_file_name_case',
    'no_ignore_file_name_case',
  )) {
    if (value === false) continue
    if (name === 'exclude') patterns.push([String(value), folded])
    else if (name === 'exclude_from') files.push(folded)
    else folded = name === 'ignore_file_name_case'
  }
  const paths = fl.asPaths('exclude_from')
  if (paths.length !== files.length) {
    throw new Error(`diff's tape holds other -X words than its ${String(paths.length)} paths`)
  }
  return [patterns, paths.map((path, at) => [path, files[at] ?? false]), folded]
}

// What the diff engine refuses of the options taken so far, in the order
// typed: diff's stderr and exit status, or null. Mirrors Python's
// `_engine_refusal`.
function engineRefusal(
  fl: FlagView,
  taken: readonly [string, ParsedFlagValue][],
  utf8: boolean,
): [Uint8Array, number] | null {
  try {
    openStreamSync('diff', { typed: typedOptions(fl, taken), utf8 }).close()
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return [fromByteView(`${err.message}\n`), err.status]
  }
  return null
}

// The patterns of each -X file among the options (those in TYPED and the -X
// files, in the order typed), read where it was typed, each with whether
// --ignore-file-name-case held for its file, and the first thing diffutils'
// option loop refuses of them: an option the engine refuses before a file, or
// a file that cannot be read. With no reader, no file is read. Mirrors
// Python's `_read_in_order`.
async function readInOrder(
  fl: FlagView,
  occurrences: readonly [string, ParsedFlagValue][],
  utf8: boolean,
  stream: ((path: PathSpec) => AsyncIterable<Uint8Array>) | null,
): Promise<[[string, boolean][], [Uint8Array, number] | null]> {
  const files = excludes(fl)[1][Symbol.iterator]()
  const taken: [string, ParsedFlagValue][] = []
  const patterns: [string, boolean][] = []
  for (const [name, value] of occurrences) {
    if (name !== 'exclude_from') {
      taken.push([name, value])
      continue
    }
    if (value === false) continue
    const refusal = engineRefusal(fl, taken, utf8)
    if (refusal !== null) return [patterns, refusal]
    const next = files.next()
    if (next.done === true) continue
    const [source, nocase] = next.value
    if (stream === null) continue
    let text: string
    try {
      text = decodeText(await materialize(stream(source)))
    } catch (err) {
      if (isFsError(err)) return [patterns, [formatFsError('diff', err, [source]), 2]]
      if (!(err instanceof ApiError)) throw err
      return [patterns, [encodeText(`diff: ${err.message}\n`), 2]]
    }
    for (const line of text.split('\n')) if (line !== '') patterns.push([line, nocase])
  }
  return [patterns, engineRefusal(fl, taken, utf8)]
}

/**
 * What diff refuses among the options typed before a refused word: its stderr
 * and exit status, or null when nothing before the word is refused.
 * `refusals` are the parser's, each as how many tape entries it read before it
 * and the line getopt printed for it; diff's loop stops at the first.
 *
 * diffutils checks each option as its getopt loop takes it and reads a -X file
 * there, and the loop stops at the first word getopt refuses, so `diff
 * --color=bogus --nope a b` refuses the color, `diff -u -c --nope a b` the
 * second style and `diff -X missing --nope a b` the file. A pattern is
 * compiled in the session's locale, as the line's own run compiles it.
 * Mirrors loop_refusal in diff.py.
 */
export async function loopRefusal(
  ctx: Context,
  refusals: readonly (readonly [number, string])[],
): Promise<[Uint8Array, number] | null> {
  const fl = new FlagView(ctx.flags, specOf('diff'))
  const vfs = ctx.vfs
  const [, refusal] = await readInOrder(
    fl,
    fl.occurrencesBefore(refusals[0]?.[0] ?? 0, ...TYPED, 'exclude_from'),
    utf8Locale(ctx.env),
    vfs === undefined
      ? null
      : stdinStream(async function* (path: PathSpec) {
          yield await vfs.read(path)
        }, ctx.stdin),
  )
  return refusal
}

/**
 * diff's options as `parseFlags` reads them, each -X file read where
 * diffutils' option loop reads it: an option refused before the file is
 * reported first, and so is a file that cannot be read before an option
 * refused after it (`diff -X missing --color=bogus a b` reports the file, and
 * `diff -X - -X missing a b < dir` the directory on stdin). `stream` reads a
 * pattern file, `-` through the stdin cursor the comparison reads on from.
 * The flags, each file read into their patterns, or diff's refusal, exit 2.
 * Mirrors Python's `read_flags`.
 */
export async function readFlags(
  bag: Record<string, FlagValue>,
  utf8: boolean,
  stream: (path: PathSpec) => AsyncIterable<Uint8Array>,
): Promise<DiffFlags | IOResult> {
  const fl = new FlagView(bag, specOf('diff'))
  const [patterns, refusal] = await readInOrder(
    fl,
    fl.occurrences(...TYPED, 'exclude_from'),
    utf8,
    stream,
  )
  if (refusal !== null) {
    const [stderr, exitCode] = refusal
    return new IOResult({ exitCode, stderr })
  }
  const parsed = parseFlags(bag, utf8)
  if (parsed instanceof IOResult) return parsed
  return {
    ...parsed,
    exclude: [...parsed.exclude, ...patterns],
    excludeFrom: [],
  }
}

/**
 * diff's options, the ones diffutils refuses before any operand refused
 * here, in the order typed: two output styles, a third --label, an unknown
 * --color, a format given twice, and a length, width, tab size or pattern
 * the diff engine refuses (exit 2). A valid --color changes nothing: output
 * is never colored. Mirrors Python's `parse_flags`.
 */
export function parseFlags(bag: Record<string, FlagValue>, utf8 = false): DiffFlags | IOResult {
  const fl = new FlagView(bag, specOf('diff'))
  const settled = settle(typedOptions(fl, fl.occurrences(...TYPED)), utf8)
  if (settled instanceof IOResult) return settled
  const ignoreLines = fl.asList('ignore_matching_lines')
  const functionLines = fl.asList('show_function_line')
  const widths = typed(fl, 'width').filter((text): text is string => text !== null)
  const newFile = fl.asBool('new_file')
  const fromFile = fl.asPaths('from_file')[0] ?? null
  const toFile = fl.asPaths('to_file')[0] ?? null
  if (fromFile !== null && toFile !== null) {
    return new IOResult({
      exitCode: 2,
      stderr: ENC.encode('diff: --from-file and --to-file both specified\n'),
    })
  }
  const [exclude, excludeFrom, ignoreNameCase] = excludes(fl)
  return {
    options: {
      mode: settled.mode,
      context: settled.context,
      ignore_case: fl.asBool('ignore_case'),
      ignore_all_space: fl.asBool('ignore_all_space'),
      ignore_space_change: fl.asBool('ignore_space_change'),
      ignore_tab_expansion: fl.asBool('ignore_tab_expansion'),
      ignore_trailing_space: fl.asBool('ignore_trailing_space'),
      strip_trailing_cr: fl.asBool('strip_trailing_cr'),
      ignore_blank_lines: fl.asBool('ignore_blank_lines'),
      ignore_lines: ignoreLines.map((text) => byteView(text)),
      function_lines: functionLines.map((text) => byteView(text)),
      show_c_function: fl.asBool('show_c_function'),
      expand_tabs: fl.asBool('expand_tabs'),
      initial_tab: fl.asBool('initial_tab'),
      widths: widths.map((text) => byteView(text)),
      suppress_common: fl.asBool('suppress_common_lines'),
      left_column: fl.asBool('left_column'),
      text: fl.asBool('text'),
      brief: fl.asBool('brief'),
      minimal: fl.asBool('minimal'),
      utf8,
      tab_size: settled.tab_size,
      line_formats: settled.line_formats,
      group_formats: settled.group_formats,
    },
    labels: fl.asList('label'),
    recursive: fl.asBool('recursive'),
    newFile,
    newFirst: newFile || fl.asBool('unidirectional_new_file'),
    identical: fl.asBool('report_identical_files'),
    exclude,
    excludeFrom,
    startingFile: fl.asList('starting_file')[0] ?? null,
    ignoreNameCase,
    noDereference: fl.asBool('no_dereference'),
    fromFile,
    toFile,
  }
}

/** What diff says as it gives up on a comparison and on every one after
 * it. Mirrors Python's `_Fatal`. */
class Fatal extends Error {
  constructor(readonly stderr: Uint8Array) {
    super('diff gave up')
  }
}

interface Walk {
  readonly signal: AbortSignal | undefined
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>
  readdir: ReaddirFn
  stat: StatFn
  flags: DiffFlags
  excluded: readonly (readonly [string, boolean])[]
  switches: string
  statPath: StatPath | null
  zone: Zone
  // An entry diff could not compare, reported as it goes on (exit 2).
  readonly trouble: Uint8Array[]
  // The directory a path resolves to, where diff follows links.
  real: ((virtual: string) => string) | null
  // A regular file's size, null when unknown, for -q to answer unread.
  sizeOf: ((p: PathSpec) => Promise<number | null>) | null
  // The namespace's links, which --no-dereference reads as themselves.
  links: LinkView | undefined
  // What standard input held, read once, when it is named on both sides.
  held: Uint8Array | null
  // Told the files the comparison is about to read, in order.
  reads: ((files: readonly PathSpec[]) => void) | undefined
  // How many entries the mount serving a path is asked for together.
  concurrentReads: ((path: string) => number) | undefined
}

type Absent = readonly [boolean, boolean]

const PRESENT: Absent = [false, false]

// How diff names each type but a regular file, which it calls a regular
// file or a regular empty file by its size (diffutils 3.10).
const TYPE_NAMES: ReadonlyMap<FileType, string> = new Map([
  [FileType.DIRECTORY, 'directory'],
  [FileType.SYMLINK, 'symbolic link'],
  [FileType.CHAR_DEVICE, 'character special file'],
  [FileType.BLOCK_DEVICE, 'block special file'],
  [FileType.FIFO, 'fifo'],
  [FileType.SOCKET, 'socket'],
])

// The characters GNU diff spells as a C escape in a header name. Any other
// control character is three octal digits.
const HEADER_ESCAPES: Readonly<Record<string, string>> = {
  '\x07': 'a',
  '\b': 'b',
  '\t': 't',
  '\n': 'n',
  '\v': 'v',
  '\f': 'f',
  '\r': 'r',
  '"': '"',
  '\\': '\\',
}

/**
 * A file name as GNU diff writes it in a header line. GNU diff double-quotes
 * a name holding a space, a double quote, a backslash or a control
 * character, and writes each of those but the space as a C escape
 * (`"sp ace"`, `"t\\tab"`); any other name, bytes above ASCII included, is
 * written as it is. The `---` and `+++` lines and the `diff -r` line use it;
 * the `Only in` and `Files ... differ` lines do not. Mirrors Python's
 * `quote_header_name`.
 */
export function quoteHeaderName(name: string): string {
  const special = (ch: string): boolean =>
    ch === ' ' || Object.hasOwn(HEADER_ESCAPES, ch) || ch < ' '
  if (!Array.from(name).some(special)) return name
  let out = ''
  for (const ch of name) {
    const escape = Object.hasOwn(HEADER_ESCAPES, ch) ? HEADER_ESCAPES[ch] : undefined
    if (escape !== undefined) out += '\\' + escape
    else if (ch < ' ') out += '\\' + ch.charCodeAt(0).toString(8).padStart(3, '0')
    else out += ch
  }
  return `"${out}"`
}

// What each side answers, the two asked together where their mounts take two
// calls at once, and the first side's failure thrown first. Mirrors Python's
// `_both_sides`.
async function bothSides<T>(
  walk: Walk,
  paths: readonly [PathSpec, PathSpec],
  ask: (side: 0 | 1) => Promise<T>,
): Promise<[T, T]> {
  const width = walk.concurrentReads
  const sides: readonly (0 | 1)[] = [0, 1]
  const answers: T[] = []
  const asked = globLevel(
    sides,
    ask,
    width === undefined ? undefined : (side) => width(paths[side].virtual),
  )
  for await (const answer of asked) answers.push(answer)
  return answers as [T, T]
}

// Whether diff reports a failure as trouble of its own, where any other ends
// the command. Mirrors Python's `_reported`.
function reported(err: unknown): boolean {
  if (isFsError(err)) return true
  return !(
    err instanceof Fatal ||
    err instanceof UsageError ||
    err instanceof CommandTimeoutError ||
    err instanceof MemoryExhausted ||
    err instanceof PipeClosed ||
    (err instanceof Error && err.name === 'AbortError')
  )
}

// The time a unified or context header gives one side, as diffutils prints
// it: the modification time as `%Y-%m-%d %H:%M:%S.%N %z` for a unified header
// and `%a %b %e %T %Y` for a context one, in the zone `TZ` names, read
// through the dispatcher as `stat` reads it, so a time `touch` keeps in the
// namespace shows; the epoch for a side -N reads as absent; and the present
// moment for standard input, as POSIX asks and diffutils does.
async function headerTime(walk: Walk, path: PathSpec, absent: boolean): Promise<string> {
  const layout = walk.flags.options.mode === 'context' ? contextTime : fullIsoTime
  if (absent) return layout(null, walk.zone)
  if (isStdin(path)) return layout(systemDate().toISOString(), walk.zone)
  const info =
    (walk.statPath !== null ? await walk.statPath(path) : null) ?? (await walk.stat(path))
  return layout(info.modified, walk.zone)
}

// A side's name, or the --label given for it. Mirrors Python's `_labelled`.
function labelled(walk: Walk, path: PathSpec, side: number): string {
  return walk.flags.labels[side] ?? path.rawPath
}

// An operand naming standard input by its device path, as the directory a
// `< dir` opened, which Linux's `/dev/stdin` leads to by that spelling; `-`
// stays standard input. Mirrors Python's `_stdin_directory`.
function stdinDirectory(path: PathSpec, stdin: ByteSource | null | undefined): PathSpec {
  if (
    !(stdin instanceof DirectoryInput) ||
    stdin.path === null ||
    path.rawPath === '-' ||
    !isStdin(path)
  )
    return path
  const directory = PathSpec.fromStrPath(stdin.path)
  return new PathSpec({
    virtual: directory.virtual,
    directory: directory.directory,
    vfsPath: directory.vfsPath,
    rawPath: path.rawPath,
  })
}

function childSpec(parent: PathSpec, name: string): PathSpec {
  const childPath = `${rstripSlash(parent.virtual)}/${name}`
  return new PathSpec({
    virtual: childPath,
    directory: childPath,
    resolved: false,
    vfsPath: mountKey(childPath, mountPrefixOf(parent.virtual, parent.vfsPath)),
    rawPath: `${rstripSlash(parent.rawPath)}/${name}`,
  })
}

function takesValue(option: Argument): boolean {
  return option.action !== 'store_true' && option.action !== 'count' && !(option.nargs === '?')
}

/**
 * The option words of a diff line, as GNU echoes them. GNU diff permutes its
 * options in front of its operands and prints them, word for word and in
 * order, on each `diff -r` header line: an option's detached value is its
 * own word, `--` is kept, and every operand is left out.
 */
export function switchWords(argv: readonly string[]): string[] {
  const options = compileSpec(specOf(CommandName.DIFF)).options
  const shorts = new Map(
    options.flatMap((o) =>
      o.names.filter((name) => !name.startsWith('--')).map((name) => [name.slice(1), o]),
    ),
  )
  const longs = new Map(
    options.flatMap((o) =>
      o.names.filter((name) => name.startsWith('--')).map((name) => [name.slice(2), o]),
    ),
  )
  const words: string[] = []
  let i = 0
  while (i < argv.length) {
    const word = argv[i] ?? ''
    i += 1
    if (word === '--') {
      words.push(word)
      break
    }
    if (!word.startsWith('-') || word === '-') continue
    words.push(word)
    if (word.startsWith('--')) {
      const name = word.slice(2).split('=')[0] ?? ''
      const found = longs.get(name)
      const matches =
        found !== undefined
          ? [found]
          : [...longs].filter(([n]) => n.startsWith(name)).map(([, o]) => o)
      const only = matches.length === 1 ? matches[0] : undefined
      if (!word.includes('=') && only !== undefined && takesValue(only) && i < argv.length) {
        words.push(argv[i] ?? '')
        i += 1
      }
      continue
    }
    for (let at = 1; at < word.length; at++) {
      const option = shorts.get(word[at] ?? '')
      if (option !== undefined && takesValue(option)) {
        if (at === word.length - 1 && i < argv.length) {
          words.push(argv[i] ?? '')
          i += 1
        }
        break
      }
    }
  }
  return words
}

// Whether -q knows the pair differs from its sizes alone: with no option
// that sets bytes aside it compares bytes, so two known sizes that differ answer it before
// either file is read. A stdin operand, a size not known, or a stat that
// fails leaves it to the read, which reports the failure. Mirrors Python's
// _sizes_differ.
async function sizesDiffer(
  walk: Walk,
  paths: readonly [PathSpec, PathSpec],
  absent: Absent,
): Promise<boolean> {
  const { options } = walk.flags
  const sizeOf = walk.sizeOf
  if (
    sizeOf === null ||
    options.ignore_case ||
    options.ignore_all_space ||
    options.ignore_space_change ||
    options.ignore_tab_expansion ||
    options.ignore_trailing_space ||
    options.strip_trailing_cr ||
    options.ignore_blank_lines ||
    options.ignore_lines.length > 0
  )
    return false
  const sizes: number[] = []
  for (const [index, path] of paths.entries()) {
    if (absent[index] === true) {
      sizes.push(0)
      continue
    }
    if (isStdin(path)) return false
    let size: number | null
    try {
      size = await sizeOf(path)
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.(`diff: no size for ${path.virtual}: ${String(err)}`)
      return false
    }
    if (size === null) return false
    sizes.push(size)
  }
  return sizes[0] !== sizes[1]
}

// Whether two operands name one file, which GNU never reads: it is equal to
// itself whatever it holds, a directory's listing too. Mirrors Python's
// `same_file`.
export function sameFile(
  resolve: ((virtual: string) => string) | null,
  path1: PathSpec,
  path2: PathSpec,
): boolean {
  if (isStdin(path1) || isStdin(path2)) return false
  const real = resolve ?? ((virtual: string): string => virtual)
  const one = rstripSlash(real(path1.virtual)) || '/'
  const two = rstripSlash(real(path2.virtual)) || '/'
  return one === two
}

// What one side of a pair reads. Mirrors Python's `_side`.
function side(walk: Walk, path: PathSpec, absent: boolean): ByteSource {
  if (absent) return new Uint8Array()
  if (walk.held !== null && isStdin(path)) return walk.held
  return walk.stream(path)
}

/**
 * Whether the style may write the lines two files share, so that GNU reads
 * even one file named twice, -q or not, which it otherwise never opens:
 * side by side unless the common lines are suppressed, and a merged output
 * unless its unchanged group format is empty, or is `%=` over an empty
 * unchanged line format. Mirrors Python's `_shows_common`.
 */
function showsCommon(options: DiffFlags['options']): boolean {
  if (options.mode === 'sides') return !options.suppress_common
  if (options.mode !== 'merged') return false
  const group = options.group_formats[2]
  const line = options.line_formats[2]
  return group !== '' && (group !== '%=' || line !== '')
}

async function diffPair(
  walk: Walk,
  path1: PathSpec,
  path2: PathSpec,
  absent: Absent = PRESENT,
): Promise<PairResult> {
  const { options, labels, identical } = walk.flags
  const name1 = labelled(walk, path1, 0)
  const name2 = labelled(walk, path2, 1)
  const headed = options.mode === 'unified' || options.mode === 'context'
  const header = async (at: 0 | 1): Promise<string> => {
    if (!headed) return ''
    const path = at === 0 ? path1 : path2
    return (
      labels[at] ?? `${quoteHeaderName(path.rawPath)}\t${await headerTime(walk, path, absent[at])}`
    )
  }
  const headers = await bothSides(walk, [path1, path2], header)
  // Two names for one file are one file, which GNU never reads.
  const same =
    !absent[0] && !absent[1] && sameFile(walk.real, path1, path2) && !showsCommon(options)
  const result: PairResult = same
    ? { outcome: 'equal', output: [], status: 0, stderr: [] }
    : options.brief && (await sizesDiffer(walk, [path1, path2], absent))
      ? { outcome: 'different', output: [], status: 1, stderr: [] }
      : await comparePair(
          {
            ...options,
            old_label: byteView(name1),
            new_label: byteView(name2),
            old_header: byteView(headers[0]),
            new_header: byteView(headers[1]),
          },
          () => side(walk, path1, absent[0]),
          () => side(walk, path2, absent[1]),
          walk.signal,
        )
  if (result.outcome === 'equal' && identical && result.status === 0)
    return {
      ...result,
      output: [...result.output, encodeText(`Files ${name1} and ${name2} are identical\n`)],
    }
  if (result.outcome === 'different' && options.brief && result.status === 1)
    return {
      ...result,
      output: [encodeText(`Files ${name1} and ${name2} differ\n`)],
    }
  return result
}

// A name as --ignore-file-name-case compares it: its ASCII letters in
// lower case, the only ones the pinned diff folds in any locale. Mirrors
// Python's `_fold`.
function fold(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
}

// A directory's names that no pattern excludes, from `start` on: the -S
// name, which every name before it in diff's order is left out for.
// Mirrors Python's `_entries`.
async function entries(
  walk: Walk,
  path: PathSpec,
  absent: boolean,
  start: string | null = null,
): Promise<Set<string>> {
  if (absent) return new Set()
  const folded = walk.flags.ignoreNameCase
  const names = (await walk.readdir(path)).map((e) => gnuBasename(e))
  return new Set(
    names.filter(
      (name) =>
        !walk.excluded.some(([pattern, nocase]) => fnmatch(name, pattern, false, false, nocase)) &&
        (start === null ||
          (folded ? compareCodePoints(fold(name), fold(start)) : compareCodePoints(name, start)) >=
            0),
    ),
  )
}

/**
 * Each name of two directories beside the one it is compared with, in
 * diff's order; null where the other directory has no such name.
 *
 * Names are ordered by code point. Under --ignore-file-name-case two names
 * that differ only by the case of their ASCII letters are one name, ordered
 * among themselves by code point; and when the next name of each side match
 * that way without being spelled alike, a name further down the lesser side
 * that spells the other exactly comes forward to meet it. Mirrors Python's
 * `_paired`.
 */
function* paired(
  namesA: ReadonlySet<string>,
  namesB: ReadonlySet<string>,
  folded: boolean,
): Generator<[string | null, string | null]> {
  const first = (one: string, two: string): number =>
    folded ? compareCodePoints(fold(one), fold(two)) : compareCodePoints(one, two)
  const order = (one: string, two: string): number => first(one, two) || compareCodePoints(one, two)
  // A name brought forward stays behind in its list too, and is passed over
  // there once it has been paired, so no move shifts the rest.
  const sides = [[...namesA].sort(order), [...namesB].sort(order)] as const
  const at: [number, number] = [0, 0]
  const forward: [string | null, string | null] = [null, null]
  const unpaired = [new Set(namesA), new Set(namesB)] as const
  const head = (s: 0 | 1): string | undefined => {
    const brought = forward[s]
    if (brought !== null) return brought
    let name = sides[s][at[s]]
    while (name !== undefined && !unpaired[s].has(name)) {
      at[s] += 1
      name = sides[s][at[s]]
    }
    return name
  }
  const take = (s: 0 | 1): string | null => {
    const name = head(s) ?? null
    if (forward[s] !== null) forward[s] = null
    else at[s] += 1
    if (name !== null) unpaired[s].delete(name)
    return name
  }
  for (;;) {
    const one = head(0)
    const two = head(1)
    if (one === undefined && two === undefined) return
    const side = two === undefined ? -1 : one === undefined ? 1 : Math.sign(first(one, two))
    if (side === 0 && one !== undefined && two !== undefined && one !== two) {
      const [lesser, wanted]: [0 | 1, string] =
        compareCodePoints(one, two) < 0 ? [0, two] : [1, one]
      if (unpaired[lesser].has(wanted)) forward[lesser] = wanted
    }
    yield [side <= 0 ? take(0) : null, side >= 0 ? take(1) : null]
  }
}

// The entry of a directory that --ignore-file-name-case compares a file
// with: among the names no pattern excludes, the one spelled as `wanted`,
// else the first in code point order that differs from it only by the case
// of its ASCII letters, else `wanted` itself. The pinned diff takes
// whichever its directory read comes to first. Mirrors Python's
// `_entry_name`.
async function entryName(walk: Walk, folder: PathSpec, wanted: string): Promise<string> {
  const names = await entries(walk, folder, false)
  if (names.has(wanted)) return wanted
  return [...names].sort(compareCodePoints).find((name) => fold(name) === fold(wanted)) ?? wanted
}

/**
 * The path a link holds, where diff reads links as themselves
 * (`--no-dereference`); null for anything else. Mirrors Python's
 * `_link_text`.
 */
function linkText(walk: Walk, path: PathSpec): string | null {
  if (!walk.flags.noDereference || walk.links === undefined || isStdin(path)) return null
  const row = walk.links.statAt(path.virtual)
  if (row?.type !== FileType.SYMLINK) return null
  const target = row.extra[LINK_TARGET_KEY]
  return typeof target === 'string' ? target : ''
}

/**
 * How diff names an entry's type when two differ: an empty regular file is
 * a `regular empty file` (diffutils 3.10). Mirrors Python's `_kind_name`.
 */
function kindName(row: FileStat): string {
  const named = TYPE_NAMES.get(row.type)
  if (named !== undefined) return named
  return row.size === 0 ? 'regular empty file' : 'regular file'
}

/**
 * What diff says of a pair one or both of which is a link it reads as itself,
 * and whether the pair differs: two holding one path are equal (named
 * identical under `-s`), two holding different ones are `Symbolic links ...
 * differ`, and a link beside anything else names the two types. `rows` holds
 * the stat of each side that is no link. Mirrors Python's `_link_pair`.
 */
function linkPair(
  walk: Walk,
  a: PathSpec,
  b: PathSpec,
  texts: readonly [string | null, string | null],
  rows: readonly [FileStat | null, FileStat | null],
): [Uint8Array | null, boolean] {
  if (texts[0] !== null && texts[1] !== null) {
    if (texts[0] !== texts[1])
      return [encodeText(`Symbolic links ${a.rawPath} and ${b.rawPath} differ\n`), true]
    if (!walk.flags.identical) return [null, false]
    const said = `Files ${labelled(walk, a, 0)} and ${labelled(walk, b, 1)} are identical\n`
    return [encodeText(said), false]
  }
  const names = rows.map((row) => (row === null ? 'symbolic link' : kindName(row)))
  return [mismatch(walk, a, b, [names[0] ?? '', names[1] ?? '']), true]
}

/**
 * GNU's report of a pair of two types, each side under its --label. Mirrors
 * Python's `_mismatch`.
 */
function mismatch(
  walk: Walk,
  a: PathSpec,
  b: PathSpec,
  names: readonly [string, string],
): Uint8Array {
  return encodeText(
    `File ${labelled(walk, a, 0)} is a ${names[0]} while file ${labelled(walk, b, 1)} is a ${names[1]}\n`,
  )
}

function noSuch(path: PathSpec): Uint8Array {
  return encodeText(`diff: ${path.rawPath}: ${posixPhrase('ENOENT')}\n`)
}

// The walk's stat, with the entries both directories hold asked together, and
// the files among them read ahead of their comparison. Each answer or failure
// is given when the comparison comes to it. Mirrors Python's _looked_up.
async function lookedUp(
  walk: Walk,
  dirA: PathSpec,
  dirB: PathSpec,
  names: readonly (readonly [string | null, string | null])[],
): Promise<StatFn> {
  const pairs: [PathSpec, PathSpec][] = []
  for (const [nameA, nameB] of names) {
    if (nameA === null || nameB === null) continue
    const pair: [PathSpec, PathSpec] = [childSpec(dirA, nameA), childSpec(dirB, nameB)]
    if (pair.every((path) => linkText(walk, path) === null)) pairs.push(pair)
  }
  if (walk.reads === undefined || pairs.length === 0) return walk.stat
  const held = new Map<string, PromiseSettledResult<FileStat>>()
  const look = async (path: PathSpec): Promise<[string, PromiseSettledResult<FileStat>]> => {
    try {
      return [path.virtual, { status: 'fulfilled', value: await walk.stat(path) }]
    } catch (reason) {
      if (!reported(reason)) throw reason
      return [path.virtual, { status: 'rejected', reason }]
    }
  }
  const width = walk.concurrentReads
  // A folder compared with itself names each entry on both sides.
  const asked = globLevel(
    [...new Map(pairs.flat().map((path) => [path.virtual, path])).values()],
    look,
    width === undefined ? undefined : (path) => width(path.virtual),
  )
  for await (const [name, row] of asked) held.set(name, row)
  const read = (pair: readonly [PathSpec, PathSpec]): boolean => {
    const files = pair.flatMap((path) => {
      const row = held.get(path.virtual)
      return row?.status === 'fulfilled' && row.value.type === FileType.FILE ? [row.value] : []
    })
    const [one, two] = files
    if (one === undefined || two === undefined || sameFile(walk.real, ...pair)) return false
    // -q answers a pair whose known sizes differ without its bytes.
    return (
      !walk.flags.options.brief || one.size === null || two.size === null || one.size === two.size
    )
  }
  walk.reads(pairs.filter(read).flat())
  return async (path) => {
    const row = held.get(path.virtual)
    if (row === undefined) return walk.stat(path)
    if (row.status === 'rejected') throw row.reason
    return row.value
  }
}

// An entry's stat, as diff's stat follows it; null, and the entry named in
// `trouble`, for one it cannot stat or a link that leads nowhere. GNU names
// each such entry on each side and goes on with the rest, the pair left
// uncompared (exit 2). Mirrors Python's _entry_row.
async function entryRow(walk: Walk, stat: StatFn, path: PathSpec): Promise<FileStat | null> {
  let row: FileStat
  try {
    row = await stat(path)
  } catch (err) {
    if (!isFsError(err)) throw err
    walk.trouble.push(encodeText(`diff: ${path.rawPath}: ${String(fsStrerror(err))}\n`))
    return null
  }
  if (row.type === FileType.SYMLINK) {
    walk.trouble.push(noSuch(path))
    return null
  }
  return row
}

/**
 * Compare two directories, one of which -N may read as empty, and yield
 * whether each pair in them differed. Without -r only their own entries are
 * compared: a directory on both sides, or one -N reads as empty on the other,
 * is named as common and not opened, which is no difference. Where diff
 * follows links, a pair whose
 * every side is a directory already open above it on that side (`above`, as
 * the paths they resolve to) is GNU's recursive directory loop: named and left
 * unread (exit 2).
 */
async function* diffDirs(
  walk: Walk,
  parts: ByteSource[],
  dirA: PathSpec,
  dirB: PathSpec,
  absent: Absent = PRESENT,
  above: readonly [readonly string[], readonly string[]] = [[], []],
  start: string | null = null,
): Nested<boolean> {
  const flags = walk.flags
  const { options } = flags
  const real = walk.real
  const opened: readonly [readonly string[], readonly string[]] =
    real === null
      ? above
      : [
          absent[0] ? above[0] : [...above[0], real(dirA.virtual)],
          absent[1] ? above[1] : [...above[1], real(dirB.virtual)],
        ]
  const dirs = [dirA, dirB] as const
  const [namesA, namesB] = await bothSides(walk, dirs, (side) =>
    entries(walk, dirs[side], absent[side], start),
  )
  const left = rstripSlash(dirA.rawPath)
  const right = rstripSlash(dirB.rawPath)
  const names = [...paired(namesA, namesB, flags.ignoreNameCase)]
  const stat = await lookedUp(walk, dirA, dirB, names)
  for (const [nameA, nameB] of names) {
    const inA = nameA !== null
    const inB = nameB !== null
    if (nameB === null && !flags.newFile) {
      parts.push(encodeText(`Only in ${left}: ${nameA ?? ''}\n`))
      yield true
      continue
    }
    if (nameA === null && !flags.newFirst) {
      parts.push(encodeText(`Only in ${right}: ${nameB ?? ''}\n`))
      yield true
      continue
    }
    const childA = childSpec(dirA, nameA ?? nameB ?? '')
    const childB = childSpec(dirB, nameB ?? nameA ?? '')
    const texts = [
      inA ? linkText(walk, childA) : null,
      inB ? linkText(walk, childB) : null,
    ] as const
    if (texts[0] !== null || texts[1] !== null) {
      // -N reads no link's peer as empty: GNU names the missing one.
      if (!inA || !inB) {
        walk.trouble.push(noSuch(inA ? childB : childA))
        continue
      }
      const peers = [
        texts[0] === null ? await entryRow(walk, stat, childA) : null,
        texts[1] === null ? await entryRow(walk, stat, childB) : null,
      ] as const
      if (texts.some((text, i) => text === null && peers[i] === null)) continue
      const [said, changed] = linkPair(walk, childA, childB, texts, peers)
      if (said !== null) parts.push(said)
      yield changed
      continue
    }
    const rowA = inA ? await entryRow(walk, stat, childA) : null
    const rowB = inB ? await entryRow(walk, stat, childB) : null
    if ((inA && rowA === null) || (inB && rowB === null)) continue
    const kindA = rowA?.type ?? null
    const kindB = rowB?.type ?? null
    const aDir = kindA === FileType.DIRECTORY
    const bDir = kindB === FileType.DIRECTORY
    const gone: Absent = [!inA, !inB]
    if ((aDir || !inA) && (bDir || !inB)) {
      if (!flags.recursive) {
        parts.push(encodeText(`Common subdirectories: ${childA.rawPath} and ${childB.rawPath}\n`))
        continue
      }
      if (
        real !== null &&
        [childA, childB].every(
          (child, i) => gone[i] === true || opened[i]?.includes(real(child.virtual)) === true,
        )
      ) {
        const named = inA ? childA : childB
        walk.trouble.push(encodeText(`diff: ${named.rawPath}: recursive directory loop\n`))
        continue
      }
      yield diffDirs(walk, parts, childA, childB, gone, opened)
    } else if (!aDir && !bDir) {
      const pair = await diffPair(walk, childA, childB, gone)
      for (const chunk of pair.stderr) walk.trouble.push(chunk)
      if (pair.status === 2 && pair.stderr.length === 0)
        walk.trouble.push(ENC.encode('diff: comparison failed\n'))
      yield pair.outcome === 'different'
      // Side by side shows an equal pair's common lines too, so its header
      // comes with every pair the lines are not suppressed for.
      if (
        !options.brief &&
        (pair.outcome === 'different' || (options.mode === 'sides' && !options.suppress_common))
      )
        parts.push(
          encodeText(
            `diff${walk.switches} ${quoteHeaderName(labelled(walk, childA, 0))} ${quoteHeaderName(labelled(walk, childB, 1))}\n`,
          ),
        )
      for (const chunk of pair.output) parts.push(chunk)
    } else if (rowA !== null && rowB !== null) {
      yield true
      parts.push(mismatch(walk, childA, childB, [kindName(rowA), kindName(rowB)]))
    }
  }
}

/**
 * An operand's stat as diff reads it, and the error that stat met. A link
 * diff reads as itself is its own row; any other link is followed, and one
 * that leads nowhere is null, as a missing operand is, with no error, since
 * -N may read either as empty. Mirrors Python's `_operand_row`.
 */
async function operandRow(
  walk: Walk,
  stat: StatFn,
  path: PathSpec,
): Promise<[FileStat | null, Uint8Array | null]> {
  if (linkText(walk, path) !== null && walk.links !== undefined)
    return [walk.links.statAt(path.virtual) ?? null, null]
  let row: FileStat
  try {
    row = await (isStdin(path) ? stat(path) : walk.stat(path))
  } catch (err) {
    if (isEnoent(err)) return [null, null]
    if (isFsError(err)) return [null, formatFsError('diff', err, [path])]
    throw err
  }
  return [row.type === FileType.SYMLINK ? null : row, null]
}

async function excludedPatterns(
  flags: DiffFlags,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
): Promise<(readonly [string, boolean])[]> {
  const patterns = [...flags.exclude]
  for (const [path, nocase] of flags.excludeFrom) {
    const text = decodeText(await materialize(stream(path)))
    for (const line of text.split('\n')) if (line !== '') patterns.push([line, nocase])
  }
  return patterns
}

/**
 * A diff line follows its operands' links, unless `--no-dereference`
 * compares each link as itself. Mirrors Python's `facts`.
 */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  return fl.asBool('no_dereference') ? new LineFacts({ follows: Follow.NONE }) : new LineFacts()
}

interface DiffDeps {
  read: (p: PathSpec) => AsyncIterable<Uint8Array>
  readdir: ReaddirFn
  backendStat: StatFn
  sizeOf: ((p: PathSpec) => Promise<number | null>) | null
  reads: ((files: readonly PathSpec[]) => void) | undefined
  concurrentReads: ((path: string) => number) | undefined
}

/**
 * Compare two operands, or, under `--from-file` or `--to-file`, that file with
 * each operand in turn: each comparison's output in order, its errors in
 * order, and the worst status of them. `reads` is told the files of two
 * folders the comparison is about to read, in order, and `concurrentReads` is
 * how many entries the mount serving a path is asked for together.
 */
export async function diffGeneric(
  flags: DiffFlags,
  paths: PathSpec[],
  ctx: Context,
  read: (p: PathSpec) => AsyncIterable<Uint8Array>,
  readdir: ReaddirFn,
  backendStat: StatFn,
  sizeOf: ((p: PathSpec) => Promise<number | null>) | null = null,
  reads?: (files: readonly PathSpec[]) => void,
  concurrentReads?: (path: string) => number,
): Promise<[ByteSource | null, IOResult]> {
  const deps = { read, readdir, backendStat, sizeOf, reads, concurrentReads }
  const common = flags.fromFile ?? flags.toFile
  if (common == null) {
    try {
      return await compare(flags, paths, ctx, deps)
    } catch (err) {
      if (!(err instanceof Fatal)) throw err
      return [null, new IOResult({ exitCode: 2, stderr: err.stderr })]
    }
  }
  return diff(flags, paths, common, ctx, deps)
}

/** Compare the common file to each operand, sharing stdin and merging statuses. */
async function diff(
  flags: DiffFlags,
  paths: PathSpec[],
  common: PathSpec,
  ctx: Context,
  deps: DiffDeps,
): Promise<[ByteSource | null, IOResult]> {
  // One cursor for -X and every comparison, so none replays stdin.
  const shared = ctx.stdin === null ? ctx : { ...ctx, stdin: ensureStream(ctx.stdin) }
  let each = flags
  if (flags.excludeFrom.length > 0) {
    try {
      const exclude = await excludedPatterns(flags, stdinStream(deps.read, shared.stdin))
      each = { ...flags, exclude, excludeFrom: [] }
    } catch (err) {
      if (!isFsError(err)) throw err
      return [
        null,
        new IOResult({
          exitCode: 2,
          stderr: formatFsError(
            'diff',
            err,
            flags.excludeFrom.map(([path]) => path),
          ),
        }),
      ]
    }
  }
  const parts: ByteSource[] = []
  const errors: Uint8Array[] = []
  let status = 0
  let readStdin = false
  try {
    for (const path of paths) {
      const pair = flags.fromFile != null ? [common, path] : [path, common]
      const dashes = pair.filter((p) => isStdin(p))
      if (dashes.length > 0 && readStdin) {
        // The first comparison read stdin to its end and closed it, so
        // each side that names it now fails, a pair of two as well.
        for (const dash of dashes)
          errors.push(encodeText(`diff: ${dash.rawPath}: Bad file descriptor\n`))
        status = 2
        continue
      }
      // Two stdin sides are one file, which diff reads only to show its
      // lines as common.
      readStdin =
        readStdin || dashes.length === 1 || (dashes.length === 2 && showsCommon(each.options))
      let part: ByteSource | null
      let io: IOResult
      try {
        ;[part, io] = await compare(each, pair, shared, deps)
      } catch (err) {
        if (!(err instanceof Fatal)) throw err
        errors.push(err.stderr)
        status = 2
        break
      }
      if (part !== null) parts.push(part)
      if (io.stderr !== null) errors.push(await materialize(io.stderr))
      status = Math.max(status, io.exitCode)
    }
  } catch (error) {
    await closeParts(parts)
    throw error
  }
  return [output(parts), new IOResult({ exitCode: status, stderr: concat(errors) })]
}

async function compare(
  flags: DiffFlags,
  paths: PathSpec[],
  ctx: Context,
  { read, readdir, backendStat, sizeOf, reads, concurrentReads }: DiffDeps,
): Promise<[ByteSource | null, IOResult]> {
  if (paths.length > 2) throw extraOperandError(CommandName.DIFF, paths[2]?.rawPath ?? '')
  if (paths.length < 2)
    throw missingOperandError(CommandName.DIFF, paths[0]?.rawPath ?? null, ctx.argv ?? [])
  const first = paths[0]
  const second = paths[1]
  if (first === undefined || second === undefined) return [null, new IOResult()]
  const both = isStdin(first) && isStdin(second)
  // Both name the one stdin, which GNU sees as the same file.
  if (both && !showsCommon(flags.options)) return [null, new IOResult()]
  const p0 = stdinDirectory(first, ctx.stdin)
  const p1 = stdinDirectory(second, ctx.stdin)
  const stream = stdinStream(read, ctx.stdin)
  const stat = stdinStat(backendStat)
  const dash0 = p0.rawPath === '-'
  const dash1 = p1.rawPath === '-'
  let operands: readonly [PathSpec, PathSpec] = [p0, p1]
  const links = linksOf(ctx)
  const trouble: Uint8Array[] = []
  let parts: readonly ByteSource[]
  let differ = false
  try {
    const walk: Walk = {
      signal: ctx.signal,
      stream,
      readdir,
      // diff compares what each link leads to (its default --dereference),
      // the operands' own taken there at dispatch.
      stat: (p: PathSpec) => followedStat(stat, links, p),
      flags,
      excluded: await excludedPatterns(flags, stream),
      switches: switchWords(ctx.argv ?? [])
        .map((word) => ` ${shellQuote(word)}`)
        .join(''),
      statPath: vfsStatPath(ctx.vfs) ?? null,
      zone: zoneFromEnv(ctx.env),
      trouble,
      real: links === undefined ? null : (virtual: string) => links.resolve(virtual),
      sizeOf,
      reads,
      concurrentReads,
      links,
      held: both ? await materialize(stream(p0), ctx.signal) : null,
    }
    // GNU stats both operands before it reads either: a missing one is named
    // at once, and a directory beside anything else stands for its entry of
    // that one's name.
    const probes = await bothSides(walk, [p0, p1], (side) =>
      operandRow(walk, stat, side === 0 ? p0 : p1),
    )
    const rows: [FileStat | null, FileStat | null] = [probes[0][0], probes[1][0]]
    if ((rows[0] === null && rows[1] === null) || probes.some(([, said]) => said !== null)) {
      // GNU names every operand it could not stat, -N or not.
      const lines = probes.map(
        ([row, said], i) => said ?? (row === null ? noSuch(i === 0 ? p0 : p1) : new Uint8Array()),
      )
      return [null, new IOResult({ exitCode: 2, stderr: concat(lines) })]
    }
    const dirs = rows.map((row) => row?.type === FileType.DIRECTORY)
    if (dash0 !== dash1 && ctx.stdin instanceof DirectoryInput) {
      // The directory itself beside it is the same file, equal unread.
      if (
        dirs[dash0 ? 1 : 0] === true &&
        ctx.stdin.path !== null &&
        sameFile(walk.real, PathSpec.fromStrPath(ctx.stdin.path), dash0 ? p1 : p0)
      )
        return [null, new IOResult()]
      // A directory on standard input is one named `-` to GNU, which opens it
      // by that name: none stands beside a directory, and beside a file it
      // holds no entry of the file's name; a missing operand is named first.
      const [dash, other] = dash0 ? [p0, p1] : [p1, p0]
      const missing =
        rows[dash0 ? 1 : 0] === null
          ? other
          : dirs[dash0 ? 1 : 0] === true
            ? dash
            : childSpec(dash, gnuBasename(other.rawPath))
      return [null, new IOResult({ exitCode: 2, stderr: noSuch(missing) })]
    }
    if (dash0 !== dash1 && dirs[dash0 ? 1 : 0] === true) {
      return [
        null,
        new IOResult({
          exitCode: 2,
          stderr: ENC.encode("diff: cannot compare '-' to a directory\n"),
        }),
      ]
    }
    let entrySide: 0 | 1 | null = null
    if (rows[0] !== null && rows[1] !== null && dirs[0] !== dirs[1]) {
      const side = dirs[0] === true ? 0 : 1
      const folder = operands[side]
      let wanted = gnuBasename(operands[side === 0 ? 1 : 0].rawPath)
      if (flags.ignoreNameCase) wanted = await entryName(walk, folder, wanted)
      const entry = childSpec(folder, wanted)
      const [row, said] = await operandRow(walk, stat, entry)
      operands = side === 0 ? [entry, p1] : [p0, entry]
      if (said !== null) return [null, new IOResult({ exitCode: 2, stderr: said })]
      rows[side] = row
      entrySide = side
    }
    const [a, b] = operands
    const texts = [linkText(walk, a), linkText(walk, b)] as const
    // -N reads a missing operand as empty, but neither beside a link read as
    // itself nor as a directory's entry: GNU names those.
    const absent: Absent = [
      rows[0] === null && flags.newFirst && texts[1] === null,
      rows[1] === null && flags.newFile && texts[0] === null,
    ]
    for (const side of [0, 1] as const) {
      if (rows[side] === null && (!absent[side] || side === entrySide))
        return [null, new IOResult({ exitCode: 2, stderr: noSuch(operands[side]) })]
    }
    // -N reads a missing operand beside a directory as an empty one.
    const directories =
      (dirs[0] === true || (absent[0] && dirs[1] === true)) &&
      (dirs[1] === true || (absent[1] && dirs[0] === true))
    if (texts[0] !== null || texts[1] !== null) {
      const [said, changed] = linkPair(walk, a, b, texts, [
        texts[0] === null ? rows[0] : null,
        texts[1] === null ? rows[1] : null,
      ])
      return [said, new IOResult({ exitCode: changed ? 1 : 0 })]
    }
    const [rowA, rowB] = rows
    if (
      entrySide !== null &&
      rowA !== null &&
      rowB !== null &&
      (rowA.type === FileType.DIRECTORY || rowB.type === FileType.DIRECTORY)
    )
      return [mismatch(walk, a, b, [kindName(rowA), kindName(rowB)]), new IOResult({ exitCode: 1 })]
    // One directory under two names holds what it holds: GNU neither lists
    // nor reads it, a merged format's too.
    if (
      directories &&
      !absent[0] &&
      !absent[1] &&
      sameFile(walk.real, a, b) &&
      !showsCommon(flags.options)
    )
      return [null, new IOResult()]
    if (directories && flags.options.mode === 'merged')
      throw new Fatal(ENC.encode('diff: -D option not supported with directories\n'))
    if (directories) {
      if (flags.recursive)
        await bothSides(walk, [a, b], (side) =>
          beforeFullWalk(absent[side] ? undefined : dispatchOf(ctx), side === 0 ? a : b, 'diff', 2),
        )
      const entries: ByteSource[] = []
      try {
        const walked = diffDirs(walk, entries, a, b, absent, [[], []], flags.startingFile)
        for await (const changed of depthFirst(walked)) differ ||= changed
      } catch (err) {
        await closeParts(entries)
        throw err
      }
      parts = entries
    } else {
      const pair = await diffPair(walk, a, b, absent)
      parts = pair.output
      differ = pair.outcome === 'different'
      for (const chunk of pair.stderr) trouble.push(chunk)
      if (pair.status === 2 && pair.stderr.length === 0)
        trouble.push(ENC.encode('diff: comparison failed\n'))
    }
  } catch (err) {
    if (err instanceof StreamRefusal)
      return [
        err.output,
        new IOResult({ exitCode: 2, stderr: encodeText(`diff: ${err.message}\n`) }),
      ]
    if (!reported(err)) throw err
    if (!isFsError(err)) {
      return [
        null,
        new IOResult({
          exitCode: 2,
          stderr: encodeText(`diff: ${err instanceof Error ? err.message : String(err)}\n`),
        }),
      ]
    }
    // GNU diff reserves exit 1 for "files differ"; trouble (a missing or
    // unreadable operand) is exit 2.
    return [
      null,
      new IOResult({
        exitCode: 2,
        stderr: formatFsError('diff', err, [
          ...operands,
          ...flags.excludeFrom.map(([path]) => path),
        ]),
      }),
    ]
  }
  const out = output(parts)
  if (trouble.length > 0) return [out, new IOResult({ exitCode: 2, stderr: concat(trouble) })]
  return [out, new IOResult({ exitCode: differ ? 1 : 0 })]
}

function output(parts: readonly ByteSource[]): OutputStream {
  return new OutputStream(outputChunks(parts), () => closeParts(parts))
}

async function* outputChunks(parts: readonly ByteSource[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield* chunks(part)
}

async function closeParts(parts: readonly ByteSource[]): Promise<void> {
  for (const part of parts) await closeQuietly(part)
}
