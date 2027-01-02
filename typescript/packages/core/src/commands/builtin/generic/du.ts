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

import { specOf } from '../../spec/builtins.ts'
import { FlagView, typedText } from '../../spec/flag_view.ts'
import { REFUSED } from '../../spec/constants.ts'
import type { ParsedFlagValue } from '../../spec/types.ts'
import { type FileStat, Follow, LineFacts, PathSpec, type LsTimeKind } from '../../../types.ts'
import type { Context } from '../../types.ts'
import { IOResult, type ByteSource, type PathRecord } from '../../../io/types.ts'
import { pathsScoped } from '../../../view/namespace_view.ts'
import { ZERO_LENGTH_NAME } from '../../../errors/constants.ts'
import { eacces, fsStrerror, isDotWalkError, isMissingPath } from '../../../errors/fs.ts'
import { mountPrefixOf } from '../../../utils/key_prefix.ts'
import { respellOne, respellRaw } from '../../../utils/path.ts'
import { lstripSlash, rstripSlash, stripSlash, compareCodePoints } from '../../../stdlib/str.ts'
import { atOffsets } from '../utils/operands.ts'
import { formatRecords } from '../utils/output.ts'
import { fullIsoTime, nanosecondsOf, scaledSize, blockSizeOf } from '../utils/formatting.ts'
import { gnuStrftime } from '../utils/strftime.ts'
import { isoTimestamp } from '../../../utils/dates.ts'
import { decodeText, encodeText } from '../../../shell/bytes.ts'
import { isEisdir, isFsError } from '../../../errors/fs.ts'
import { shellQuote, shellQuoteAlways } from '../../../utils/quote.ts'
import { DIR_SIZE } from '../../../utils/constants.ts'
import { usageHint } from '../../spec/usage.ts'
import { listedNames } from '../utils/files0.ts'
import { stdinStream } from '../utils/stream.ts'
import { concat } from '../../../stdlib/bytes.ts'
import type { MountView, StatPath } from '../../../view/types.ts'
import type { SiblingReads } from '../../../workspace/planner/walk.ts'

import { posixPhrase } from '../../../errors/posix.ts'
import { currentCaller } from '../../../context/session_context.ts'
import { followOf, mountsOf } from '../utils/links.ts'
import { vfsStatPath, virtualKey } from '../utils/paths.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { anyTailMatcher } from '../../../rs/glob.ts'
import { loopRefused, refused, scan } from '../../../rs/scan.ts'
import type { BlockSize } from '../utils/types.ts'
import { UTC_ZONE } from '../../../stdlib/zoneinfo.ts'
export type ComputeSize = (p: PathSpec) => Promise<number>
export type DuEntries = [entries: [string, number][], total: number]
export type ComputeEntries = (p: PathSpec) => Promise<DuEntries>
/** A time as an ordering key and the stamp it was read from. */
type Newest = [key: number, stamp: string]

const TIMES: Record<string, LsTimeKind> = { atime: 'atime', ctime: 'ctime' }

const STDIN_NAME = '-'
// A line no option of du prints, placed on its scan's tape to learn whether the
// option loop gets that far. Mirrors Python's `_PROBE`.
const PROBE = '\0'

/** The parsed `du` command line. */
export interface DuFlags {
  /** -s, one total per operand and no subtree lines. */
  s: boolean
  /** -a, list files as well as directories. */
  a: boolean
  /** -h, human-readable sizes. */
  h: boolean
  /** The unit, 1024-byte blocks unless another was typed; null under a last -h. */
  blockSize: BlockSize | null
  /**
   * --apparent-size or -b: a file counts its bytes and a directory nothing,
   * where otherwise each counts the blocks it holds.
   */
  apparent?: boolean
  /** -c, append a grand total. */
  c: boolean
  /** -S/--separate-dirs, directories exclude subdirectory sizes. */
  S: boolean
  /** --max-depth/-d, deepest level to print. */
  maxDepth: number | null
  /** A non-fatal diagnostic GNU prints before the output. */
  warning?: string
  /**
   * --inodes, count entries rather than bytes: a file is one, a directory one
   * plus what it holds; only -h and --si scale the count.
   */
  inodes?: boolean
  /**
   * -t/--threshold, print a row only at or above this size, or at or below its
   * magnitude when negative; the `total` row always prints. A bigint, so a
   * limit past 2^53 compares exactly.
   */
  threshold?: bigint | null
  /** --time, the clock of the time column; each row shows its tree's newest. */
  time?: LsTimeKind | null
  /** --time-style or TIME_STYLE: full-iso, long-iso, iso or +FORMAT. */
  timeStyle?: string
  /** -0/--null, end each row with NUL. */
  null?: boolean
  /**
   * --exclude and -X patterns; an entry whose path, as du prints it, or the
   * part after any slash in it matches one is neither walked nor counted.
   */
  excludes?: readonly string[]
  /** What a --files0-from list named, and the list as typed. */
  listed?: readonly string[]
  listedFrom?: string
}

/** What `du` produced for one invocation. */
export interface DuOutput {
  stdout: Uint8Array
  /** Diagnostics: unreadable operands, then the truncation notice. */
  stderr: Uint8Array
  /** Each stderr line with the offset in `stdout` it goes before (`atOffsets`). */
  notes: (readonly [number, Uint8Array])[]
  /**
   * 0, or 1 when an operand could not be read or a walk was cut short, as GNU
   * does for a tree it could not fully account for.
   */
  exitCode: number
  /**
   * Each readable operand's measurement; null when one was only summed (`-s`,
   * or a backend that can only produce a size).
   */
  records: PathRecord[] | null
}

function line(size: number, flags: DuFlags, label: string, newest?: Newest): string {
  let block = flags.blockSize
  if (flags.inodes === true && block !== null && block.humanBase === null) block = null
  let shown = scaledSize(size, block, flags.h)
  if (flags.time != null) shown += `\t${stamp(newest?.[1] ?? null, flags.timeStyle ?? 'long-iso')}`
  return `${shown}\t${label}`
}

// A row's time under du's --time-style: full-iso as ls spells it, long-iso,
// iso (a date alone, whatever its age) or a +FORMAT; an unknown time is the
// epoch.
function stamp(modified: string | null, style: string): string {
  if (style === 'full-iso') return fullIsoTime(modified)
  const seconds = isoTimestamp(modified)
  const when = new Date(Math.floor(seconds ?? 0) * 1000)
  const fmt =
    style === 'long-iso' ? '%Y-%m-%d %H:%M' : style === 'iso' ? '%Y-%m-%d' : style.slice(1)
  return gnuStrftime(when, fmt, UTC_ZONE, seconds === null ? 0 : nanosecondsOf(modified))
}

// Whether -t lets a row print; `size` is its bytes, or its count under
// --inodes.
function kept(size: number, flags: DuFlags): boolean {
  const limit = flags.threshold ?? null
  if (limit === null) return true
  return limit >= 0n ? BigInt(size) >= limit : BigInt(size) <= -limit
}

// One row as -t lets it print: the line, or none.
function row(size: number, flags: DuFlags, label: string, newest?: Newest): string[] {
  return kept(size, flags) ? [line(size, flags, label, newest)] : []
}

/**
 * The newest time in each directory's tree under `root`, for --time: each
 * entry's time is carried up to the root, stopping at an ancestor that already
 * holds a newer one, since every ancestor of that one does too. Mirrors
 * Python's `newest_under`.
 */
export function newestUnder(times: ReadonlyMap<string, string>, root: string): Map<string, Newest> {
  const rootKey = norm(root)
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  const best = new Map<string, Newest>()
  for (const [virtual, stamped] of times) {
    let node = norm(virtual)
    const key = isoTimestamp(stamped)
    if (key === null || (node !== rootKey && !node.startsWith(prefix))) continue
    for (;;) {
      const held = best.get(node)
      if (held !== undefined && held[0] >= key) break
      best.set(node, [key, stamped])
      if (node === rootKey) break
      node = parentOf(node)
    }
  }
  return best
}

/**
 * The entries --inodes counts in an operand: every file and directory under
 * it, and the operand itself. Mirrors Python's `inode_count`.
 */
export function inodeCount(
  entries: readonly [string, number][],
  root: string,
  dirs: readonly string[] = [],
): number {
  const rootKey = norm(root)
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  const nodes = new Set<string>()
  for (const path of [...entries.map(([leaf]) => leaf), ...dirs]) {
    let node = norm(path)
    while (node !== rootKey && node.startsWith(prefix) && !nodes.has(node)) {
      nodes.add(node)
      node = parentOf(node)
    }
  }
  return nodes.size + 1
}

/**
 * Whether --exclude or -X leaves a path out: a pattern that matches it whole,
 * or the part after any slash in it. `shown` is the path as du prints it.
 */
export function excluded(patterns: readonly string[], shown: string): boolean {
  if (patterns.length === 0) return false
  return anyTailMatcher(patterns).matches(shown)
}

/**
 * Whether a mount root below an operand is, or lies under, a path --exclude
 * or -X leaves out: the walk never reaches it, so it is not measured.
 * Mirrors Python's `excluded_start`.
 */
export function excludedStart(
  patterns: readonly string[],
  operand: PathSpec,
  start: PathSpec,
): boolean {
  const base = rstripSlash(operand.virtual)
  const rest = stripSlash(start.virtual.slice(base.length))
  if (patterns.length === 0 || rest === '') return false
  const steps = rest.split('/')
  return steps.some((_, n) =>
    excluded(
      patterns,
      respellOne([base, ...steps.slice(0, n + 1)].join('/'), operand.virtual, operand.rawPath),
    ),
  )
}

// What du's scan reads where it was typed: the depth and the switches it
// conflicts with, the units, the threshold and the time word.
const SCANNED = [
  'max_depth',
  'summarize',
  'all',
  'human_readable',
  'si',
  'bytes',
  'apparent_size',
  'k',
  'm',
  'block_size',
  'inodes',
  't',
  'threshold',
  'time',
]

// The options du's scan reads, in the order typed: a switch empty, a depth or
// threshold as its digits, and a `--time` with no word, which has no word to
// check, left out. Mirrors Python's `_typed_options`.
function typedOptions(occurrences: readonly [string, ParsedFlagValue][]): [string, string][] {
  return occurrences
    .filter(([name, value]) => value !== false && !(name === 'time' && value === true))
    .map(([name, value]): [string, string] => [name, typedText(value)])
}

// The options du's scan reads, in the order typed, with each line its option
// loop printed and went on from where it printed it; `lines` are in tape
// order, each as how many tape entries came before it and its text. Mirrors
// Python's `_tape`.
function tape(
  fl: FlagView,
  lines: readonly (readonly [number, string])[],
  cut: number | null = null,
): [string, string][] {
  const typed: [string, string][] = []
  let read: [string, ParsedFlagValue][] = []
  for (const [at, line] of lines) {
    const before = fl.occurrencesBefore(at, ...SCANNED)
    typed.push(...typedOptions(before.slice(read.length)), [REFUSED, line])
    read = before
  }
  const rest = cut === null ? fl.occurrences(...SCANNED) : fl.occurrencesBefore(cut, ...SCANNED)
  typed.push(...typedOptions(rest.slice(read.length)))
  return typed
}

// Whether du's option loop comes to the tape entry `at` entries in: no option
// typed before it ends the loop, as a bad -B, -t or --time word does. The scan
// carries a line placed there into its report only when the loop gets that
// far; `lines` are those the loop printed and went on from so far, in tape
// order. Mirrors Python's `_reaches`.
function reaches(fl: FlagView, lines: readonly (readonly [number, string])[], at: number): boolean {
  const refusal = loopRefused('du', [
    ...tape(
      fl,
      lines.filter(([place]) => place <= at),
      at,
    ),
    [REFUSED, PROBE],
  ])
  return refusal !== null && decodeText(refusal[0]).includes(`${PROBE}\n`)
}

// The patterns each -X file holds, one a line, and each file that cannot be
// read as how many tape entries du's option loop had read when it got there,
// itself included, and the line du prints for it, which the loop reports and
// goes on from. `stream` reads a pattern file, `-` from stdin; `lines` are
// those getopt printed for the words it refused, each where it was typed. Each
// file is read where it was typed, stdin too, unless an option before it ends
// the loop, so `du -B bogus -X -` is refused without waiting on stdin and `du
// -X - -B bogus` reads it first. Mirrors Python's `_read_excludes`.
async function readExcludes(
  fl: FlagView,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  lines: readonly (readonly [number, string])[],
): Promise<[string[], [number, string][]]> {
  const patterns: string[] = []
  const unread: [number, string][] = []
  const places = fl.places('exclude_from')
  const sources = fl.asPaths('exclude_from')
  if (places.length !== sources.length) {
    throw new Error(`du: ${String(sources.length)} -X files at ${String(places.length)} places`)
  }
  for (const [index, source] of sources.entries()) {
    const place = places[index] ?? 0
    if (
      !reaches(
        fl,
        [...unread, ...lines].sort(([a], [b]) => a - b),
        place,
      )
    )
      break
    const held: Uint8Array[] = []
    try {
      for await (const chunk of stream(source)) held.push(chunk)
    } catch (err) {
      if (!isFsError(err)) throw err
      const detail = fsStrerror(err) ?? posixPhrase('ENOENT')
      unread.push([place + 1, `du: ${source.rawPath}: ${detail}`])
      continue
    }
    for (const line of decodeText(concat(held)).split('\n')) if (line !== '') patterns.push(line)
  }
  return [patterns, unread]
}

/**
 * What du reports of a line whose words getopt refused: its stderr and exit
 * status. `refusals` are the parser's, each as how many tape entries it read
 * before it and the line getopt printed for it.
 *
 * GNU du's option loop goes on past a word getopt refuses: getopt prints its
 * line there and the loop reads on, a bad depth is reported in its turn, and a
 * bad `-t`, `-B` or `--time` ends it. Once the loop is done the help hint
 * follows, exit 1, so `du --nope --bogus` reports both words, `du -d x --nope`
 * the depth first and `du --nope --time=bogus` the word after the option. A
 * file `-X` names is read where it was typed too, and one that cannot be read
 * is reported there and the loop goes on, so `du -X missing --nope` reports
 * the file first. Mirrors loop_refusal in du.py.
 */
export async function loopRefusal(
  ctx: Context,
  refusals: readonly (readonly [number, string])[],
): Promise<[Uint8Array, number] | null> {
  const fl = new FlagView(ctx.flags, specOf('du'))
  const vfs = ctx.vfs
  const unread =
    vfs === undefined
      ? []
      : (
          await readExcludes(
            fl,
            stdinStream(async function* (path: PathSpec) {
              yield await vfs.read(path)
            }, ctx.stdin),
            refusals,
          )
        )[1]
  // A file the loop read before a refused word placed it on the tape level
  // with that word, so the file goes first.
  return loopRefused(
    'du',
    tape(
      fl,
      [...unread, ...refusals].sort(([a], [b]) => a - b),
    ),
  )
}

/**
 * du's options, `--max-depth` and its conflicts with `-s` and `-a` read by
 * mirage-rs before any operand is resolved: the flags, or du's refusal. The
 * time style is read only under --time, from --time-style or
 * else the TIME_STYLE variable. Each --time sets the clock, one with no word
 * the modification time, so `du --time=atime --time` shows that. Mirrors
 * Python's `parse_flags`.
 */
export function parseFlags(ctx: Context): DuFlags | IOResult {
  const fl = new FlagView(ctx.flags, specOf('du'))
  const typed = typedOptions(fl.occurrences(...SCANNED))
  const when = fl.raw('time')
  const timed = when !== undefined && when !== false
  const style = fl.asStr('time_style') ?? ctx.env?.TIME_STYLE
  if (timed && style !== undefined) typed.push(['time_style', style])
  let values
  try {
    values = scan('du', typed)
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return refused(err)
  }
  const { max_depth: depth, warning, threshold, time, time_style: shape } = values
  if (
    (depth !== null && typeof depth !== 'number') ||
    (warning !== null && typeof warning !== 'string') ||
    (threshold !== null && typeof threshold !== 'string') ||
    (time !== null && typeof time !== 'string') ||
    (shape !== null && typeof shape !== 'string')
  ) {
    throw new Error(`du: mirage-rs read the options as ${JSON.stringify(values)}`)
  }
  return {
    s: fl.asBool('summarize'),
    a: fl.asBool('all'),
    h: fl.asBool('human_readable'),
    blockSize: blockSizeOf(values.block_size),
    apparent: values.apparent === true,
    c: fl.asBool('total'),
    S: fl.asBool('separate_dirs'),
    maxDepth: depth,
    ...(warning === null ? {} : { warning }),
    inodes: fl.asBool('inodes'),
    threshold: threshold === null ? null : BigInt(threshold),
    time: !timed ? null : time !== null && when !== true ? (TIMES[time] ?? 'mtime') : 'mtime',
    timeStyle: shape ?? 'long-iso',
    null: fl.asBool('null'),
    excludes: fl.asList('exclude'),
  }
}

/**
 * du's options with every -X file read into its patterns, one a line. Each
 * file is read first, as du's option loop reads it where it was typed: one
 * that cannot be read is reported in its turn among what the loop refuses,
 * and the help hint follows, exit 1. `stream` reads a pattern file, `-` from
 * stdin. Mirrors Python's `read_flags`.
 */
export async function readFlags(
  ctx: Context,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
): Promise<DuFlags | IOResult> {
  const fl = new FlagView(ctx.flags, specOf('du'))
  const [read, unread] = await readExcludes(fl, stream, [])
  const refusal = unread.length > 0 ? loopRefused('du', tape(fl, unread)) : null
  if (refusal !== null) {
    const [stderr, exitCode] = refusal
    return new IOResult({ exitCode, stderr })
  }
  const flags = parseFlags(ctx)
  if (flags instanceof IOResult) return flags
  const patterns = [...(flags.excludes ?? []), ...read]
  const listing = fl.asPath('files0_from')
  if (listing === undefined) return { ...flags, excludes: patterns }
  const label = listing.rawPath
  let names: string[]
  try {
    names = await listedNames(listing, stream)
  } catch (err) {
    if (!isFsError(err)) throw err
    const detail = fsStrerror(err) ?? posixPhrase('ENOENT')
    const line = isEisdir(err)
      ? `du: ${shellQuote(label)}: read error: ${detail}\n`
      : `du: cannot open ${shellQuoteAlways(label)} for reading: ${detail}\n`
    return new IOResult({ exitCode: 1, stderr: encodeText(line) })
  }
  return { ...flags, excludes: patterns, listed: names, listedFrom: label }
}

/** The operands a --files0-from list names and what du says of the entries it
 * refuses, each in its own words. Mirrors Python's _listed_operands. */
function listedOperands(flags: DuFlags, cwd: PathSpec): [PathSpec[], string[]] {
  const operands: PathSpec[] = []
  const refused: string[] = []
  ;(flags.listed ?? []).forEach((name, index) => {
    if (name === '') {
      const from = shellQuote(flags.listedFrom ?? '')
      refused.push(`du: ${from}:${String(index + 1)}: ${ZERO_LENGTH_NAME}\n`)
    } else if (name === STDIN_NAME && flags.listedFrom === STDIN_NAME) {
      refused.push("du: when reading file names from stdin, no file name of '-' allowed\n")
    } else {
      operands.push(PathSpec.fromStrPath(name, undefined, cwd.virtual))
    }
  })
  return [operands, refused]
}

/** The operand GNU `du` assumes when the line names none. Mirrors Python's
 * cwd_spec. */
function cwdSpec(cwd: PathSpec | string): PathSpec {
  if (cwd instanceof PathSpec) return cwd
  const dir = cwd || '/'
  return new PathSpec({ vfsPath: stripSlash(dir), virtual: dir, directory: dir, resolved: false })
}

/**
 * Whether an operand holds anything, for the unstattable case.
 */
async function duHasContent(computeEntries: ComputeEntries, path: PathSpec): Promise<boolean> {
  try {
    const [entries] = await computeEntries(path)
    // Safe to ask after the dispatcher already said no: `computeEntries`
    // walks through the command's files, whose every listing the dispatcher
    // filters by the session's hides, so a walled-off subtree answers no
    // entries and its parent stays unconfirmed.
    return entries.length > 0
  } catch {
    // This runs only after stat already failed, to tell an implicit
    // directory from an absent path. Backends raise their own error types
    // here (a Graph 404), and every one of them means the same thing: nothing
    // to measure. Surfacing it would replace GNU's "cannot access" line with a
    // driver error.
    return false
  }
}

/**
 * Whether one operand is there at all, before anything is measured.
 *
 * A point lookup alone cannot decide, so this asks both channels a
 * backend can answer on, the way `find` classifies its start point: on a
 * prefix store a directory is not an object, it is the set of keys under
 * it, so `stat` misses what a listing would show (redis never
 * materialises an entry for its own mount root). Absence takes both
 * coming back empty.
 *
 * Where a dispatcher is wired it replaces the bound backend's stat,
 * because that stat sees one client and knows nothing of hides:
 * trusting it answered `0 <path>` for a hidden directory and confirmed
 * to the agent what the profile was not meant to show it. The content probe
 * behind it counts only what the session may see, so it cannot re-open
 * what the first channel closed.
 */
async function duOperandExists(
  path: PathSpec,
  stattable: boolean,
  hasContent: ((p: PathSpec) => Promise<boolean>) | undefined,
  statPath: StatPath | null,
): Promise<boolean> {
  if (statPath === null && stattable) return true
  if (statPath !== null && (await statPath(path)) !== null) return true
  return hasContent !== undefined && (await hasContent(path))
}

/**
 * A listed name's stat. The line's rules judged what it typed, not what its
 * list holds, so they are asked here, at the name and at where it leads. A
 * name the session cannot see stays missing, so a refusal counts only for one
 * the dispatcher finds. Mirrors Python's _listed_stat.
 */
async function listedStat(
  stat: (p: PathSpec) => Promise<FileStat>,
  statPath: StatPath | undefined,
  cwd: PathSpec,
  path: PathSpec,
): Promise<FileStat> {
  const gate = currentCaller().gate
  const named = PathSpec.fromStrPath(path.rawPath, undefined, cwd.virtual).virtual
  if (
    gate !== null &&
    (gate.refusal(named) !== null || gate.refusal(path.virtual) !== null) &&
    (statPath === undefined || (await statPath(path)) !== null)
  ) {
    throw eacces(path)
  }
  return stat(path)
}

/**
 * Split the operands into the ones du can read and the ones it cannot.
 *
 * GNU names every operand it fails to stat, keeps going with the rest, and
 * exits 1. With no operand at all it measures the working directory.
 *
 * A failed stat is not proof of absence, and du runs bound to one backend, so
 * its own stat cannot see a mount nested below a path, which makes it a real
 * directory from another VFS. `statPath` is the channel that knows, because it
 * resolves through the dispatcher rather than one client,
 * and it is the same probe `find` classifies its start point with. SessionState
 * filtering rides along with it: a mount the session may not see contributes
 * no directory here, so absence stays the answer for it.
 *
 * `hasContent` is the second channel behind that, for a backend that never
 * materialises a directory entry for its own mount root (redis is one) while
 * the subtree below it is full. It counts only what the session may see, so
 * it cannot re-open what the first channel closed.
 */
async function duOperands(
  paths: PathSpec[],
  cwd: PathSpec | string,
  resolveGlob: (targets: PathSpec[]) => Promise<PathSpec[]>,
  stat: (p: PathSpec) => Promise<FileStat>,
  hasContent?: (p: PathSpec) => Promise<boolean>,
  statPath: StatPath | null = null,
  // An operand an --exclude pattern matches is dropped before it is stat'ed,
  // so a missing one is not reported either.
  excludes: readonly string[] = [],
  // What the walk reads ahead, which asks for the operands' stats together.
  reads?: SiblingReads,
): Promise<{ present: PathSpec[]; missing: [string, string, number][] }> {
  const targets = paths.length > 0 ? paths : [cwdSpec(cwd)]
  const resolved = await resolveGlob(targets)
  const present: PathSpec[] = []
  const missing: [string, string, number][] = []
  // An unmatched glob reaches GNU as the literal pattern, which it then
  // reports as unreadable.
  if (resolved.length === 0) {
    for (const p of targets) {
      if (!excluded(excludes, p.rawPath)) missing.push([p.rawPath, posixPhrase('ENOENT'), 0])
    }
  }
  const named = resolved.filter((p) => !excluded(excludes, p.rawPath))
  const statOperand = reads?.stats(stat, named) ?? stat
  for (const path of named) {
    // A missing path is the diagnostic, not an error to propagate. Any
    // other backend failure (403, a driver fault) is real and must surface
    // rather than being renamed "No such file or directory".
    let stattable = true
    try {
      await statOperand(path)
    } catch (err) {
      if ((err as { code?: string }).code === 'EACCES') {
        missing.push([path.rawPath, fsStrerror(err) ?? posixPhrase('EACCES'), present.length])
        continue
      }
      // An operand typed with a trailing slash that did not name a
      // directory. Unreadable like a missing one, but GNU reports the
      // errno it got, so the two cannot share a wording.
      if ((err as { code?: string }).code === 'ENOTDIR') {
        missing.push([path.rawPath, posixPhrase('ENOTDIR'), present.length])
        continue
      }
      // The operand did not resolve, so no channel asked about the path
      // it simplifies to can find it there.
      if (isDotWalkError(err)) {
        missing.push([path.rawPath, fsStrerror(err) ?? posixPhrase('ENOENT'), present.length])
        continue
      }
      if (!isMissingPath(err)) throw err
      stattable = false
    }
    let exists: boolean
    try {
      exists = await duOperandExists(path, stattable, hasContent, statPath)
    } catch (err) {
      // The dispatcher refuses to stat it: GNU names the errno it got
      // (`du: cannot access 'P': Permission denied`).
      if ((err as { code?: string }).code !== 'EACCES') throw err
      missing.push([path.rawPath, fsStrerror(err) ?? posixPhrase('EACCES'), present.length])
      continue
    }
    if (!exists) {
      missing.push([path.rawPath, posixPhrase('ENOENT'), present.length])
      continue
    }
    present.push(path)
  }
  return { present, missing }
}

function norm(path: string): string {
  return rstripSlash(path) || '/'
}

function parentOf(path: string): string {
  const cut = norm(path).lastIndexOf('/')
  return cut > 0 ? path.slice(0, cut) : '/'
}

function depthOf(entryPath: string, basePath: string): number {
  const base = rstripSlash(basePath)
  const rel = rstripSlash(entryPath).slice(base.length)
  if (!rel) return 0
  return (stripSlash(rel).match(/\//g) ?? []).length + 1
}

/**
 * Lift mount-relative walk entries onto absolute virtual paths.
 *
 * Backends walk their own key space and report mount-relative paths, so two
 * mounts that both hold `notes.txt` would otherwise render the same line. The
 * mount prefix is recovered from the operand the same way `find` and `grep -r`
 * recover it.
 */
export function toVirtual(entries: [string, number][], path: PathSpec): [string, number][] {
  const prefix = mountPrefixOf(path.virtual, path.vfsPath)
  if (!prefix) return [...entries]
  return entries.map(([entry, size]) => [`${prefix}/${lstripSlash(entry)}`, size])
}

/**
 * Sum of leaves whose parent is the operand (GNU `-S` total).
 */
export function separateTotal(entries: [string, number][], root: string): number {
  const rootKey = norm(root)
  let total = 0
  for (const [leaf, size] of entries) {
    if (parentOf(norm(leaf)) === rootKey) total += size
  }
  return total
}

/**
 * Every directory strictly under the operand that `rollup` gives a row: each
 * one above a leaf and each one a walk met, with the directories above it,
 * the namespace's own included. Mirrors Python's folders_under.
 */
export function foldersUnder(
  entries: readonly [string, number][],
  root: string,
  dirs: readonly string[],
): Set<string> {
  const rootKey = norm(root)
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  const found = new Set<string>()
  for (let node of [...entries.map(([leaf]) => parentOf(norm(leaf))), ...dirs.map(norm)]) {
    while (node !== rootKey && node.startsWith(prefix)) {
      found.add(node)
      node = parentOf(node)
    }
  }
  return found
}

/**
 * Derive GNU's per-directory lines from a flat list of leaf files.
 *
 * Backends report only files, but GNU `du` prints a line per directory
 * carrying its recursive total (and, under `-a`, a line per file too). Every
 * directory between the operand and a leaf therefore accumulates that leaf's
 * size, and the result is emitted post-order: children before their parent,
 * siblings sorted by name. GNU walks in readdir order, which is unspecified,
 * so sorting is a deterministic choice within the same shape.
 *
 * With `-S`/`--separate-dirs` a directory only counts files that sit
 * directly in it: a leaf still forces every ancestor directory to appear
 * (possibly at size 0), but only the immediate parent gets its bytes.
 * The operand's own line is not included; the caller renders it with the
 * operand as typed.
 */
export function rollup(
  entries: [string, number][],
  root: string,
  // `dirs`: paths that are directories even though no leaf may point at
  // them: the directories a walk met (an empty one, or one it could not
  // open) and the roots of descendant mounts, which still get GNU's `0` row.
  // `inodes`: each directory counts itself too, and under -S itself alone of
  // the directories in it; the leaves come in as one each. `usage`: the bytes
  // a directory holds of its own, which it counts as it counts itself under
  // --inodes.
  ctx: {
    all: boolean
    maxDepth: number | null
    dirs?: readonly string[]
    separateDirs?: boolean
    inodes?: boolean
    usage?: number
  },
): [string, number][] {
  const rootKey = norm(root)
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  const separateDirs = ctx.separateDirs === true
  const sizes = new Map<string, number>()
  const files = new Map<string, number>()
  for (const [leaf, size] of entries) {
    const node = norm(leaf)
    if (node === rootKey || !node.startsWith(prefix)) continue
    files.set(node, size)
    let parent = parentOf(node)
    let immediate = true
    while (parent !== rootKey && parent.startsWith(prefix)) {
      if (separateDirs && !immediate) {
        // -S: only the directory a file sits in counts its bytes. The
        // ancestors still print, at 0 when they hold nothing but
        // directories.
        if (!sizes.has(parent)) sizes.set(parent, 0)
      } else {
        sizes.set(parent, (sizes.get(parent) ?? 0) + size)
      }
      immediate = false
      parent = parentOf(parent)
    }
  }

  // Set only when absent: a hinted directory that does hold leaves
  // already carries their total.
  for (const hinted of ctx.dirs ?? []) {
    let node = norm(hinted)
    while (node !== rootKey && node.startsWith(prefix)) {
      if (!sizes.has(node)) sizes.set(node, 0)
      node = parentOf(node)
    }
  }
  const usage = ctx.usage ?? 0
  if (ctx.inodes === true || usage > 0) {
    // Deepest first, so each directory's count of the directories in its
    // tree is complete before it is added to its parent's.
    const weight = ctx.inodes === true ? 1 : usage
    const own = new Map<string, number>([...sizes.keys()].map((node) => [node, weight]))
    const deepest = [...sizes.keys()].sort(
      (x, y) => (y.match(/\//g) ?? []).length - (x.match(/\//g) ?? []).length,
    )
    for (const node of deepest) {
      const parent = parentOf(node)
      const above = own.get(parent)
      if (!separateDirs && above !== undefined) own.set(parent, above + (own.get(node) ?? weight))
    }
    for (const [node, count] of own) sizes.set(node, (sizes.get(node) ?? 0) + count)
  }

  // Keyed backends (S3, GridFS) carry a zero-byte marker object for a
  // directory, which arrives here as a leaf. Under -a it must not replace
  // that directory's computed total, so sums win on a clash.
  const nodes = ctx.all ? new Map(files) : new Map<string, number>()
  for (const [node, size] of sizes) nodes.set(node, size)
  const kids = new Map<string, string[]>()
  for (const node of nodes.keys()) {
    const parent = parentOf(node)
    const group = kids.get(parent)
    if (group === undefined) kids.set(parent, [node])
    else group.push(node)
  }
  for (const group of kids.values()) group.sort(compareCodePoints)

  const order: [string, number][] = []
  const stack: [string, boolean][] = [[rootKey, false]]
  while (stack.length > 0) {
    const frame = stack.pop()
    if (frame === undefined) break
    const [node, expanded] = frame
    if (expanded) {
      const deep = ctx.maxDepth !== null && depthOf(node, rootKey) > ctx.maxDepth
      if (node !== rootKey && !deep) order.push([node, nodes.get(node) ?? 0])
      continue
    }
    stack.push([node, true])
    const group = kids.get(node) ?? []
    for (let i = group.length - 1; i >= 0; i--) stack.push([group[i] ?? '', false])
  }
  return order
}

/**
 * Drop what falls under a descendant mount's root.
 *
 * The parent backend's keys under a nested mount are shadowed: no read can
 * reach them, so no size may count them. GNU agrees (coreutils 9.7,
 * `du --apparent-size -B1` over a tmpfs mounted inside the operand): a file
 * covered by a mount appears nowhere and is in no total. What GNU
 * additionally folds into the parent's rows, the mounted filesystem's own
 * content, arrives here as the descendant's separately appended block
 * instead, so the parent's own report is GNU's `du -x`.
 */
function dropShadowed(records: readonly PathRecord[], roots: readonly string[]): PathRecord[] {
  return records.filter(({ path }) => {
    const node = norm(path.virtual)
    return !roots.some((root) => node === root || node.startsWith(root + '/'))
  })
}

/** Each file a measurement counted, as (virtual path, bytes). */
export function leavesOf(records: readonly PathRecord[]): [string, number][] {
  return records.flatMap((r): [string, number][] =>
    r.size === undefined ? [] : [[r.path.virtual, r.size]],
  )
}

async function duOne(
  path: PathSpec,
  run: number,
  computeSize: ComputeSize,
  computeEntries: ComputeEntries,
  flags: DuFlags,
  mounts: MountView | null,
  directories?: (path: PathSpec) => readonly string[],
  times?: () => ReadonlyMap<string, string>,
): Promise<[string[], number, PathRecord[] | null, Newest | undefined]> {
  const label = path.rawPath
  const rootKey = norm(path.virtual)
  const roots = mounts?.descendants(path.virtual) ?? []
  const timed = times !== undefined && flags.time != null
  const inodes = flags.inodes === true
  const under = rootKey.replace(/\/$/, '') + '/'
  // A directory holds one block of its own, which it counts beside what is in
  // it; an apparent size counts it as nothing.
  const usage = flags.apparent === true || inodes ? 0 : DIR_SIZE

  if (flags.s && !flags.S && !inodes && usage === 0 && roots.length === 0 && !pathsScoped([path])) {
    // The one-total fast path trusts the backend's own sum, which a
    // session hiding paths cannot: hidden leaves would be counted into
    // a total their names never justify, so that session takes the
    // entries walk below instead. A count of blocks takes the walk too,
    // which names the folders whose blocks it adds.
    const total = await computeSize(path)
    const newest = timed ? newestUnder(times(), path.virtual).get(rootKey) : undefined
    return [row(total, flags, label, newest), total, null, newest]
  }

  const [found, rawTotal] = await computeEntries(path)
  let total = rawTotal
  const stamped: ReadonlyMap<string, string> = timed ? times() : new Map()
  const stamps = timed ? newestUnder(stamped, path.virtual) : new Map<string, Newest>()
  const newest = stamps.get(rootKey)
  const timeOfPath = (virtual: string): { modified?: string } => {
    const at = stamped.get(virtual)
    return at === undefined ? {} : { modified: at }
  }
  const seen = directories?.(path) ?? []
  const met = dropShadowed(
    seen
      .filter((d) => norm(d).startsWith(under))
      .map((d): PathRecord => ({ path: PathSpec.fromStrPath(d), run, ...timeOfPath(d) })),
    roots,
  )
  const walked = seen.some((d) => norm(d) === rootKey)
  const ownRecord: PathRecord = { path, run, ...timeOfPath(path.virtual) }
  if (found.length === 0 && met.length === 0 && !walked) {
    // A backend that can only produce a size degrades to one total; it
    // cannot enumerate, so shadowed keys cannot be excluded either. A
    // walk that opened the operand already said all it can: an empty
    // directory, or one a rule refused, which a second walk would
    // report twice.
    const fallback = await computeSize(path)
    const count = inodes ? 1 : fallback
    return [row(count, flags, label, newest), count, fallback === 0 ? [ownRecord] : null, newest]
  }

  const counted = toVirtual(found, path).map(([leaf, size]): PathRecord => ({
    path: PathSpec.fromStrPath(leaf),
    run,
    size,
    ...timeOfPath(leaf),
  }))
  // Shadowed leaves drop: the total is the sum of what survived, never the
  // backend's own number.
  const kept = dropShadowed(counted, roots)
  const entries = leavesOf(kept)
  if (kept.length !== counted.length || roots.length > 0) {
    total = entries.reduce((acc, [, size]) => acc + size, 0)
  }
  const dirs = met.map((r) => r.path.virtual)
  const folders = foldersUnder(entries, path.virtual, dirs)
  const isDir = walked || folders.size > 0 || entries.some(([leaf]) => norm(leaf) !== rootKey)
  total += usage * (folders.size + (isDir ? 1 : 0))
  const records: PathRecord[] = [ownRecord, ...kept, ...met]
  if (inodes) total = inodeCount(entries, path.virtual, dirs)
  // A file operand walks to itself. GNU prints it once, with or without -a,
  // never as a leaf line plus a roll-up line. GNU scopes -S to directories, so
  // a file operand keeps its own size in both its row and the grand total.
  const first = entries[0]
  if (entries.length === 1 && first !== undefined && norm(first[0]) === rootKey) {
    return [row(inodes ? total : first[1], flags, label, newest), total, records, newest]
  }
  const counts: [string, number][] = inodes ? entries.map(([leaf]) => [leaf, 1]) : entries
  // -S changes what the operand's own row counts, not what the operand
  // contributes to -c: GNU's grand total stays recursive (coreutils 9.7,
  // `du -bSc dir` prints `3 dir` then `6 total`).
  const own = flags.S
    ? separateTotal(counts, path.virtual) + (inodes ? 1 : 0) + (isDir ? usage : 0)
    : total
  if (flags.s) {
    return [row(own, flags, label, newest), total, records, newest]
  }

  const rows = rollup(counts, path.virtual, {
    all: flags.a,
    maxDepth: flags.maxDepth,
    dirs,
    separateDirs: flags.S,
    inodes,
    usage,
  })
  const shown = respellRaw(
    rows.map(([p]) => p),
    path.virtual,
    label,
  )
  const lines = rows.flatMap(([node, size], i) =>
    row(size, flags, shown[i] ?? '', stamps.get(node)),
  )
  lines.push(...row(own, flags, label, newest))
  return [lines, total, records, newest]
}

/**
 * Render `du` output for a list of operands.
 *
 * `computeEntries` reports mount-relative (path, size) pairs plus the total.
 * `missing` names the operands that could not be read: GNU reports each and
 * exits 1 but still prints the rest. `stopped` is read after the walks for
 * where one ran past `walkLimit`, each line without the command's name.
 * `mounts` marks the descendant
 * boundaries: leaves under one are shadowed and dropped from every row and
 * total (see `dropShadowed`). `unreadable` is read after the walks for the
 * directories a walk could not open (a rule refused them below the operand):
 * GNU names each one, counts what it could, and exits 1; the line is spelled
 * as the operand was typed, and follows the unreadable-operand lines since
 * those are known before any walk. `directories` is asked after an operand's
 * walk for every directory it met, so one no file points at (empty, or
 * refused) still gets GNU's row. `inaccessible` is read after the walks for
 * each link `-L` could not follow, with the strerror GNU adds for a chain
 * that loops (it names a dangling one alone); exits 1.
 */
export async function du(
  paths: PathSpec[],
  flags: DuFlags,
  computeSize: ComputeSize,
  computeEntries: ComputeEntries,
  missing: [string, string, number][] = [],
  stopped?: () => readonly string[],
  mounts: MountView | null = null,
  unreadable?: () => readonly string[],
  directories?: (path: PathSpec) => readonly string[],
  inaccessible?: () => readonly (readonly [string, string | null])[],
  // Asked before each operand's walk whether an earlier one already counted
  // it, which GNU then skips without a row.
  repeated?: (p: PathSpec) => boolean,
  // Read after each operand's walk for the time of every entry it met, by
  // virtual path, under --time.
  times?: () => ReadonlyMap<string, string>,
): Promise<DuOutput> {
  const lines: string[] = []
  let grand = 0
  let latest: Newest | undefined
  let records: PathRecord[] | null = []
  const notes: [number, string][] = []
  if (flags.warning !== undefined) notes.push([0, flags.warning])
  let exitCode = missing.length > 0 ? 1 : 0
  const left = [...missing]
  let saidUnreadable = 0
  let saidInaccessible = 0
  for (const [run, root] of paths.entries()) {
    while (left.length > 0 && (left[0]?.[2] ?? 0) <= run) {
      const [raw, detail] = left.shift() ?? ['', '']
      notes.push([lines.length, unreadOperand(raw, detail)])
    }
    if (repeated?.(root) === true) continue
    const [block, total, measured, newest] = await duOne(
      root,
      run,
      computeSize,
      computeEntries,
      flags,
      mounts,
      directories,
      times,
    )
    // What a walk could not open GNU names as it goes, before the rows it
    // prints once it is done there.
    const unread = unreadable?.() ?? []
    for (const virtual of unread.slice(saidUnreadable)) {
      notes.push([
        lines.length,
        `du: cannot read directory '${respellUnder(virtual, paths)}': ${posixPhrase('EACCES')}`,
      ])
      exitCode = 1
    }
    saidUnreadable = unread.length
    const lost = inaccessible?.() ?? []
    for (const [virtual, detail] of lost.slice(saidInaccessible)) {
      const shown = respellUnder(virtual, paths)
      notes.push([
        lines.length,
        `du: cannot access '${shown}'` + (detail === null ? '' : `: ${detail}`),
      ])
      exitCode = 1
    }
    saidInaccessible = lost.length
    for (const item of block) lines.push(item)
    grand += total
    if (newest !== undefined && (latest === undefined || newest[0] > latest[0])) latest = newest
    if (measured === null) records = null
    else if (records !== null) for (const record of measured) records.push(record)
  }
  for (const [raw, detail] of left) notes.push([lines.length, unreadOperand(raw, detail)])
  // GNU still prints the grand total when every operand failed ("0 total"), so
  // this stays outside the loop guard.
  if (flags.c) lines.push(line(grand, flags, 'total', latest))
  for (const stop of stopped?.() ?? []) {
    notes.push([lines.length, `du: ${stop}`])
    exitCode = 1
  }
  const rows =
    flags.null === true
      ? lines.map((one) => encodeText(`${one}\0`))
      : lines.map((one) => formatRecords([one]))
  const starts = [0]
  for (const row of rows) starts.push((starts.at(-1) ?? 0) + row.byteLength)
  const placed = notes.map(([row, text]) => [starts[row] ?? 0, encodeText(`${text}\n`)] as const)
  const stderr = concat(placed.map(([, note]) => note))
  return { stdout: concat(rows), stderr, exitCode, records, notes: placed }
}

/** GNU's line for an operand du could not read. Mirrors Python's _unread_operand. */
function unreadOperand(raw: string, detail: string): string {
  if (raw === '') return `du: ${ZERO_LENGTH_NAME}`
  return `du: cannot access '${raw}': ${detail}`
}

/**
 * Run one whole `du` invocation over flags already read (`readFlags`), to
 * rendered bytes.
 *
 * A file counts the blocks it holds, as `stat %b` reports them (the backend's
 * own count, else whole 4 KiB blocks, none for a link short enough to live in
 * its inode), and a directory one block of its own; --apparent-size and -b
 * count a file's bytes and a directory as nothing. -l counts a file once per
 * hard link to it, and no backend here has hard links, so it changes nothing.
 *
 * Every caller needs the same steps in the same order: split the operands
 * into readable and unreadable, then render. Keeping them here means a backend
 * wrapper is wiring only, and the steps cannot drift apart per backend. The
 * wrapper reads the flags first, since its walk leaves out what --exclude and
 * -X match.
 *
 * The walks meet links as entries of their own; under -L they follow them
 * instead, which the operand's own was already, at dispatch.
 */
export async function duGeneric(
  flags: DuFlags,
  paths: PathSpec[],
  ctx: Context,
  resolveGlob: (targets: PathSpec[]) => Promise<PathSpec[]>,
  stat: (p: PathSpec) => Promise<FileStat>,
  computeSize: ComputeSize,
  computeEntries: ComputeEntries,
  stopped?: () => readonly string[],
  unreadable?: () => readonly string[],
  directories?: (path: PathSpec) => readonly string[],
  inaccessible?: () => readonly (readonly [string, string | null])[],
  repeated?: (p: PathSpec) => boolean,
  times?: () => ReadonlyMap<string, string>,
  // What the walk reads ahead.
  reads?: SiblingReads,
): Promise<[ByteSource, IOResult]> {
  let refused: string[] = []
  if (flags.listed !== undefined) {
    const [first] = paths
    if (first !== undefined) {
      const line =
        `du: extra operand ${shellQuoteAlways(first.rawPath)}\n` +
        'file operands cannot be combined with --files0-from\n' +
        `${usageHint('du')}\n`
      return [new Uint8Array(0), new IOResult({ exitCode: 1, stderr: encodeText(line) })]
    }
    ;[paths, refused] = listedOperands(flags, ctx.cwd)
    const follow = followOf(ctx)
    if (follow !== undefined) {
      paths = (await follow([...paths]))
        .filter((item): item is PathSpec => item instanceof PathSpec)
        .map(virtualKey)
    }
    const operandStat = stat
    const statPath = vfsStatPath(ctx.vfs)
    stat = (p) => listedStat(operandStat, statPath, ctx.cwd, p)
  }
  const { present, missing } =
    paths.length > 0 || flags.listed === undefined
      ? await duOperands(
          paths,
          ctx.cwd,
          resolveGlob,
          stat,
          (p) => duHasContent(computeEntries, p),
          vfsStatPath(ctx.vfs) ?? null,
          flags.excludes ?? [],
          reads,
        )
      : { present: [], missing: [] }
  const out = await du(
    present,
    flags,
    computeSize,
    computeEntries,
    missing,
    stopped,
    mountsOf(ctx) ?? null,
    unreadable,
    directories,
    inaccessible,
    repeated,
    times,
  )
  const io = new IOResult({
    exitCode: out.exitCode !== 0 ? out.exitCode : refused.length > 0 ? 1 : 0,
    records: out.records,
  })
  const notes: (typeof out.notes)[number][] =
    refused.length > 0 ? [[0, encodeText(refused.join(''))], ...out.notes] : [...out.notes]
  return [atOffsets(out.stdout, notes, io), io]
}

// Spell a walked path as the operand it lies under was typed.
function respellUnder(virtual: string, paths: readonly PathSpec[]): string {
  for (const path of paths) {
    const base = rstripSlash(path.virtual) || '/'
    if (virtual === base || virtual.startsWith(`${rstripSlash(base)}/`)) {
      return respellRaw([virtual], path.virtual, path.rawPath)[0] ?? virtual
    }
  }
  return virtual
}

/**
 * A du line reads below every path it names, walks into the mounts below
 * unless `-x`, and follows a link operand when the last of `-L`, `-P`, `-D`
 * and `-H` is not `-P`. Mirrors Python's `facts`.
 */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  const last = fl.typedOrder('dereference', 'no_dereference', 'dereference_args', 'H').at(-1)
  return new LineFacts({
    follows: last === undefined || last === 'no_dereference' ? Follow.NONE : Follow.LAST,
    walks: !fl.asBool('one_file_system'),
    readsSubtree: true,
  })
}
