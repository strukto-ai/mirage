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

import { decodeStream } from '../../../utils/compress.ts'
import { mountParentReaddir, mountParentStat, toPathspec } from '../utils/wrap.ts'
import { SharedInput, pipeReaderOf } from '../../../io/async_line_iterator.ts'
import { PipeClosed } from '../../../io/errors.ts'
import type { BytePipe } from '../../../io/pipe.ts'
import {
  IOResult,
  materialize,
  SizedInput,
  UnreadableInput,
  type ByteSource,
} from '../../../io/types.ts'
import type { MountView } from '../../../view/types.ts'
import {
  FileStat,
  FileType,
  LineFacts,
  type PathSpec,
  type StatFn,
  type ReaddirFn,
  type ReadStreamFn,
} from '../../../types.ts'
import {
  enoent,
  isConfirmedMissing,
  isFsError,
  isWalkError,
  walkRefusal,
} from '../../../errors/fs.ts'
import type { CommandFnResult, Context } from '../../types.ts'
import { SearchIndexError, StoreError, WalkLimitError } from '../../../errors/types.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView, flagBag, typedText } from '../../spec/flag_view.ts'
import type { FlagValue } from '../../spec/types.ts'
import { byteView, decodeText, encodeText, lossyText, textView } from '../../../shell/bytes.ts'
import { scanned } from '../../../rs/scan.ts'
import { inlinePatterns, patternList } from '../grep_pattern.ts'
import {
  compiledHints,
  rgOriginals,
  type SearchBinding,
  folderName,
  listFolder,
  type SearchInputs,
} from '../grep_pushdown.ts'
import { exitCodeFor } from '../grep_scan.ts'
import { FileTypes, selectsTypes, typeListing } from '../rg_filetypes.ts'
import {
  type IgnoreSources,
  type DirRules,
  IgnoreRules,
  type IgnoreStack,
  Overrides,
  Verdict,
  ignoreLines,
  walkCandidate,
} from '../rg_glob.ts'
import { shellJoin } from '../../../shell/join.ts'
import type { DispatchFn, ShellFn } from '../../../runtime/types.ts'
import {
  osErrorText,
  type Haystack,
  type IgnoreReader,
  WalkFilter,
  onOtherMount,
  openErrorLine,
  rootParents,
  rootStack,
  walkErrorLine,
  walkHaystacks,
} from '../rg_scan.ts'
import { Totals, recordEnd, printsContext } from '../rg_search.ts'
import {
  type Origin,
  type RgProgram,
  formatOutput,
  formatMessage,
  openRg,
  streamHaystack,
  totalsConfig,
} from '../rg_stream.ts'
import { OutputStream, closeQuietly, ensureStream } from '../../../io/stream.ts'
import { STDIN_OPERAND } from '../utils/constants.ts'
import { type LinkResolver, linkResolver, mountsOf, dispatchOf, mountRoot } from '../utils/links.ts'
import { excludedBy } from '../grep_select.ts'
import { formatRecords } from '../utils/output.ts'
import { isStdin, stdinStream } from '../utils/stream.ts'
import { concat } from '../../../stdlib/bytes.ts'
import { globLevel } from '../../../utils/glob_walk.ts'
import { gnuBasename } from '../../../utils/path.ts'
import { underPath } from '../../../utils/key_prefix.ts'
import { rstripSlash, compareCodePoints } from '../../../stdlib/str.ts'
import { lookAhead } from '../look_ahead.ts'
import { NOT_FOUND_STATUS } from '../../../shell/constants.ts'
import type { Files } from '../../../workspace/files.ts'
import { getLogger } from '../../../utils/log.ts'
import { NOTHING_SEARCHED } from '../constants.ts'
import { GzipDataError } from '../../../utils/errors.ts'
import type { EnterFolder, TypeChange, RgFlags, Tally } from '../types.ts'

const logger = getLogger('mirage.commands.builtin.generic.rg')

// ripgrep's own words for a line with no pattern, exit 2 (14.1.1).
export const RG_NO_PATTERN = 'rg: ripgrep requires at least one pattern to execute a search'
// -z selects a decoder by suffix. xz -d detects its input format.
const SEARCH_CODECS = new Map([
  ['gz', 'gzip'],
  ['tgz', 'gzip'],
  ['bz2', 'bzip2'],
  ['tbz2', 'bzip2'],
  ['xz', 'auto'],
  ['txz', 'auto'],
  ['lzma', 'lzma'],
])
const ERROR_RULE = '-'.repeat(79)
// ripgrep's name for stdin wherever it names the file a line came from.
const STDIN_NAME = '<stdin>'
// The most paths a line names for ripgrep to map their files (14.1.1).
const MAPPED_PATHS = 10
// The synthetic cwd operand's spelling (routing's CWD_DEFAULT_RAW.rg): a
// line that named no path at all.
const IMPLICIT_CWD = ''
// The options that name a run's mode, of which the last counts.
const MODES = [
  'count',
  'count_matches',
  'files_with_matches',
  'files_without_match',
  'json',
  'files',
  'type_list',
]
// What the first, the second and the third -u stand for.
const UNRESTRICTED = ['no_ignore', 'hidden', 'binary']
// The kinds of ignore file --no-ignore drops, each by its own option too.
const IGNORE_KINDS = ['dot', 'exclude', 'global', 'parent', 'vcs']
// What each option on file types does to the ones named before it.
const TYPE_CHANGES: ReadonlyMap<string, TypeChange[0]> = new Map([
  ['type_clear', 'clear'],
  ['type_add', 'add'],
  ['type', 'select'],
  ['type_not', 'negate'],
])
// The options whose values mirage-rs reads, with the switches that decide
// among them.
const SCANNED = [
  'threads',
  'encoding',
  'no_encoding',
  'color',
  'colors',
  'hyperlink_format',
  'dfa_size_limit',
  'regex_size_limit',
  'passthru',
  'passthrough',
  'after_context',
  'before_context',
  'context',
  'sort',
  'sortr',
  'sort_files',
  'no_sort_files',
  'pcre2',
  'no_pcre2',
  'engine',
  'auto_hybrid_regex',
  'no_auto_hybrid_regex',
  'max_columns',
  'path_separator',
  'max_count',
  'max_depth',
  'max_filesize',
  'context_separator',
  'no_context_separator',
  'field_match_separator',
  'field_context_separator',
]

/**
 * What rg's scan reads, every value checked as ripgrep 14.1.1 checks it. The
 * separators are byte views, and null where the line asks for none
 * (--no-context-separator) or for ripgrep's own. Mirrors Python's `RgValues`.
 */
export interface RgValues {
  readonly threads: number | null
  readonly encoding: string
  readonly dfa_size_limit: number | null
  readonly regex_size_limit: number | null
  readonly passthru: boolean
  readonly context_before: number
  readonly context_after: number
  readonly sort: string | null
  readonly sort_reverse: boolean
  readonly engine: string
  readonly max_columns: number | null
  readonly path_separator: string | null
  readonly max_count: number | null
  readonly max_depth: number | null
  readonly max_filesize: number | null
  readonly context_separator: string | null
  readonly field_match_separator: string
  readonly field_context_separator: string
}

// The name ripgrep prints for an operand. `-` is `<stdin>`; `/dev/stdin`
// reads the same bytes, but ripgrep opens it as the path it is and names it
// as typed.
function operandName(p: PathSpec): string {
  return p.rawPath === '-' ? STDIN_NAME : p.rawPath
}

// The one of `names` the line set last, or null.
function last(fl: FlagView, ...names: string[]): string | null {
  let found: string | null = null
  for (const name of fl.typedOrder(...names)) {
    const raw = fl.raw(name)
    if (fl.asBool(name) || (raw !== undefined && typeof raw !== 'boolean')) {
      found = name
    }
  }
  return found
}

/** Whether the last of --no-messages and --messages silences errors. */
export function messagesSilenced(fl: FlagView): boolean {
  return last(fl, 'no_messages', 'messages') === 'no_messages'
}

// Which of -H and -I the line set last, the one ripgrep obeys.
export function filenameFlag(fl: FlagView): string | null {
  return last(fl, 'with_filename', 'no_filename')
}

// How rg treats a binary file, the last word of its group deciding: `text`
// under -a, which searches every byte as text; `binary` under --binary or
// -uuu, which searches what a walk would skip but still reports a binary
// match by its notice; `auto` otherwise, and after --no-text or --no-binary.
// Mirrors Python's binary_mode.
function binaryModeOf(fl: FlagView): 'auto' | 'binary' | 'text' {
  const said = spelledOut(fl, 'text', 'no_text', 'binary', 'no_binary').at(-1)
  return said === 'text' || said === 'binary' ? said : 'auto'
}

/**
 * What the run prints or lists: the last option that names a mode, as in
 * ripgrep 14.1.1, where one that searches takes over from --files or
 * --type-list as they do from it. --no-json takes back --json alone. null for
 * the matching lines. Mirrors Python's `run_mode`.
 */
export function runMode(fl: FlagView): string | null {
  let mode: string | null = null
  for (const name of fl.typedOrder(...MODES, 'no_json')) {
    if (!fl.asBool(name)) continue
    if (name !== 'no_json') mode = name
    else if (mode === 'json') mode = null
  }
  return mode
}

/**
 * Which of `names` the line set, in the order typed, each -u as the option it
 * stands for: the first is --no-ignore, the second --hidden and the third
 * --binary (ripgrep 14.1.1). Mirrors Python's `_spelled_out`.
 */
function spelledOut(fl: FlagView, ...names: string[]): string[] {
  const found: string[] = []
  let given = 0
  for (const [name, value] of fl.occurrences(...names, 'unrestricted')) {
    if (name !== 'unrestricted') {
      if (value !== false) found.push(name)
      continue
    }
    const most = Math.max(given + 1, typeof value === 'number' ? value : 0)
    found.push(...UNRESTRICTED.slice(given, most).filter((each) => names.includes(each)))
    given = most
  }
  return found
}

/**
 * Whether the walk reads each kind of ignore file, by the last option that
 * says: each --no-ignore-KIND drops its own, and --no-ignore drops them all,
 * as --ignore takes every one back (14.1.1). --ignore-file's are none of them.
 * Mirrors Python's `_ignored_kinds`.
 */
function ignoredKinds(fl: FlagView): ReadonlyMap<string, boolean> {
  const reads = new Map(IGNORE_KINDS.map((kind) => [kind, true]))
  const names = IGNORE_KINDS.flatMap((kind) => [`no_ignore_${kind}`, `ignore_${kind}`])
  for (const name of spelledOut(fl, 'no_ignore', 'ignore', ...names)) {
    const kind = /^(?:no_)?ignore_?(.*)$/.exec(name)?.[1] ?? ''
    for (const each of kind === '' ? IGNORE_KINDS : [kind]) reads.set(each, !name.startsWith('no_'))
  }
  return reads
}

/**
 * Whether compressed files are decompressed (-z), and the --pre command. Typed
 * in order, -z drops the command and a command turns -z off, which dropping
 * the command (--no-pre, or --pre with none) does not turn back on (14.1.1).
 * Mirrors Python's `_read_through`.
 */
function readThrough(fl: FlagView): [searchZip: boolean, pre: string | null] {
  let zipped = false
  let command: string | null = null
  for (const [name, value] of fl.occurrences('search_zip', 'no_search_zip', 'pre', 'no_pre')) {
    if (name === 'pre' || name === 'no_pre') {
      const typed = typedText(value)
      command = typed === '' ? null : typed
      if (command !== null) zipped = false
    } else {
      zipped = name === 'search_zip'
      if (zipped) command = null
    }
  }
  return [zipped, command]
}

/**
 * Convert the raw flag bag into RgFlags, the only string-keyed reads.
 * Options that override one another are read in line order, the last one
 * winning as it does in ripgrep: -i/-s/-S, -w/-x, -n/-N, -H/-I, every option
 * and its --no- negation, --hidden/--no-hidden/-uu, the modes (`runMode`),
 * --heading/--no-heading, --passthru and the context options, --sort/--sortr/
 * --sort-files/--no-sort-files, and
 * --context-separator/--no-context-separator. Every
 * value is read by mirage-rs (`RgValues`), and one ripgrep refuses throws its
 * words. Mirrors Python's `parse_flags`.
 */
export function parseFlags(fl: FlagView): RgFlags {
  const values = scanned('rg', fl.texts(...SCANNED)) as unknown as RgValues
  const caseMode = last(fl, 'ignore_case', 'case_sensitive', 'smart_case')
  const bounds = last(fl, 'word_regexp', 'line_regexp')
  const mode = runMode(fl)
  // -p turns on --heading and -n, each overridden by a later negation.
  const numbers = last(fl, 'line_number', 'no_line_number', 'pretty')
  const vimgrep = fl.asBool('vimgrep')
  const columns = last(fl, 'column', 'no_column')
  const column = columns !== null ? columns === 'column' : vimgrep
  // --json prints its own records: no heading or separators, and line
  // numbers unless -N turned them off.
  const jsonRecords = mode === 'json'
  const [searchZip, pre] = readThrough(fl)
  const binaryMode = binaryModeOf(fl)
  const mmap = last(fl, 'mmap', 'no_mmap')
  const kinds = ignoredKinds(fl)
  const reads = (kind: string): boolean => kinds.get(kind) === true
  const ignoreSources: IgnoreSources = {
    vcs: reads('vcs'),
    exclude: reads('vcs') && reads('exclude'),
    dot: reads('dot'),
    custom: '.rgignore',
    parents: reads('parent'),
    requireGit: last(fl, 'no_require_git', 'require_git') !== 'no_require_git',
    bom: false,
    parentsByName: true,
  }
  const separator = values.context_separator
  const pathSeparator = values.path_separator
  const globs: string[] = []
  for (const [option, glob] of fl.texts('glob', 'glob_not')) {
    if (option === 'glob_not') globs.push(glob.startsWith('!') ? glob.slice(1) : `!${glob}`)
    else globs.push(glob)
  }
  const changes: TypeChange[] = []
  for (const [name, value] of fl.occurrences(...TYPE_CHANGES.keys())) {
    const kind = TYPE_CHANGES.get(name)
    if (typeof value === 'string' && kind !== undefined) changes.push([kind, value])
  }
  return {
    engine: values.engine,
    unicode: !['no_unicode', 'no_pcre2_unicode'].includes(
      last(fl, 'unicode', 'no_unicode', 'pcre2_unicode', 'no_pcre2_unicode') ?? '',
    ),
    ignoreCase: caseMode === 'ignore_case',
    smartCase: caseMode === 'smart_case',
    invert: last(fl, 'invert_match', 'no_invert_match') === 'invert_match',
    wholeWord: bounds === 'word_regexp',
    lineRegexp: bounds === 'line_regexp',
    fixedString: last(fl, 'fixed_strings', 'no_fixed_strings') === 'fixed_strings',
    lineNumbers: numbers !== null ? numbers !== 'no_line_number' : column || vimgrep || jsonRecords,
    column,
    vimgrep,
    byteOffsets: last(fl, 'byte_offset', 'no_byte_offset') === 'byte_offset',
    onlyMatching: fl.asBool('only_matching'),
    replace: fl.asStr('replace') ?? null,
    trim: last(fl, 'trim', 'no_trim') === 'trim',
    maxColumns: values.max_columns,
    maxColumnsPreview:
      last(fl, 'max_columns_preview', 'no_max_columns_preview') === 'max_columns_preview',
    null: fl.asBool('null'),
    // One line terminator: --null-data and --crlf take each other's place, and
    // --no-crlf takes back --crlf alone (ripgrep 14.1.1).
    nullData: last(fl, 'null_data', 'crlf') === 'null_data',
    crlf: last(fl, 'null_data', 'crlf', 'no_crlf') === 'crlf',
    multiline: last(fl, 'multiline', 'no_multiline', 'stop_on_nonmatch') === 'multiline',
    stats: last(fl, 'stats', 'no_stats') === 'stats',
    searchZip,
    pre,
    preGlobs: fl.asList('pre_glob'),
    json: jsonRecords,
    multilineDotall: last(fl, 'multiline_dotall', 'no_multiline_dotall') === 'multiline_dotall',
    pathSeparator: pathSeparator === null ? null : textView(pathSeparator),
    quiet: fl.asBool('quiet'),
    countOnly: mode === 'count',
    countMatches: mode === 'count_matches',
    includeZero: last(fl, 'include_zero', 'no_include_zero') === 'include_zero',
    filesOnly: mode === 'files_with_matches',
    filesWithoutMatch: mode === 'files_without_match',
    listFiles: mode === 'files',
    typeList: mode === 'type_list',
    withFilename: filenameFlag(fl) === 'with_filename',
    noFilename: filenameFlag(fl) === 'no_filename',
    // --vimgrep prints a location per line, so it never heads a group.
    heading:
      ['heading', 'pretty'].includes(last(fl, 'heading', 'no_heading', 'pretty') ?? '') &&
      !vimgrep &&
      !jsonRecords,
    passthru: values.passthru,
    maxCount: values.max_count,
    stopOnNonmatch: last(fl, 'stop_on_nonmatch', 'multiline') === 'stop_on_nonmatch',
    contextAfter: values.context_after,
    contextBefore: values.context_before,
    contextSeparator: separator === null || jsonRecords ? null : textView(separator),
    fieldMatchSeparator: textView(values.field_match_separator),
    fieldContextSeparator: textView(values.field_context_separator),
    globs,
    iglobs: fl.asList('iglob'),
    globCaseInsensitive:
      last(fl, 'glob_case_insensitive', 'no_glob_case_insensitive') === 'glob_case_insensitive',
    typeChanges: changes,
    hidden: spelledOut(fl, 'hidden', 'no_hidden').at(-1) === 'hidden',
    ignoreSources,
    maxDepth: values.max_depth,
    maxFilesize: values.max_filesize,
    follow: last(fl, 'follow', 'no_follow') === 'follow',
    oneFileSystem: last(fl, 'one_file_system', 'no_one_file_system') === 'one_file_system',
    binary: binaryMode !== 'auto',
    sort: values.sort,
    sortReverse: values.sort_reverse,
    noMessages: messagesSilenced(fl),
    noIgnoreMessages: last(fl, 'no_ignore_messages', 'ignore_messages') === 'no_ignore_messages',
    threads: values.threads,
    text: binaryMode === 'text',
    encoding: values.encoding,
    regexSizeLimit: values.regex_size_limit,
    dfaSizeLimit: values.dfa_size_limit,
    mmap: mmap === null ? null : mmap === 'mmap',
  }
}

// What the walk keeps, the globs and types compiled; a glob or a type
// ripgrep refuses throws its words.
export function walkFilter(
  f: RgFlags,
  types?: FileTypes,
  ignores?: IgnoreRules,
  excluded: ((path: string) => boolean) | null = null,
): WalkFilter {
  return new WalkFilter(
    new Overrides(f.globs, f.iglobs, f.globCaseInsensitive),
    types ?? new FileTypes(f.typeChanges),
    f.hidden,
    f.maxDepth,
    f.maxFilesize,
    ignores ?? new IgnoreRules(),
    excluded,
  )
}

/**
 * --ignore-file's rules, each file read through the dispatcher. A file
 * ripgrep cannot read is reported in `notes` and skipped, and so is each line
 * whose glob does not compile, the file's lines under one `rg:`; the search
 * goes on with its exit status untouched (14.1.1). --no-ignore-files drops
 * every one. Mirrors Python's ignore_rules.
 */
export async function ignoreRules(
  fl: FlagView,
  dispatch: DispatchFn | undefined,
  notes: string[],
): Promise<IgnoreRules> {
  if (last(fl, 'ignore_files', 'no_ignore_files') === 'no_ignore_files') return new IgnoreRules()
  const lines: string[] = []
  for (const path of fl.asPaths('ignore_file')) {
    let read: string[]
    try {
      if (dispatch === undefined) throw enoent(path.rawPath)
      const [data] = await dispatch('read', path)
      read = ignoreLines(await materialize(data as ByteSource), false)
    } catch (err) {
      if (!isFsError(err)) throw err
      notes.push(`rg: ${path.rawPath}: ${osErrorText(err)}`)
      continue
    }
    const errors = new IgnoreRules(read).errors
    if (errors.length > 0)
      notes.push(`rg: ${errors.map((error) => `${path.rawPath}: ${error}`).join('\n')}`)
    lines.push(...read)
  }
  return new IgnoreRules(lines)
}

/**
 * What mirage's own rg answers with, so a search composed of several runs can
 * print the separators one rg would, and tell when none had a file to search.
 * Settled, as the status is, once the output drains.
 */
export class RgResult extends IOResult {
  /**
   * Whether the run searched a file. An index that named none and spared the
   * listing counts as a search.
   */
  searchedFiles = true
  /** Whether it got to print its --stats block or its --json summary. */
  footed = false
  /**
   * Whether its output opens with the separator, where an earlier run
   * printed. Settled by the first output.
   */
  opened = true
  /**
   * Whether the file it opens with failed part way. --stats counts neither
   * that file nor a separator before it.
   */
  damaged = false
}

// Read ignore files through the dispatcher and bound parent discovery.
// Mirrors Python's _DispatchReader.
class DispatchReader implements IgnoreReader {
  private readonly listed = new Map<string, Promise<ReadonlySet<string> | null>>()

  constructor(
    private readonly vfs: Files,
    private readonly start: string | undefined,
    private readonly retainedRead: SearchInputs['retainedRead'],
  ) {}

  scopeRoot(path: string): string {
    return this.vfs.mountOf(this.walkRoot(path)) ?? this.vfs.mountOf(path) ?? '/'
  }

  walkRoot(path: string): string {
    return this.start !== undefined && underPath(path, this.start) ? this.start : path
  }

  async read(path: string): Promise<Uint8Array | null> {
    try {
      const target = toPathspec(path)
      if (this.retainedRead !== undefined) {
        const held = await this.retainedRead(target)
        if (held !== null) return held
      }
      const [data] = await this.vfs.dispatch('read', target)
      return await materialize(data as ByteSource)
    } catch (err) {
      if (!isFsError(err) || err instanceof StoreError) throw err
      logger.debug?.(`rg: cannot read ignore file ${path}: ${String(err)}`)
      return null
    }
  }

  /**
   * List the directories above `folders` whose `names` their walks ask for, all
   * together, where a mount takes that many calls beside one for each folder.
   * Mirrors Python's `list_above`.
   */
  async listAbove(
    sources: IgnoreSources,
    concurrentReads: (path: string) => number,
    folders: readonly PathSpec[],
  ): Promise<void> {
    const above = new Set(folders.flatMap((folder) => rootParents(folder.virtual, sources, this)))
    const most = Math.min(...folders.map((folder) => concurrentReads(folder.virtual)))
    if (folders.length + above.size > most) return
    for (const dir of [...above].sort(compareCodePoints))
      if (!this.listed.has(dir)) this.listed.set(dir, this.list(dir))
    await Promise.allSettled(this.listed.values())
  }

  names(dir: string): Promise<ReadonlySet<string> | null> {
    return this.listed.get(dir) ?? this.list(dir)
  }

  private async list(dir: string): Promise<ReadonlySet<string> | null> {
    try {
      const [entries] = await this.vfs.dispatch('readdir', toPathspec(dir))
      return new Set((entries as string[]).map((entry) => gnuBasename(rstripSlash(entry) || entry)))
    } catch (err) {
      if (!isFsError(err) || err instanceof StoreError) throw err
      logger.debug?.(`rg: cannot list ${dir}: ${String(err)}`)
      return null
    }
  }
}

/**
 * How a walk reads the ignore files it meets, null without the session's files.
 * `walkRoot` is the operand whose walk a run carries on, absent for a run that
 * starts its own.
 * Mirrors Python's ignore_reader.
 */
export function ignoreReader(
  vfs: Files | undefined,
  walkRoot?: string,
  retainedRead?: SearchInputs['retainedRead'],
): DispatchReader | null {
  return vfs === undefined ? null : new DispatchReader(vfs, walkRoot, retainedRead)
}

// Whether ripgrep maps the files a line names rather than reads them, as
// --mmap and --no-mmap say, or else where it names few enough paths and every
// one is a file. A NUL stays in a file it maps, and ends a line of one it
// reads (14.1.1). `rows` is what is known of every operand, its stat for one
// that is there. Mirrors Python's maps_files.
export function mapsFiles(
  f: RgFlags,
  rows: readonly (FileStat | Error | null | undefined)[],
): boolean {
  if (typeof f.mmap === 'boolean') return f.mmap
  return (
    rows.length <= MAPPED_PATHS &&
    rows.every((row) => !(row instanceof Error) && row?.type === FileType.FILE)
  )
}

// mapsFiles for operands still being looked up, what is found of those looked
// at for it, and what is found of them all to take in turn. The first that is
// not a file settles it, so nothing waits for the rest, and a store that fails
// on an operand ends the search there, not ahead of the others. `named` is how
// many paths the line names, `looks` what is found of each, in order, and
// `row` the stat in what is found of one. Mirrors Python's maps_ahead.
export async function mapsAhead<T>(
  f: RgFlags,
  named: number,
  looks: AsyncGenerator<T>,
  row: (look: T) => FileStat | Error | null | undefined,
): Promise<[mapped: boolean, found: readonly T[], turns: AsyncGenerator<T>]> {
  const found: T[] = []
  let failure: { error: unknown } | null = null
  if (typeof f.mmap !== 'boolean' && named <= MAPPED_PATHS) {
    try {
      // Not for await, whose break would end the lookups.
      for (let next = await looks.next(); next.done !== true; next = await looks.next()) {
        found.push(next.value)
        if (!mapsFiles(f, [row(next.value)])) break
      }
    } catch (error) {
      failure = { error }
    }
  }
  const inTurn = async function* (): AsyncGenerator<T> {
    yield* found
    if (failure !== null) throw failure.error
    yield* looks
  }
  const rows = Array.from({ length: named }, (_, at) => {
    const look = found[at]
    return look === undefined ? undefined : row(look)
  })
  return [mapsFiles(f, rows), found, inTurn()]
}

// Whether -g, --iglob, -t or -T filter the files a walk searches.
export function filtersFiles(f: RgFlags): boolean {
  return f.globs.length > 0 || f.iglobs.length > 0 || selectsTypes(f)
}

// A stdin operand's stat: a stream, never a directory to walk.
function fifoStat(path: string): FileStat {
  return new FileStat({ name: path, type: FileType.FIFO })
}

// The timestamp a --sort by time orders one haystack by.
function sortKey(h: Haystack, key: string): string | null {
  if (h.stat === null) return null
  if (key === 'modified') return h.stat.modified
  if (key === 'accessed') return h.stat.atime
  return null
}

/**
 * The haystacks in --sort/--sortr order, where that is a global one.
 * Ascending path order is the walk's own (each directory in name order,
 * operands as typed), so only --sortr path and the time keys reorder the
 * whole list. Like ripgrep, a haystack with no timestamp sorts after every
 * one that has one, and ties keep walk order.
 */
export function sortHaystacks(found: Haystack[], f: RgFlags): Haystack[] {
  if (f.sort === null || f.sort === 'none') return found
  if (f.sort === 'path') {
    if (!f.sortReverse) return found
    return [...found].sort((a, b) => compareCodePoints(b.shown, a.shown))
  }
  const key = f.sort
  const known = found.filter((h) => sortKey(h, key) !== null)
  const unknown = found.filter((h) => sortKey(h, key) === null)
  known.sort((a, b) => {
    const order = compareCodePoints(sortKey(a, key) ?? '', sortKey(b, key) ?? '')
    return f.sortReverse ? -order : order
  })
  return f.sortReverse ? [...unknown, ...known] : [...known, ...unknown]
}

function usage(message: string, exitCode = 2): CommandFnResult {
  return [null, new IOResult({ exitCode, stderr: spoken([message]) })]
}

/** Distinguish the synthetic cwd operand from a typed empty path. */
export function isImplicitCwd(path: PathSpec): boolean {
  return path.rawPath === IMPLICIT_CWD && path.walkError === null
}

export function rgTypeListing(f: RgFlags): CommandFnResult | null {
  if (!f.typeList) return null
  const types = new FileTypes(f.typeChanges)
  return [formatRecords(typeListing(types.definitions)), new IOResult()]
}

/** In text mode the walk keeps every file and can treat a known miss
 * as empty. Otherwise a NUL can suppress its name or zero count. */
function canUseIndex(f: RgFlags): boolean {
  if (f.invert || f.passthru) return false
  if (
    !(f.quiet || f.text) &&
    (f.filesWithoutMatch || (f.includeZero && (f.countOnly || f.countMatches)))
  )
    return false
  if (f.stats === true || f.json === true || f.follow) return false
  return (
    f.searchZip !== true &&
    (f.pre ?? null) === null &&
    ['auto', 'none'].includes(f.encoding ?? 'auto')
  )
}

/**
 * Run ripgrep-style search over backend paths or stdin. Interprets the flags
 * itself (Python `rg` parity), so backend wrappers only wire paths, texts,
 * the bag, and backend I/O. An empty `paths` searches stdin as an implicit
 * `-`. The optional binding selects readers after compilation.
 */
export async function rgGeneric(
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
  stat: StatFn,
  readdir: ReaddirFn,
  stream: ReadStreamFn,
  binding?: SearchBinding,
): Promise<CommandFnResult> {
  // ripgrep reads stdin through Rust's stdio, which takes a descriptor no
  // read can use (`<&-`, `0<&1`) for one at its end.
  const stdin = ctx.stdin instanceof UnreadableInput ? new Uint8Array() : (ctx.stdin ?? null)
  const redirected = stdin instanceof SizedInput || (stdin instanceof SharedInput && stdin.seekable)
  const stdinOrigin = redirected ? 'stdin' : 'pipe'
  // Every `-` operand reads stdin through one cursor, as grep's do. With no
  // operand typed, the implicit one below is stdin's sole reader, so a search
  // that stops early closes the input.
  let read = stream
  stream = stdinStream((path) => read(path), stdin, paths.length === 0)
  const fl = new FlagView(ctx.flags, specOf('rg'))
  const f = parseFlags(fl)
  const listing = rgTypeListing(f)
  if (listing !== null) return listing
  const types = new FileTypes(f.typeChanges)
  const notes: string[] = []
  const walk = walkFilter(
    f,
    types,
    await ignoreRules(fl, dispatchOf(ctx), notes),
    excludedBy(mountsOf(ctx)),
  )
  let pat: RgProgram | null = null
  const inline =
    !f.listFiles && binding?.lookup === 'grouped' && canUseIndex(f) && !f.invert
      ? inlinePatterns(texts, fl)
      : null
  if (!f.listFiles) {
    const { patterns, error } = await patternList('rg', texts, fl, stream)
    if (error !== null) {
      return [null, new IOResult({ exitCode: 2, stderr: encodeText(error) })]
    }
    if (patterns === null) return usage(RG_NO_PATTERN)
    // -f files that hold no pattern leave ripgrep nothing to search for, as
    // -m 0 does, so it reads no operand, whatever the output mode (14.1.1).
    if (patterns.length === 0 || f.maxCount === 0) return [null, new IOResult({ exitCode: 1 })]
    pat = await openRg(patterns, f)
  }
  try {
    let settled = noneSettled
    let retainedRead: SearchInputs['retainedRead']
    let unpruned: SearchInputs['unpruned']
    let next: SearchInputs['next']
    let enter: EnterFolder = listFolder
    const mounts = mountsOf(ctx)
    const concurrentReads = mounts?.concurrentReads
    const reader = ignoreReader(ctx.vfs, ctx.walkRoot, (path) =>
      retainedRead === undefined ? Promise.resolve(null) : retainedRead(path),
    )
    if (binding !== undefined) {
      const hints =
        pat !== null &&
        binding.lookup !== 'none' &&
        canUseIndex(f) &&
        fl.asPaths('file').length === 0
          ? compiledHints(pat.stream)
          : null
      const originals = rgOriginals(inline, f, hints?.outer_ignore_case ?? null)
      const inputs = await binding.inputs(
        f,
        hints,
        null,
        originals,
        pat !== null && fl.asPaths('ignore_file').length === 0 ? pat.stream : null,
        walk.ignores,
        reader === null || concurrentReads === undefined
          ? undefined
          : (folders) => reader.listAbove(f.ignoreSources, concurrentReads, folders),
      )
      read = inputs.read
      readdir = inputs.readdir
      stat = inputs.stat
      settled = inputs.settled
      retainedRead = inputs.retainedRead
      unpruned = inputs.unpruned
      next = inputs.next
      enter = inputs.enter
    }
    // A line that names no path searches a piped stdin as an implicit `-`
    // operand, so -l, -H, -c and context answer as they do for a typed one
    // (ripgrep's Paths::from_low_args, 14.1.1).
    if (paths.length === 0) {
      if (stdin === null) {
        pat?.stream.close()
        return usage(RG_NO_PATTERN)
      }
      paths = [STDIN_OPERAND]
    }
    const [first = STDIN_OPERAND] = paths
    // A walk over several mounts hands a file it found over as the operand of
    // a run, and the line did not name that one.
    const named = ctx.walkRoot === undefined || ctx.walkRoot === first.virtual
    // Named operands use the dispatcher's listing errors. Only the walk
    // wrapper can answer empty for a separately searched mount.
    const operandReaddir = (p: string): Promise<string[]> => readdir(toPathspec(p))
    const st = mountParentStat((p: string) => stat(toPathspec(p)), mounts)
    if (
      pat !== null &&
      paths.length === 1 &&
      f.stats !== true &&
      f.json !== true &&
      f.searchZip !== true &&
      (f.pre ?? null) === null
    ) {
      const single = await searchSingle(
        first,
        pat,
        f,
        st,
        operandReaddir,
        stream,
        stdinOrigin,
        named,
        isStdin(first) ? pipeReaderOf(ctx.stdin ?? null) : null,
        ctx.signal,
      )
      if (single !== null) return owned(pat, await noted(single, notes, f))
    }
    const warnings: string[] = []
    // ripgrep's "nothing searched" speaks for the whole walk, so it waits while
    // a fan-out searches the mounts below the cwd in runs of its own. A typed ''
    // shares the synthetic operand's spelling; the walk's verdict is what tells
    // them apart.
    const implicit = paths.some(
      (p) =>
        isImplicitCwd(p) &&
        (f.oneFileSystem || mounts === undefined || mounts.descendants(p.virtual).length === 0),
    )
    // A mount below the operand shadows whatever the backend holds there; the
    // fan-out that would search the mount itself is off too.
    const boundary = f.oneFileSystem ? (mounts ?? null) : null
    const stopped = new Set<string>()
    const filesFound = (
      readdirFn: (path: string) => Promise<string[]>,
      statFn: (path: string) => Promise<FileStat>,
      warnings: string[],
      notes: string[],
      enterFn: EnterFolder,
    ): AsyncGenerator<Haystack> =>
      haystacks(
        paths,
        mountParentReaddir(readdirFn, mounts, mountRoot(ctx)),
        statFn,
        ctx.cwd.virtual,
        walk,
        f,
        warnings,
        boundary,
        linkResolver(ctx),
        stopped,
        reader,
        notes,
        {
          operandReaddir: readdirFn,
          enter: enterFn,
          settled,
          ...(concurrentReads === undefined
            ? {}
            : { width: (path: PathSpec) => concurrentReads(path.virtual) }),
        },
      )
    // Whether the walk has a file to search, asked where an index answer that
    // named none stood in for the listing.
    const holdsFiles = async ([listAll, statAll]: NonNullable<
      SearchInputs['unpruned']
    >): Promise<boolean> => {
      const every = filesFound(
        (path) => listAll(toPathspec(path)),
        mountParentStat((path: string) => statAll(toPathspec(path)), mounts),
        [],
        [],
        async (folder) => settled(folder) ?? listFolder(folder),
      )
      try {
        return (await every.next()).done !== true
      } finally {
        await closeQuietly(every)
      }
    }
    // What the walk says waits until the search reaches the file it came before.
    const walkWarnings: string[] = []
    const walkNotes: string[] = []
    let found = filesFound(operandReaddir, st, walkWarnings, walkNotes, enter)
    if (f.sort !== null && f.sort !== 'none' && !(f.sort === 'path' && !f.sortReverse)) {
      const listed: Haystack[] = []
      for await (const h of found) listed.push(h)
      found = replay(sortHaystacks(listed, f))
    }
    found = lookAhead(found, stopsAtMatch(f) ? null : (next ?? null), readWhole, () => {
      const saidWarnings = walkWarnings.splice(0)
      const saidNotes = walkNotes.splice(0)
      return () => {
        warnings.push(...saidWarnings)
        notes.push(...saidNotes)
      }
    })
    const io = new RgResult({ closedStdout: { stderr: new Uint8Array(), exitCode: null } })
    const out =
      pat === null
        ? listFiles(found, f, warnings, io, notes)
        : written(
            searchAll(
              found,
              paths,
              pat,
              f,
              stream,
              warnings,
              implicit,
              ctx.cwd.virtual,
              io,
              stopped,
              stdinOrigin,
              ctx.signal,
              ctx.shell,
              notes,
              unpruned === undefined ? undefined : holdsFiles.bind(null, unpruned),
              named,
            ),
            paths.some((path) => isStdin(path)) ? pipeReaderOf(ctx.stdin ?? null) : null,
          )
    return owned(pat, [out, io])
  } catch (error) {
    pat?.stream.close()
    throw error
  }
}

function owned(
  pat: RgProgram | null,
  result: [ByteSource | null, IOResult],
): [ByteSource | null, IOResult] {
  if (pat === null) return result
  const [output, io] = result
  if (output === null || output instanceof Uint8Array) {
    pat.stream.close()
    return result
  }
  const source = ensureStream(output)[Symbol.asyncIterator]()
  return [
    new OutputStream(source, async () => {
      try {
        await source.return?.()
      } finally {
        pat.stream.close()
      }
    }),
    io,
  ]
}

// ripgrep's lines for stderr, which show a path as UTF-8 text.
function spoken(lines: readonly string[]): Uint8Array {
  return formatRecords(lines.map(lossyText))
}

// A search's result with --ignore-file's notes ahead of what it prints, as
// ripgrep says them before it searches.
async function noted(
  result: [ByteSource | null, IOResult],
  notes: readonly string[],
  f: RgFlags,
): Promise<[ByteSource | null, IOResult]> {
  const [out, io] = result
  if (notes.length === 0 || f.noMessages || f.noIgnoreMessages === true) return result
  const said = spoken(notes)
  if (out === null || out instanceof Uint8Array) {
    io.stderr = concat([said, await materialize(io.stderr)])
    return [out, io]
  }
  const first = async function* (): AsyncGenerator<Uint8Array> {
    io.addStderr(said)
    yield* out
  }
  return [first(), io]
}

// What says on stderr whatever a search met since it was last asked, so that
// each message goes out ahead of the output that follows it: the ignore files'
// word unless --no-ignore-messages silences it, then the warnings, nothing
// under --no-messages. `notes` and `warnings` grow as the search goes. Mirrors
// Python's _speaker.
function speaker(
  f: RgFlags,
  notes: readonly string[],
  warnings: readonly string[],
  io: IOResult,
): () => void {
  let noted = 0
  let warned = 0
  return () => {
    if (noted === notes.length && warned === warnings.length) return
    const lines = [
      ...(f.noIgnoreMessages === true ? [] : notes.slice(noted)),
      ...warnings.slice(warned),
    ]
    noted = notes.length
    warned = warnings.length
    if (lines.length > 0 && !f.noMessages) io.addStderr(spoken(lines))
  }
}

// Search the decoded bytes before reporting any decompression error.
async function* upToDamage(
  source: AsyncIterable<Uint8Array>,
  faults: GzipDataError[],
): AsyncGenerator<Uint8Array> {
  try {
    for await (const chunk of source) yield chunk
  } catch (err) {
    if (!(err instanceof GzipDataError)) throw err
    faults.push(err)
  }
}

// eslint-disable-next-line @typescript-eslint/require-await
async function* replay(found: readonly Haystack[]): AsyncGenerator<Haystack> {
  for (const h of found) yield h
}

// ripgrep's own refusal of an operand it cannot open, exit 2 rather than the
// shared handler's 1.
function refused(line: string, f: RgFlags): CommandFnResult {
  const stderr = f.noMessages ? null : spoken([line])
  return [new Uint8Array(0), new IOResult({ exitCode: 2, stderr })]
}

// One operand that is a file or stdin, streamed, or null for a directory the
// walk has to answer.
async function searchSingle(
  p: PathSpec,
  pat: RgProgram,
  f: RgFlags,
  st: (path: string) => Promise<FileStat>,
  rd: (path: string) => Promise<string[]>,
  stream: ReadStreamFn,
  // What stdin is.
  stdin: Origin,
  // The line named the operand, and no walk found it.
  named: boolean,
  // The pipe stdin reads, when it is the operand.
  piped: BytePipe | null,
  signal?: AbortSignal,
): Promise<CommandFnResult | null> {
  let size: number | null = null
  let origin = stdin
  if (!isStdin(p)) {
    // The probes below go by `virtual`, which cannot carry the walk's verdict:
    // the empty name would read as the cwd and walk it.
    if (p.walkError !== null) return refused(walkErrorLine(p.rawPath, walkRefusal(p)), f)
    let s: FileStat
    try {
      s = await st(p.virtual)
    } catch (err) {
      if (!isWalkError(err)) throw err
      if (isConfirmedMissing(err, p)) return refused(walkErrorLine(p.rawPath, err), f)
      try {
        await rd(p.virtual)
        return null
      } catch (inner) {
        if (!isWalkError(inner)) throw inner
        return refused(walkErrorLine(p.rawPath, err), f)
      }
    }
    if (s.type === FileType.DIRECTORY) return null
    size = s.size
    origin = mapsFiles(f, [s]) ? 'mapped' : 'file'
  }
  const name = printedPath(operandName(p), f)
  const label = (f.withFilename || f.vimgrep) && !f.noFilename ? name : null
  const io = new RgResult({
    exitCode: 1,
    closedStdout: { stderr: new Uint8Array(), exitCode: null },
  })
  const tally: Tally = { selected: false }
  return [
    written(
      settled(
        streamHaystack(stream(p), pat, f, name, label, tally, signal, named, origin, size),
        f,
        label,
        tally,
        io,
        p.rawPath,
        name,
        pat,
      ),
      piped,
    ),
    io,
  ]
}

// A search's output as a pipe takes it. A reader that goes away has taken the
// last chunk; the search runs on to its next write, which the closed pipe
// refuses as ripgrep's is refused, and the search's own end settles its
// status and what it reports: ripgrep ignores SIGPIPE, so that status stands
// (its `closedStdout`). A search of a pipe (`piped`) that was handed what came
// after its reader left was refused the last chunk, and its input may never
// bring another write. `chunks` stops at a `PipeClosed` thrown into it.
async function* written(
  chunks: AsyncGenerator<Uint8Array>,
  piped: BytePipe | null = null,
): AsyncGenerator<Uint8Array> {
  let pending = false
  try {
    for (;;) {
      const next = await chunks.next()
      if (next.done === true) return
      pending = true
      yield next.value
      pending = false
    }
  } finally {
    if (pending) await refuseWrite(chunks, piped?.handedLater() === true)
    await chunks.return(undefined)
  }
}

// Refuse a search's write: the one it `handed` over last, or else the next
// one, which it runs on to.
async function refuseWrite(chunks: AsyncGenerator<Uint8Array>, handed: boolean): Promise<void> {
  if (!handed && (await chunks.next()).done === true) return
  try {
    await chunks.throw(new PipeClosed())
  } catch (err) {
    if (!(err instanceof PipeClosed)) throw err
  }
}

// One streamed haystack's output, headed when --heading names it, with the
// exit status settled however the output ends.
async function* settled(
  chunks: AsyncIterable<Uint8Array>,
  f: RgFlags,
  label: string | null,
  tally: Tally,
  io: RgResult,
  // The operand as typed, which a failed read names.
  shown: string,
  // The haystack as rg prints it, which a search that gave up names.
  name: string,
  program: RgProgram,
): AsyncGenerator<Uint8Array> {
  let printed = false
  let failed = false
  let cut = false
  try {
    for await (const chunk of chunks) {
      if (!printed) {
        const binary = tally.binary === true
        io.opened = opens(f, binary)
        const [, heading] = lead(f, label, false, binary, program)
        if (heading.length > 0) yield heading
      }
      printed = true
      yield chunk
    }
  } catch (err) {
    if (err instanceof PipeClosed) {
      // ripgrep stops at the write a closed pipe refuses, and the file it
      // was writing counts for nothing (14.1.1).
      cut = true
    } else {
      if (!isFsError(err)) throw err
      // A read that fails once the stream is open is the searcher's to
      // report, exit 2, as ripgrep reports it for any file it searches.
      failed = true
      if (!f.noMessages) io.addStderr(spoken([openErrorLine(shown, err)]))
      io.exitCode = 2
    }
  } finally {
    if (tally.error !== undefined && !failed) {
      // A -P search that gave up ends the file with PCRE2's error.
      failed = true
      if (!f.noMessages) io.addStderr(spoken([`rg: ${name}: ${tally.error}`]))
      io.exitCode = 2
    }
    if (!failed) {
      const selected =
        f.filesWithoutMatch && !f.quiet ? printed || tally.skipped === true : tally.selected
      io.exitCode = selected && !cut ? 0 : 1
      io.limitExitCode = selected ? 0 : 1
    }
  }
}

// Whether ripgrep searches more than one path on its parallel searcher: -j1
// and a sort hold it to one thread.
export function runsParallel(f: RgFlags): boolean {
  return f.threads !== 1 && (f.sort === null || f.sort === 'none')
}

// Whether the separator goes ahead of a file's output, where an earlier file
// printed. One thread writes it with the file's first line, so a notice alone
// (`binary`) goes without; the parallel searcher writes it ahead of whatever
// the file printed (14.1.1).
function opens(f: RgFlags, binary: boolean): boolean {
  return runsParallel(f) || !binary
}

// A path as ripgrep prints it, every `/` spelled as --path-separator asks, but
// for --json.
export function printedPath(path: string, f: RgFlags): string {
  if (f.pathSeparator === null || f.json === true) return path
  return path.replaceAll('/', f.pathSeparator)
}

// The separator between two files' output, none for --files, which searches
// nothing.
export function betweenFiles(f: RgFlags): string {
  return f.listFiles ? '' : decodeText(lead(f, null, true, false)[0])
}

function lead(
  f: RgFlags,
  label: string | null,
  printed: boolean,
  binary: boolean,
  program?: RgProgram,
): [Uint8Array, Uint8Array] {
  const message = {
    kind: 'lead',
    heading: f.heading,
    summary: f.countOnly || f.countMatches || f.filesOnly || f.filesWithoutMatch || f.quiet,
    parallel: runsParallel(f),
    context: printsContext(f),
    separator: f.contextSeparator === null ? null : byteView(f.contextSeparator),
    label: label === null ? null : byteView(label),
    terminator: byteView(recordEnd(f)),
    null: f.null,
    printed: printed && opens(f, binary),
    binary,
  }
  const [gap, heading] = JSON.parse(
    decodeText(program === undefined ? formatMessage(message) : formatOutput(program, message)),
  ) as [number[], number[]]
  return [new Uint8Array(gap), new Uint8Array(heading)]
}

// No folder operand is known before the walk reaches it.
const noneSettled: SearchInputs['settled'] = () => null

// Every input the line searches, in order: a stdin operand, a named file as
// itself whatever the filters say, and a directory walked. `boundary` is the
// mounts --one-file-system keeps each walk to its operand's own, null when
// the walk may enter any directory; `resolver` the namespace's links and the
// dispatcher past them, which -L walks through; `stopped` the directories a
// search stopped at their mount's `walkLimit`. `enter` says what to do with a
// directory operand, and a refused one is reported as ripgrep reports a
// directory it cannot read; `settled` says so before the walk. `notes`
// collects a walked directory's ignore-file lines that do not compile (null
// logs them). `width` is how many operands the mount serving one is asked
// about together, one at a time when absent.
export async function* haystacks(
  paths: readonly PathSpec[],
  rd: (path: string) => Promise<string[]>,
  st: (path: string) => Promise<FileStat>,
  cwd: string,
  walk: WalkFilter,
  f: RgFlags,
  warnings: string[],
  boundary: MountView | null,
  resolver: LinkResolver | null,
  stopped: Set<string>,
  reader: IgnoreReader | null = null,
  notes: string[] | null = null,
  options: {
    operandReaddir?: (path: string) => Promise<string[]>
    visit?: (operandIndex: number, path: string) => boolean
    operandOrigin?: (path: PathSpec) => PathSpec | undefined
    settled?: SearchInputs['settled']
    width?: (path: PathSpec) => number
    enter?: EnterFolder
  } = {},
): AsyncGenerator<Haystack> {
  const {
    operandReaddir = rd,
    visit,
    operandOrigin,
    settled = noneSettled,
    width,
    enter = listFolder,
  } = options
  // ripgrep holds one path that is not a directory to one thread, as it
  // does -j1 and a sort; every other line runs its parallel walker.
  const parallel = runsParallel(f)
  const several = parallel && paths.length > 1
  const step = async (p: PathSpec): Promise<[[FileStat | null, boolean] | null, string[]]> => {
    const said: string[] = []
    return [await lookedUp(p, st, operandReaddir, said, several), said]
  }
  // The parallel walker looks every operand up before it searches any, so one
  // that is not there is reported even when the output's reader stops early;
  // the one-thread walker reaches each in turn, and stops at a closed pipe
  // before the rest (14.1.1).
  const ahead: ([FileStat | null, boolean] | null)[] | null = parallel ? [] : null
  const looks = globLevel(paths, step, parallel ? width : undefined)
  let mapped: boolean
  let turns = looks
  if (ahead !== null) {
    for await (const [entry, said] of looks) {
      ahead.push(entry)
      warnings.push(...said)
    }
    mapped = mapsFiles(
      f,
      ahead.map((entry) => entry?.[0]),
    )
  } else {
    ;[mapped, , turns] = await mapsAhead(f, paths.length, looks, ([entry]) => entry?.[0])
  }
  // The operands `stacks` holds the root rules of, as settled before the walk:
  // a folder can still be refused when the walk reaches it.
  const rooted = paths.map((p, i) => ahead?.[i]?.[1] === true && settled(p.virtual) === null)
  let stacks: AsyncGenerator<IgnoreStack> | null = null
  if (ahead !== null && reader !== null && visit === undefined) {
    const held = new Map<string, Promise<DirRules | null>>()
    stacks = globLevel(
      paths.filter((_, i) => rooted[i]),
      (p) => rootStack(p.virtual, f.ignoreSources, reader, held),
      f.quiet ? undefined : width,
    )
  }
  for (const [index, p] of paths.entries()) {
    let entry = ahead?.[index] ?? null
    if (ahead === null) {
      const turn = await turns.next()
      if (turn.done !== true) {
        warnings.push(...turn.value[1])
        entry = turn.value[0]
      }
    }
    if (entry === null) continue
    const [s, isDir] = entry
    if (isStdin(p)) {
      yield {
        virtual: p.virtual,
        shown: operandName(p),
        stat: fifoStat(p.rawPath),
        spec: p,
        resolver: null,
      }
      continue
    }
    if (!isDir) {
      yield { virtual: p.virtual, shown: p.rawPath, stat: s, spec: p, resolver: null, mapped }
      continue
    }
    const stack = rooted[index] === true ? await stacks?.next() : undefined
    const found = await enter(p.virtual)
    switch (found.kind) {
      case 'refused':
        warnings.push(`rg: ${folderName(p)}: ${found.message}`)
        continue
      case 'overLimit':
        if (!stopped.has(p.virtual)) {
          stopped.add(p.virtual)
          warnings.push(`rg: ${new WalkLimitError(p, 0).message}`)
        }
        continue
    }
    let crosses: ((path: string) => boolean) | null = null
    if (boundary !== null) {
      const home = boundary.rootOf(p.virtual)
      crosses = (path) => onOtherMount((q) => boundary.rootOf(q), home, path)
    }
    const original = operandOrigin?.(p)
    try {
      for await (const hit of walkHaystacks(
        rd,
        st,
        p.virtual,
        p.rawPath,
        cwd,
        walk,
        f.sort === 'path' && !f.sortReverse,
        warnings,
        crosses,
        resolver,
        f.follow,
        parallel,
        reader === null ? null : { sources: f.ignoreSources, reader },
        notes,
        index,
        visit === undefined ? undefined : (path) => visit(index, path),
        original?.dotted ?? original?.virtual,
        stack?.done === false ? stack.value : null,
        undefined,
        found.listing,
      )) {
        yield f.mmap === true ? { ...hit, mapped: true } : hit
        if (stopped.has(p.virtual)) break
      }
    } catch (err) {
      if (!(err instanceof SearchIndexError)) throw err
      warnings.push(`rg: ${folderName(p)}: ${err.message}`)
    }
  }
}

// An operand's stat and whether the walk enters it, or null for one that is
// not there, reported in `warnings`; `several` has the parallel walker word
// the report.
async function lookedUp(
  p: PathSpec,
  st: (path: string) => Promise<FileStat>,
  rd: (path: string) => Promise<string[]>,
  warnings: string[],
  several: boolean,
): Promise<[FileStat | null, boolean] | null> {
  if (isStdin(p)) return [null, false]
  if (p.walkError !== null) {
    warnings.push(walkErrorLine(p.rawPath, walkRefusal(p), several))
    return null
  }
  let s: FileStat
  try {
    s = await st(p.virtual)
  } catch (err) {
    if (!isWalkError(err)) throw err
    if (isConfirmedMissing(err, p)) {
      warnings.push(walkErrorLine(p.rawPath, err, several))
      return null
    }
    try {
      // A directory that exists only because mounts sit under it answers
      // readdir but not stat.
      await rd(p.virtual)
    } catch (inner) {
      if (!isWalkError(inner)) throw inner
      warnings.push(walkErrorLine(p.rawPath, err, several))
      return null
    }
    return [null, true]
  }
  return [s, s.type === FileType.DIRECTORY]
}

// --files: every path the search would read, and nothing searched. `notes`
// is the ignore files' word, printed ahead of the warnings with the exit
// status untouched.
async function* listFiles(
  found: AsyncIterable<Haystack>,
  f: RgFlags,
  warnings: string[],
  io: IOResult,
  notes: readonly string[],
): AsyncIterable<Uint8Array> {
  const term = f.null ? '\0' : '\n'
  let selected = false
  const say = speaker(f, notes, warnings, io)
  try {
    for await (const h of found) {
      say()
      selected = true
      if (f.quiet) break
      yield encodeText(printedPath(h.shown, f) + term)
    }
  } finally {
    io.exitCode = exitCodeFor(selected, warnings.length > 0, f.quiet)
    say()
  }
}

/**
 * What --pre's command prints for one file, or ripgrep's report of why it
 * failed: it runs `COMMAND PATH` with the file's contents on stdin, here as a
 * line in the session. Mirrors Python's preprocessed.
 */
async function preprocessed(
  command: string,
  path: string,
  name: string,
  data: Uint8Array,
  shell?: ShellFn,
): Promise<[Uint8Array, string | null]> {
  const shown = [command, path].map((word) => `"${word}"`).join(' ')
  const head = `rg: ${name}: preprocessor command`
  const io = shell === undefined ? null : await shell(shellJoin([command, path]), data)
  if (io === null || io.exitCode === NOT_FOUND_STATUS)
    return [
      new Uint8Array(),
      `${head} could not start: '${shown}': No such file or directory (os error 2)`,
    ]
  if (io.exitCode !== 0) {
    const err = io.stderr === null ? '' : decodeText(await materialize(io.stderr))
    const body = err ? `\n${ERROR_RULE}\n${err}${ERROR_RULE}` : '<stderr is empty>'
    return [new Uint8Array(), `${head} failed: '${shown}': ${body}`]
  }
  return [io.stdout === null ? new Uint8Array() : await materialize(io.stdout), null]
}

/**
 * The file a haystack reads whole, null for stdin, and for a link's target,
 * which is read through the dispatcher, past the index.
 */
function readWhole(h: Haystack): readonly [PathSpec, FileStat | null] | null {
  if (h.resolver !== null || (h.spec !== null && isStdin(h.spec))) return null
  return [h.spec ?? toPathspec(h.virtual), h.stat]
}

/** Whether the first match ends the search, whatever is left to read. */
function stopsAtMatch(f: RgFlags): boolean {
  return f.quiet && f.stats !== true && f.json !== true
}

/**
 * Search every haystack in order and put the output together. ripgrep labels
 * every line when the line named more than one path or walked a directory;
 * -H forces the label and -I drops it. Between one file's context and the
 * next file's goes the context separator, and under --heading a blank line
 * goes between files instead. `implicit` says the line named no path, so
 * ripgrep reports a search that found nothing to search.
 */
async function* searchAll(
  found: AsyncIterable<Haystack>,
  paths: readonly PathSpec[],
  pat: RgProgram,
  f: RgFlags,
  stream: ReadStreamFn,
  warnings: string[],
  implicit: boolean,
  // The session's working directory, which --pre-glob's globs are rooted at.
  cwd: string,
  // Receives the exit status and the warnings, however the output ends.
  io: RgResult,
  // Collects each directory whose walk a read stopped at its mount's
  // `walkLimit`.
  stopped: Set<string>,
  // What stdin is.
  stdin: Origin,
  signal?: AbortSignal,
  // Runs --pre's command in the session.
  shell?: ShellFn,
  // The ignore files' word, printed ahead of the warnings with the exit
  // status untouched.
  notes: readonly string[] = [],
  // Whether the walk has a file to search after all, when `found` gave none.
  holdsFiles?: () => Promise<boolean>,
  // The line named the operands, and no wider walk found them.
  named = true,
): AsyncGenerator<Uint8Array> {
  const multi = paths.length > 1
  let lone = !multi
  const preGlobs = new Overrides(f.preGlobs ?? [], [], false)
  // Only end-of-file results must be withheld if decompression fails.
  const deferSummary = f.countOnly || f.countMatches || f.filesWithoutMatch
  const progressive = f.stats !== true && f.json !== true && !(f.searchZip === true && deferSummary)
  let printed = false
  let selected = false
  let skipped = false
  let before = false
  let cut = false
  let searched = 0
  const listingOrCount = f.countOnly || f.countMatches || f.filesOnly || f.filesWithoutMatch
  const records = f.json === true
  const totals = new Totals()
  const started = performance.now()
  const say = speaker(f, notes, warnings, io)
  try {
    for await (const h of found) {
      say()
      searched += 1
      before = selected
      const walked = h.spec === null
      lone = lone && !walked
      const name = printedPath(h.shown, f)
      const label = !f.noFilename && (walked || multi || f.withFilename || f.vimgrep) ? name : null
      const tally: Tally = { selected: false }
      const chunks: Uint8Array[] = []
      let filePrinted = false
      let damaged = false
      const faults: GzipDataError[] = []
      const began = performance.now()
      try {
        const opened =
          h.spec === null && h.resolver !== null
            ? h.resolver.read(h.logical ?? h.virtual)
            : stream(h.spec ?? toPathspec(h.virtual))
        const fromStdin = h.spec !== null && isStdin(h.spec)
        let origin: Origin = fromStdin ? stdin : h.mapped === true ? 'mapped' : 'file'
        let source = opened
        let size = fromStdin || h.stat === null ? null : h.stat.size
        const pre = f.pre ?? null
        if (
          pre !== null &&
          !fromStdin &&
          preGlobs.verdict(walkCandidate(h.shown, cwd), false) !== Verdict.IGNORE
        ) {
          const [text, refusal] = await preprocessed(
            pre,
            h.shown,
            name,
            await materialize(opened),
            shell,
          )
          if (refusal !== null) {
            warnings.push(refusal)
            continue
          }
          source = ensureStream(text)
          size = text.byteLength
          origin = 'file'
        } else if (f.searchZip === true && !fromStdin) {
          const codec = SEARCH_CODECS.get(h.virtual.slice(h.virtual.lastIndexOf('.') + 1))
          if (codec !== undefined) {
            source = upToDamage(decodeStream(opened, codec), faults)
            size = null
            origin = 'file'
          }
        }
        for await (const c of streamHaystack(
          source,
          pat,
          f,
          name,
          label,
          tally,
          signal,
          named && !walked,
          origin,
          size,
        )) {
          if (!progressive) {
            chunks.push(c)
            continue
          }
          if (!filePrinted) {
            const binary = tally.binary === true
            if (!printed) io.opened = opens(f, binary)
            const before = concat(lead(f, label, printed, binary, pat))
            if (before.length > 0) yield before
            filePrinted = printed = true
          }
          selected ||= tally.selected
          yield c
        }
        const [fault] = faults
        if (fault !== undefined) throw fault
      } catch (err) {
        if (err instanceof GzipDataError) {
          const reason = err.render(name).trimStart().split(`(${name})`).join(name)
          warnings.push(`rg: ${name}: \n${ERROR_RULE}\n${reason}${ERROR_RULE}`)
          damaged = true
          if (deferSummary) chunks.length = 0
        } else if (err instanceof WalkLimitError) {
          if (!stopped.has(err.directory.virtual)) {
            stopped.add(err.directory.virtual)
            if (!err.alreadyReported) warnings.push(`rg: ${err.message}`)
          }
          continue
        } else {
          if (!isFsError(err)) throw err
          // ripgrep reports the failed input and keeps searching the rest.
          warnings.push(openErrorLine(h.shown, err))
          continue
        }
      }
      if (tally.error !== undefined) {
        warnings.push(`rg: ${name}: ${tally.error}`)
        damaged = true
      }
      const elapsed = (performance.now() - began) / 1000
      selected ||= tally.selected
      skipped ||= tally.skipped === true
      if (records) {
        if (chunks.length > 0) {
          const begin = formatOutput(pat, { kind: 'begin', name: byteView(name) })
          const sent = begin.length + chunks.reduce((sum, c) => sum + c.length, 0)
          yield begin
          for (const chunk of chunks) yield chunk
          if (!damaged) {
            totals.add(tally, sent, elapsed)
            yield formatOutput(pat, {
              kind: 'end',
              name: byteView(name),
              nul: tally.nul ?? null,
              selected: tally.selected,
              matches: tally.matches ?? 0,
              matched_lines: tally.matchedLines ?? 0,
              searched: tally.searched ?? 0,
              printed: sent,
              elapsed,
            })
          }
        } else if (f.quiet && !damaged) {
          totals.add(tally, 0, elapsed)
        }
      } else if (chunks.length > 0) {
        const binary = tally.binary === true
        if (!printed) {
          io.opened = opens(f, binary)
          io.damaged = damaged
        }
        const [gap, heading] = lead(f, label, printed, binary, pat)
        // -c and -l counts and names are not what --stats counts, nor a
        // separator the parallel searcher writes.
        const sent =
          heading.length +
          (runsParallel(f) ? 0 : gap.length) +
          (listingOrCount ? 0 : chunks.reduce((sum, c) => sum + c.length, 0))
        if (gap.length + heading.length > 0) yield concat([gap, heading])
        for (const chunk of chunks) yield chunk
        printed = true
        if (!damaged) totals.add(tally, sent, elapsed)
      } else if (!damaged) {
        totals.add(tally, 0, elapsed)
      }
      // --stats and --json count every file, -q or not (14.1.1).
      if (tally.selected && stopsAtMatch(f)) break
    }
    if (implicit && searched === 0 && holdsFiles !== undefined) implicit = !(await holdsFiles())
    before = selected
    // The totals come after all there is to say.
    say()
    if (implicit && searched === 0 && !f.noMessages) io.addStderr(formatRecords([NOTHING_SEARCHED]))
    io.footed = records || f.stats === true
    const total = (performance.now() - started) / 1000
    if (records) yield formatOutput(pat, { kind: 'summary', totals: totalsConfig(totals), total })
    else if (f.stats === true) {
      // ripgrep's parallel searcher sets its totals off as it does a file's
      // output; one thread, as for a lone file, does not.
      const apart = printed && runsParallel(f) && !lone
      yield concat([
        encodeText(apart ? betweenFiles(f) : ''),
        formatOutput(pat, { kind: 'stats', totals: totalsConfig(totals), total }),
      ])
    }
  } catch (err) {
    if (!(err instanceof PipeClosed)) throw err
    // ripgrep stops at the write a closed pipe refuses. One thread counts the
    // file it was writing for nothing; the parallel searcher has counted a
    // file's match before it prints it (14.1.1).
    cut = !(runsParallel(f) && !lone)
  } finally {
    // ripgrep's status under --files-without-match follows the listing, not
    // the matching: 0 when a file was listed, 1 when every file matched
    // (14.1.1; GNU grep keeps the match status). A walked binary file it
    // skipped counts as one without a match, though no listing names it.
    if (f.filesWithoutMatch && !f.quiet) selected = before = printed || skipped
    const failed = warnings.length > 0 || stopped.size > 0
    let code = exitCodeFor(cut ? before : selected, failed, f.quiet)
    let limitCode = exitCodeFor(selected, failed, f.quiet)
    say()
    // An error whatever --no-messages says, which only silences it.
    if (implicit && searched === 0) code = limitCode = 2
    io.searchedFiles = searched > 0 || holdsFiles !== undefined
    io.exitCode = code
    io.limitExitCode = limitCode
  }
}

// The flags with -H added, unless -I is the line's last word on it.
export function labelFlags(bag: Readonly<Record<string, FlagValue>>): Record<string, FlagValue> {
  const flags = flagBag(bag)
  if (filenameFlag(new FlagView(bag, specOf('rg'))) !== 'no_filename') flags.with_filename = true
  return flags
}

/**
 * An rg line reads below every path it names, and walks into the mounts
 * below them unless it lists its types (`--type-list`, which reads no path)
 * or keeps to one filesystem. Mirrors Python's `facts`.
 */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  const walks = !(
    runMode(fl) === 'type_list' ||
    last(fl, 'one_file_system', 'no_one_file_system') === 'one_file_system'
  )
  return new LineFacts({
    walks,
    walksLinks: walks && last(fl, 'follow', 'no_follow') === 'follow',
    readsSubtree: true,
  })
}
