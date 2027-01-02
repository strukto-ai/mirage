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

import { encodeText, utf8Locale } from '../../../shell/bytes.ts'
import { isStdin, operandLabel } from '../utils/stream.ts'
import { stdinStream, stdinStat } from '../utils/stream.ts'
import { chunks } from '../../../io/cooperative.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { fsStrerror, isEisdir, isFsError, isWalkError, walkRefusal } from '../../../errors/fs.ts'
import { posixPhrase } from '../../../errors/posix.ts'
import { followedStat } from '../../../view/namespace_view.ts'
import { respellOne } from '../../../utils/path.ts'
import { stripSlash } from '../../../stdlib/str.ts'
import { mountParentReaddir, mountParentStat, toPathspec } from '../utils/wrap.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { concat } from '../../../stdlib/bytes.ts'
import {
  FileType,
  LineFacts,
  PathSpec,
  type FileStat,
  type StatFn,
  type ReaddirFn,
  type ReadStreamFn,
} from '../../../types.ts'
import type { CommandFnResult, Context } from '../../types.ts'
import {
  CONFLICTING_MATCHERS,
  MATCHER_OPTIONS,
  inlinePatterns,
  matcherSyntax,
  patternWarnings,
  resolvePattern,
} from '../grep_pattern.ts'
import {
  compiledHints,
  grepOriginals,
  type SearchBinding,
  type SearchInputs,
  folderName,
  listFolder,
} from '../grep_pushdown.ts'
import { lookAhead } from '../look_ahead.ts'
import { exitCodeFor } from '../grep_scan.ts'
import type { GrepFlags, EnterFolder, FolderListing } from '../types.ts'
import { groupsOf, openGrep, streamConfig, streamInput } from '../grep_stream.ts'
import { closeQuietly, OutputStream } from '../../../io/stream.ts'
import type { OpenStream } from '../../../rs/stream.ts'
import type { LineRegex } from '../../../rs/regex.ts'
import { excludedBy, fileAdmitted, dirAdmitted, parseFileGlobs } from '../grep_select.ts'
import { resolveSource } from '../utils/stream.ts'
import { depthFirst } from '../utils/tree.ts'
import { SharedInput } from '../../../io/async_line_iterator.ts'
import { UsageError } from '../../errors.ts'
import { SearchIndexError, WalkLimitError } from '../../../errors/types.ts'
import { usageHint } from '../../spec/usage.ts'
import { scanned } from '../../../rs/scan.ts'
import { GREP_STDIN_LABEL } from '../utils/constants.ts'
import { linksOf, mountsOf, mountRoot, ownOutput } from '../utils/links.ts'
import { getLogger } from '../../../utils/log.ts'
import type { Nested } from '../utils/types.ts'

const logger = getLogger('mirage.commands.builtin.generic.grep')

// GNU grep with no pattern prints its synopsis and the help hint, exit 2
// (grep 3.11; the same two lines follow `option requires an argument`).
const GREP_NO_PATTERN = usageHint('grep')
// The types -D skip passes over; stdin is read whatever it is.
const DEVICE_TYPES: ReadonlySet<FileType> = new Set([
  FileType.CHAR_DEVICE,
  FileType.BLOCK_DEVICE,
  FileType.FIFO,
  FileType.SOCKET,
])
const UNIX_BYTE_OFFSETS = 'grep: warning: --unix-byte-offsets (-u) is obsolete\n'
// The options whose values mirage-rs reads, with the switches that decide
// among them.
const SCANNED = [
  'text',
  'args_I',
  'binary_files',
  'after_context',
  'before_context',
  'context',
  'recursive',
  'dereference_recursive',
  'directories',
  'devices',
]

/**
 * What grep's scan reads: the binary-files mode, the context lengths (-C
 * filling a side -A or -B left unset), the directory action, whether -D skips
 * devices, and the max count (null for no limit, filled only by `maxCount`).
 * Mirrors Python's `GrepValues`.
 */
export interface GrepValues {
  readonly binary_mode: string
  readonly after_context: number | null
  readonly before_context: number | null
  readonly directories: string
  readonly skip_devices: boolean
  readonly max_count: number | null
}

/**
 * What mirage's own grep answers with, so a search composed of several runs
 * can print the separators one grep would. Settled by the first output, or
 * once there is none.
 */
export class GrepResult extends IOResult {
  /**
   * Whether the run selected a line, printed or left out, so that the next
   * group of lines opens with the separator.
   */
  grouped = false
  /**
   * Whether the first group of this run does, where an earlier run had one. A
   * match in a binary file opens none.
   */
  opened = false
}

/**
 * grep's option values but -m, read by mirage-rs in a fixed order; throws
 * UsageError for the first value grep refuses, in its words. Mirrors
 * Python's `scan_values`.
 */
export function scanValues(fl: FlagView): GrepValues {
  return scanned('grep', fl.texts(...SCANNED)) as unknown as GrepValues
}

/**
 * -m as mirage-rs reads it, null for no limit; grep checks it after the
 * matchers, so a bad count yields to conflicting ones. Throws UsageError
 * with grep's refusal. Mirrors Python's `max_count`.
 */
export function maxCount(fl: FlagView): number | null {
  return (scanned('grep', fl.texts('max_count')) as unknown as GrepValues).max_count
}

/**
 * Whether grep walks the directories it meets: -r, -R or a -d naming
 * recurse, the last of the three on the line winning (grep 3.11). A -d word
 * is read by the scan the handler reads (`scanValues`), so the gate and the
 * run share it; a line that scan refuses walks nothing, since grep refuses
 * it before reading a file. Mirrors Python's `recurses`.
 */
export function recurses(fl: FlagView): boolean {
  const last = fl.texts('recursive', 'dereference_recursive', 'directories').at(-1)
  if (last === undefined) return false
  if (last[0] !== 'directories') return true
  try {
    return scanValues(fl).directories === 'recurse'
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    logger.debug?.(`grep walks nothing past a refused option: ${err.message}`)
    return false
  }
}

/**
 * Whether grep ends before it looks at an operand, as grep 3.11 does where no
 * line can be selected: under -m 0, which does not even compile the pattern,
 * with no pattern (null), or with only an empty one under -v, which every line
 * holds. -L, which lists the files with none selected, goes on unless -q has
 * it print nothing. Mirrors Python's `ends_early`.
 */
export function endsEarly(f: GrepFlags, pattern: string | null): boolean {
  if (f.filesWithoutMatch && !f.quiet) return false
  if (f.maxCount === 0) return true
  if (pattern === null) return !f.invert
  return f.invert && /^\n*$/.test(pattern) && !f.wholeWord && !f.lineRegexp
}

/**
 * Whether grep reads each file operand it names, so a binding may fetch
 * them together before the matcher runs: not when it walks the directories
 * it meets (`recurses`), stops at its first match (-q), or reads no line
 * (-m 0). Mirrors Python's `_reads_every_operand`.
 */
function readsEveryOperand(fl: FlagView): boolean {
  if (recurses(fl) || fl.asBool('quiet')) return false
  try {
    return maxCount(fl) !== 0
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    logger.debug?.(`grep reads nothing past a refused count: ${err.message}`)
    return false
  }
}

/**
 * The line between context groups; null under --no-group-separator. The two
 * options set one variable, so the later one wins.
 */
function groupSeparator(fl: FlagView): string | null {
  let separator: string | null = '--'
  for (const name of fl.typedOrder('group_separator', 'no_group_separator')) {
    if (name === 'group_separator') separator = fl.asStr(name) ?? ''
    else if (fl.asBool(name)) separator = null
  }
  return separator
}

/** -i (or -y) unless a later --no-ignore-case turns it off. */
function ignoresCase(fl: FlagView): boolean {
  const names = fl.typedOrder('ignore_case', 'no_ignore_case').filter((name) => fl.asBool(name))
  return names[names.length - 1] === 'ignore_case'
}

/**
 * What grep warns once for the line, before it reads a file: an obsolete -u,
 * then the pattern's compile-time warnings. Mirrors Python's `line_warnings`.
 */
export function lineWarnings(fl: FlagView, matcher: LineRegex | null): string {
  return obsoleteWarnings(fl) + (matcher === null ? '' : patternWarnings(matcher))
}

/**
 * What grep says of each -u as it reads the line's options, one after the
 * other. Throws its refusal of the first one it does not take, past what it
 * said before. Mirrors Python's `read_options`.
 */
function readOptions(fl: FlagView): string {
  let said = ''
  let matcher: string | null = null
  const read = ['unix_byte_offsets', ...Object.keys(MATCHER_OPTIONS), 'max_count', ...SCANNED]
  for (const [name, raw] of fl.texts(...read)) {
    if (name === 'unix_byte_offsets') {
      said += UNIX_BYTE_OFFSETS
      continue
    }
    try {
      if (!(name in MATCHER_OPTIONS)) scanned('grep', [[name, raw]])
      else if (matcher === null || matcher === name) matcher = name
      else throw new UsageError(`grep: ${CONFLICTING_MATCHERS}`)
    } catch (error) {
      if (!(error instanceof UsageError)) throw error
      throw new UsageError(said + error.message, error.exitCode)
    }
  }
  return said
}

/** What grep says of each -u on a line whose options it takes. Mirrors Python's `obsolete_warnings`. */
function obsoleteWarnings(fl: FlagView): string {
  return fl.asBool('unix_byte_offsets') ? readOptions(fl) : ''
}

/** The winning filename flag: true for -H, false for -h, null for neither. */
// [-l, -L]: which file-listing mode wins, the later one on the line. GNU's
// -l and -L set one variable (`list_files`) so the last typed wins: `grep -l
// -L` lists the files WITHOUT a match and `grep -L -l` the ones with one
// (measured on grep 3.11).
export function listingMode(fl: FlagView): [boolean, boolean] {
  let winner: string | null = null
  for (const name of fl.typedOrder('files_with_matches', 'files_without_match')) {
    if (fl.asBool(name)) winner = name
  }
  return [winner === 'files_with_matches', winner === 'files_without_match']
}

export function filenameMode(fl: FlagView): boolean | null {
  let mode: boolean | null = null
  for (const name of fl.typedOrder('with_filename', 'no_filename')) {
    if (fl.asBool(name)) mode = name === 'with_filename'
  }
  return mode
}

function reason(error: unknown): string {
  return fsStrerror(error) ?? (error instanceof Error ? error.message : String(error))
}

/**
 * What `settle` answers, its refusal worded as grep prints it: of the first
 * option it does not take, and past what it says of each -u it read before.
 * Mirrors Python's `after_warnings`.
 */
export function afterWarnings<T>(fl: FlagView, settle: () => T): T {
  try {
    return settle()
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    throw new UsageError(readOptions(fl) + error.message, error.exitCode)
  }
}

export function parseFlags(fl: FlagView): GrepFlags {
  return afterWarnings(fl, () => settled(fl))
}

function settled(fl: FlagView): GrepFlags {
  const values = scanValues(fl)
  const mode = values.binary_mode
  const filename = filenameMode(fl)
  const [filesOnly, filesWithoutMatch] = listingMode(fl)
  const directories = values.directories
  return {
    binaryMode: mode,
    recursive: directories === 'recurse',
    // -R follows every link wherever it stands on the line, -r after it
    // included (grep 3.11).
    dereference: fl.asBool('dereference_recursive'),
    skipDirectories: directories === 'skip',
    skipDevices: values.skip_devices,
    filters: {
      fileGlobs: parseFileGlobs(fl),
      // grep ignores the slashes a glob ends in.
      excludeDir: fl.asList('exclude_dir').map((glob) => glob.replace(/(?<=[^/])\/+$/, '')),
    },
    ignoreCase: ignoresCase(fl),
    invert: fl.asBool('invert_match'),
    lineNumbers: fl.asBool('line_number'),
    byteOffsets: fl.asBool('byte_offset'),
    countOnly: fl.asBool('count'),
    filesOnly,
    filesWithoutMatch,
    wholeWord: fl.asBool('word_regexp'),
    lineRegexp: fl.asBool('line_regexp'),
    fixedString: fl.asBool('fixed_strings'),
    // grep reads a basic expression unless -E or -P says otherwise; -G asks
    // for the default explicitly.
    syntax: matcherSyntax(fl),
    onlyMatching: fl.asBool('only_matching'),
    maxCount: maxCount(fl),
    quiet: fl.asBool('quiet'),
    noMessages: fl.asBool('no_messages'),
    withFilename: filename === true,
    noFilename: filename === false,
    afterContext: values.after_context,
    beforeContext: values.before_context,
    nullData: fl.asBool('null_data'),
    null: fl.asBool('null'),
    initialTab: fl.asBool('initial_tab'),
    groupSeparator: groupSeparator(fl),
    label: fl.asStr('label') ?? GREP_STDIN_LABEL,
  }
}

/**
 * Whether grep searches an operand, or a file its walk found (`walked`), with
 * known metadata. Mirrors Python's `search_target_admitted`.
 */
export function searchTargetAdmitted(
  f: GrepFlags,
  path: PathSpec,
  info: FileStat,
  walked = false,
): boolean {
  if (info.type === FileType.DIRECTORY) {
    return f.skipDirectories !== true && (walked || dirAdmitted(path.rawPath, f.filters, true))
  }
  if (isStdin(path)) return true
  return (
    (f.skipDevices !== true || !DEVICE_TYPES.has(info.type)) &&
    fileAdmitted(path.rawPath, f.filters, !walked)
  )
}

/** A file a line searches, or a folder it names, which has nothing in it to read. */
interface Target {
  readonly path: PathSpec
  readonly info: FileStat
  readonly walked: boolean
  /** Which operand's walk found it. */
  readonly operand: number
}

export async function grepGeneric(
  name: string,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
  stat: StatFn,
  readdir: ReaddirFn,
  stream: ReadStreamFn,
  binding?: SearchBinding,
  readMany?: (paths: readonly PathSpec[]) => Promise<void>,
): Promise<CommandFnResult> {
  // Pattern files use the ordinary reader. Only file reads change after
  // compilation, so all '-' operands keep the same stdin cursor.
  let read = stream
  const operandStream = stdinStream((path) => read(path), ctx.stdin)
  stream = (path) => chunks(operandStream(path), ctx.signal)
  const fl = new FlagView(ctx.flags, specOf('grep'))
  // GNU refuses a bad option value in its option loop, before it looks for a
  // pattern.
  let f: GrepFlags
  try {
    f = parseFlags(fl)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    const exitCode = error instanceof UsageError ? error.exitCode : 2
    return [null, new IOResult({ exitCode, stderr: encodeText(error.message + '\n') })]
  }
  const inline = binding?.lookup === 'grouped' && !f.invert ? inlinePatterns(texts, fl) : null
  const resolution = await resolvePattern(name, texts, fl, stream)
  if (resolution.error !== null || resolution.pattern === null)
    return [
      null,
      new IOResult({
        exitCode: 2,
        stderr: encodeText(obsoleteWarnings(fl) + (resolution.error ?? `${GREP_NO_PATTERN}\n`)),
      }),
    ]
  const pattern = resolution.neverMatch ? null : resolution.pattern
  if (endsEarly(f, pattern)) {
    const said = encodeText(obsoleteWarnings(fl))
    return [null, new GrepResult({ exitCode: 1, stderr: said.byteLength > 0 ? said : null })]
  }
  if (resolution.neverMatch) f.fixedString = false
  const utf8 = utf8Locale(ctx.env)
  const lookup =
    binding !== undefined && !f.invert && !resolution.neverMatch && fl.asPaths('file').length === 0
      ? binding.lookup
      : 'none'
  let searcher: OpenStream
  let warning: Uint8Array
  try {
    const [opened, warnings] = await openGrep(
      streamConfig(f, pattern, utf8, lookup, fl.asList('file')),
    )
    searcher = opened
    warning = concat([encodeText(obsoleteWarnings(fl)), warnings])
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    const said = `${obsoleteWarnings(fl)}${error.message}\n`
    return [null, new IOResult({ exitCode: 2, stderr: encodeText(said) })]
  }
  // The named operands grep searches are fetched together only once the
  // pattern has compiled, so a line grep refuses reads none of them.
  if (readMany !== undefined && readsEveryOperand(fl)) {
    try {
      await readMany(paths.filter((p) => fileAdmitted(p.rawPath, f.filters, true)))
    } catch (error) {
      searcher.close()
      throw error
    }
  }
  let enter: EnterFolder = listFolder
  // The folder operand the walk is in, as a search index's pages name it.
  let paged: FolderListing | null = null
  let next: SearchInputs['next']
  if (binding !== undefined) {
    try {
      const inputs = await binding.inputs(
        f,
        lookup !== 'none' ? compiledHints(searcher) : null,
        lookup !== 'none' && f.fixedString && !f.ignoreCase ? resolution.pattern : null,
        grepOriginals(inline, f, utf8),
        searcher,
        null,
      )
      read = inputs.read
      readdir = inputs.readdir
      enter = inputs.enter
      stat = inputs.stat
      next = inputs.next
    } catch (error) {
      searcher.close()
      throw error
    }
  }
  stat = stdinStat(stat)
  // -m over a file leaves standard input past its last selected line, so a
  // stdin operand gives back the rest of the descriptor.
  const shared =
    ctx.stdin instanceof SharedInput && ctx.stdin.seekable && (f.maxCount ?? 0) > 0
      ? ctx.stdin
      : null
  const search = (
    source: AsyncIterable<Uint8Array>,
    label: string,
    show: boolean,
    fileIO: IOResult,
    size: number | null = null,
    readsStdin = false,
  ): AsyncIterable<Uint8Array> =>
    streamInput(
      source,
      searcher,
      label,
      show,
      fileIO,
      size,
      ctx.signal,
      false,
      null,
      readsStdin ? shared : null,
    )
  const io = warning.byteLength > 0 ? new GrepResult({ stderr: warning }) : new GrepResult()
  io.exitCode = 1
  async function* warned(output: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
    // Said again as the output starts, so the warning comes first where both
    // go to one stream.
    const said = await materialize(io.stderr)
    io.stderr = null
    io.addStderr(said)
    yield* output
  }
  // The stream is released however the output ends, read or not.
  const owned = (output: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> => {
    const source = warning.byteLength > 0 ? warned(output) : output
    return new OutputStream(source[Symbol.asyncIterator](), () => {
      searcher.close()
      return Promise.resolve()
    })
  }
  const first = paths[0]
  if (first === undefined) {
    try {
      // grep reads a descriptor it gives back to itself, unguarded.
      const source = shared ?? chunks(resolveSource(ctx.stdin), ctx.signal)
      const label = f.label ?? GREP_STDIN_LABEL
      const show = f.withFilename && !f.noFilename
      return [owned(search(source, label, show, io, null, true)), io]
    } catch (error) {
      searcher.close()
      if (!(error instanceof Error)) throw error
      return [null, new IOResult({ exitCode: 2, stderr: encodeText(error.message + '\n') })]
    }
  }
  const mounts = mountsOf(ctx)
  const excluded = excludedBy(mounts)
  const rd = mountParentReaddir((p: string) => readdir(toPathspec(p)), mounts, mountRoot(ctx))
  const st = mountParentStat((p: string) => stat(toPathspec(p)), mounts)
  // The walk meets links as entries: -r leaves them, -R reads what each one
  // leads to, and a directory it reaches again is a loop.
  const follow = f.recursive && f.dereference === true ? (linksOf(ctx) ?? null) : null
  const walkedSt = (p: string) => followedStat(st, follow, p)
  // GNU refuses to search the file its own output goes into, unless it
  // prints no lines, or stops at the first.
  const writes = ownOutput(ctx)
  const guarded = !(
    f.countOnly ||
    f.quiet ||
    f.filesOnly ||
    f.filesWithoutMatch ||
    (f.maxCount !== null && f.maxCount <= 1)
  )
  let failed = false
  let matched = false

  const pending: Uint8Array[] = []

  function note(line: Uint8Array): void {
    pending.push(line)
  }

  // Said before the output that follows it, so it lands among the output it
  // came with, each stretch joined once.
  function said(): void {
    if (pending.length > 0) io.addStderr(concat(pending.splice(0)))
  }

  function warn(message: string | null): void {
    failed = true
    io.exitCode = exitCodeFor(matched, failed, f.quiet)
    if (message !== null && !f.noMessages) note(encodeText(message + '\n'))
  }

  function updateStatus(fileIO: IOResult): void {
    io.exitCode = exitCodeFor(matched || fileIO.exitCode === 0, failed, f.quiet)
  }

  // What the walk has said, kept until the search reaches the file it came
  // before.
  const saying: (() => void)[] = []

  function later(message: string): void {
    saying.push(() => {
      warn(message)
    })
  }

  // What a line searches below one operand, in order. It reads no file.
  async function* targets(
    p: PathSpec,
    operand: number,
    walked = false,
    chain: readonly string[] = [],
  ): Nested<Target> {
    let info: FileStat
    let passedOver: boolean
    let entries: Iterable<string> | AsyncIterable<string> = []
    try {
      // The probes below go by `virtual`, which cannot carry the walk's
      // verdict on an operand it refused.
      if (p.walkError !== null) throw walkRefusal(p)
      info = isStdin(p) ? await stat(p) : await walkedSt(p.virtual)
      if (follow !== null && info.type === FileType.DIRECTORY) {
        const here = follow.resolve(p.virtual)
        if (chain.includes(here)) {
          if (!f.noMessages) {
            const line = encodeText(`${name}: ${p.rawPath}: warning: recursive directory loop\n`)
            saying.push(() => {
              note(line)
            })
          }
          return
        }
        chain = [...chain, here]
      }
      // grep opens what it names before its options pass over it.
      passedOver = !searchTargetAdmitted(f, p, info, walked)
      if (info.type === FileType.DIRECTORY && f.recursive && !passedOver) {
        if (!walked) {
          const found = await enter(p.virtual)
          switch (found.kind) {
            case 'refused':
              later(`${name}: ${folderName(p)}: ${found.message}`)
              return
            case 'overLimit':
              throw new WalkLimitError(p, 0)
          }
          paged = found.listing
        }
        entries = paged === null ? await rd(p.virtual) : paged.children(p.virtual)
      } else if (
        info.type === FileType.DIRECTORY ||
        (passedOver && !walked && info.type === FileType.FILE)
      ) {
        await tryOpen(p, info, stream)
      }
    } catch (error) {
      if (!isWalkError(error)) throw error
      later(`${name}: ${folderName(p)}: ${reason(error)}`)
      return
    }
    if (follow !== null && info.type === FileType.SYMLINK) {
      later(`${name}: ${p.rawPath}: ${posixPhrase('ENOENT')}`)
      return
    }
    if (info.type === FileType.DIRECTORY) {
      if (passedOver) return
      if (!f.recursive) {
        later(`${name}: ${p.rawPath}: Is a directory`)
        // grep 3.11 opens it, reads nothing and goes on, so -c still counts it
        // and -L still lists it.
        if (f.countOnly || f.filesWithoutMatch) yield { path: p, info, walked, operand }
        return
      }
      for await (const entry of entries) {
        const child = new PathSpec({
          virtual: entry,
          directory: entry,
          vfsPath: stripSlash(entry),
          rawPath: respellOne(entry, p.virtual, p.rawPath),
        })
        if (!dirAdmitted(entry, f.filters)) {
          let probe: FileStat
          try {
            probe = await walkedSt(entry)
          } catch (error) {
            if (!isWalkError(error)) throw error
            later(`${name}: ${child.rawPath}: ${reason(error)}`)
            continue
          }
          if (probe.type === FileType.DIRECTORY) continue
        }
        yield targets(child, operand, true, chain)
      }
      return
    }
    if (walked && info.type !== FileType.FILE) return
    if (passedOver) return
    if (walked && excluded?.(p.virtual) === true) return
    if (guarded && writes(p)) {
      later(`grep: ${p.rawPath}: input file is also the output`)
      return
    }
    yield { path: p, info, walked, operand }
  }

  async function* searched({ path: p, info, walked }: Target): AsyncGenerator<Uint8Array> {
    const fileIO = new IOResult({ exitCode: 1 })
    try {
      try {
        const show = !f.noFilename && (f.withFilename || walked || paths.length > 1)
        for await (const chunk of search(
          info.type === FileType.DIRECTORY ? resolveSource(null) : stream(p),
          operandLabel(p, f.label ?? GREP_STDIN_LABEL),
          show,
          fileIO,
          info.type === FileType.FILE ? (info.size ?? null) : null,
          isStdin(p),
        )) {
          updateStatus(fileIO)
          yield chunk
        }
      } finally {
        matched ||= fileIO.exitCode === 0
        // A -P search that gave up ends its file with an error.
        failed ||= fileIO.exitCode === 2
        updateStatus(fileIO)
        if (fileIO.stderr !== null) note(await materialize(fileIO.stderr))
      }
    } catch (error) {
      if (!isFsError(error)) throw error
      warn(`${name}: ${operandLabel(p, f.label ?? GREP_STDIN_LABEL)}: ${reason(error)}`)
    }
  }

  // Operands a limit stopped, whose walks go no further.
  const stopped = new Set<number>()

  async function* walkOperands(): AsyncGenerator<Target> {
    for (const [operand, path] of paths.entries()) {
      try {
        for await (const target of depthFirst(targets(path, operand))) {
          yield target
          if (stopped.has(operand)) break
        }
      } catch (err) {
        if (err instanceof SearchIndexError) later(`${name}: ${folderName(path)}: ${err.message}`)
        else if (err instanceof WalkLimitError)
          saying.push(() => {
            limited(err)
          })
        else throw err
      }
    }
  }

  function limited(err: WalkLimitError): void {
    warn(err.alreadyReported ? null : `grep: ${err.message}`)
  }

  async function* run(): AsyncIterable<Uint8Array> {
    const found = lookAhead(
      walkOperands(),
      // -q ends at the first match, whatever is left to read.
      f.quiet ? null : (next ?? null),
      readWhole,
      () => {
        const said = saying.splice(0)
        return () => {
          for (const say of said) say()
        }
      },
    )
    try {
      for await (const target of found) {
        try {
          for await (const chunk of searched(target)) {
            said()
            if (!io.grouped) [io.grouped, io.opened] = groupsOf(searcher)
            yield chunk
          }
        } catch (err) {
          if (!(err instanceof WalkLimitError)) throw err
          stopped.add(target.operand)
          limited(err)
        }
        if (f.quiet && matched) break
      }
    } finally {
      said()
    }
    if (!io.grouped) [io.grouped, io.opened] = groupsOf(searcher)
  }

  return [owned(run()), io]
}

/**
 * Whether a reader may be refused what `info` is the stat of: one with all
 * three read bits shuts no one out. Mirrors Python's `may_shut_out`.
 */
export function mayShutOut(info: FileStat): boolean {
  return info.mode !== null && (info.mode & 0o444) !== 0o444
}

/**
 * Open a file or a folder, which fails where its mode shuts the reader out. It
 * costs no call where that cannot be. Mirrors Python's `_try_open`.
 */
async function tryOpen(path: PathSpec, info: FileStat, read: ReadStreamFn): Promise<void> {
  if (!mayShutOut(info)) return
  let source: AsyncIterable<Uint8Array> | null = null
  try {
    source = read(path)
    await source[Symbol.asyncIterator]().next()
  } catch (err) {
    if (!isEisdir(err)) throw err
    logger.debug?.(`grep opened ${path.virtual}: ${String(err)}`)
  } finally {
    await closeQuietly(source)
  }
}

/** The file a target reads whole, null for a folder and for stdin. */
function readWhole({ path, info }: Target): readonly [PathSpec, FileStat | null] | null {
  return info.type === FileType.DIRECTORY || isStdin(path) ? null : [path, info]
}

/**
 * A grep line walks, and reads, below the directories it names when it
 * recurses (`recurses`). Mirrors Python's `facts`.
 */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  const walks = recurses(fl)
  return new LineFacts({
    walks,
    walksLinks: walks && fl.asBool('dereference_recursive'),
    readsSubtree: walks,
  })
}
