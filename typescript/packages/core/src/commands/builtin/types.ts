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

import type { RowActionKind } from '../../core/generic/types.ts'
import type { PathSpec, FileStat } from '../../types.ts'
import type { IgnoreSources } from './rg_glob.ts'

/** One `-exec`, `-execdir`, `-ok` or `-okdir` action: the words between
 * the action and its terminator, `{}`
 * still in place, and whether it is `{} +` (one run over every match)
 * rather than `;` (one run per match). */
export interface ExecAction {
  readonly kind: 'exec'
  readonly argv: readonly string[]
  readonly batch: boolean
  // -execdir: the command runs in the match's directory and `{}` is `./`
  // and the match's name.
  readonly inDir?: boolean
  // -ok and -okdir: find asks on stderr before each run and runs it only
  // on an answer starting `y` or `Y`, with no standard input of its own.
  readonly ask?: boolean
}

/** One of find's row actions, in the position it was written. `file` is
 * `-fprint` and `-fprint0`'s file as typed, absent for a row printed to
 * the output. */
export interface RowAction {
  readonly kind: RowActionKind
  readonly file?: string | null
}

/** A run of `-printf` output that is the same for every row, its escapes
 * already expanded. */
export interface PrintfLiteral {
  readonly lit: string
}

/** A `%` directive a row renders: `%p`, `%s`, `%y` and so on. */
export interface PrintfDirective {
  readonly dir: string
}

/** A `%T` directive: the row's modification time in one field. */
export interface PrintfTime {
  readonly time: string
}

export type PrintfPart = PrintfLiteral | PrintfDirective | PrintfTime

/** One `-printf` action: each row it reaches, rendered through a format
 * compiled once by mirage-rs. `format` is the format as typed, `parts` its
 * literal runs and directives, and `stat` whether a directive reads the
 * row's stat. */
export interface PrintfAction {
  readonly kind: 'printf'
  readonly format: string
  readonly parts: readonly PrintfPart[]
  readonly stat: boolean
  // -fprintf's file as typed, absent for a row printed to the output.
  readonly file?: string | null
}

export type FindAction = ExecAction | RowAction | PrintfAction

/**
 * The regex dialect a search pattern is written in. One translator per
 * dialect turns it into host source: `BASIC` and `EXTENDED` are glibc's
 * (grep's default and -E) and `PERL` is PCRE2's (grep -P, rg -P). The value
 * is also the spelling a pushed-down search carries. Mirrors `RegexSyntax` in
 * `types.py`.
 */
export enum RegexSyntax {
  BASIC = 'basic',
  EXTENDED = 'extended',
  PERL = 'perl',
}

/**
 * What grep or rg asks a mount's search, read off the line once: plain texts,
 * one held by every match; whether each is needed only as a whole word;
 * whether the match folds case; whether the output shows matching lines and
 * nothing positional, so a file's matching lines can stand in for it; and
 * whether the walk searches binary files as text (-a, rg's --text, --binary
 * or -z), so no search stands in for it. Mirrors Python's `SearchTerms`.
 */
export interface SearchTerms {
  readonly texts: readonly string[]
  readonly wholeWord: boolean
  readonly ignoreCase: boolean
  readonly lineOutput: boolean
  readonly readsBinary: boolean
}

export interface GrepFlags {
  filters: WalkFilters
  binaryMode: string
  recursive: boolean
  ignoreCase: boolean
  invert: boolean
  lineNumbers: boolean
  byteOffsets: boolean
  countOnly: boolean
  filesOnly: boolean
  filesWithoutMatch: boolean
  wholeWord: boolean
  lineRegexp: boolean
  fixedString: boolean
  syntax: RegexSyntax
  onlyMatching: boolean
  maxCount: number | null
  quiet: boolean
  noMessages: boolean
  withFilename: boolean
  noFilename: boolean
  afterContext: number | null
  beforeContext: number | null
  skipDirectories?: boolean
  skipDevices?: boolean
  nullData?: boolean
  null?: boolean
  initialTab?: boolean
  groupSeparator?: string | null
  label?: string
  dereference?: boolean
}

/** The folders below an operand, listed from a search index's pages. */
export interface FolderListing {
  /** A folder's entries, as the pages reach them. */
  children(folder: string): AsyncIterable<string>
  /** The names in a folder up to `last` that the page at hand knows, before its first entry. */
  namesUpTo(folder: string, last: string): Promise<readonly string[]>
}

/** Its mount refused the search or its index failed: report `message` and go on. */
export interface FolderRefused {
  readonly kind: 'refused'
  readonly message: string
}

/** Only an index may search it, by its mount's walk limit, and none did. */
export interface FolderOverLimit {
  readonly kind: 'overLimit'
}

/** Walk it, as a search index's pages list it, or with `readdir` where `listing` is null. */
export interface FolderWalk {
  readonly kind: 'walk'
  readonly listing: FolderListing | null
}

/** What a walk does with a folder operand. */
export type FolderSearch = FolderRefused | FolderOverLimit | FolderWalk

/** Takes a walk into a folder operand, leaves the one before and answers what to do there. */
export type EnterFolder = (folder: string) => Promise<FolderSearch>

/** One --include/--exclude rule: a basename glob and its verdict. */
export interface FileGlob {
  glob: string
  admit: boolean
}

/**
 * GNU's file-selection flags, threaded as one value.
 *
 * `fileGlobs` holds the --include/--exclude rules in command-line
 * order (the order decides ties, see `fileAdmitted`), and `excludeDir`
 * prunes directories from the -r walk. The empty value admits
 * everything, which is what every caller without the flags passes.
 */
export interface WalkFilters {
  fileGlobs: readonly FileGlob[]
  excludeDir: readonly string[]
}

/** What a walk may do with the files it has yet to read. Mirrors Python's `NextReads`. */
export interface NextReads {
  /** Whether the command still wants files read ahead. */
  readonly open: () => boolean
  /**
   * Name a file the walk reads next. False when it is not read ahead: the
   * search has its bytes, or its answer.
   */
  readonly name: (path: PathSpec, stat: FileStat | null) => boolean
  /** The command is at the next of the files named, and past the one before. */
  readonly reached: () => void
  /** Whether the walk may go on: not past a file that a limit may stop it at. */
  readonly room: () => boolean
  /**
   * Take a step of the walk, whose calls to the mount `ended` cancels. Python
   * cancels the walk's task. A promise has no cancel, so here each call needs
   * the signal, and `tests/sim/held_calls.test.ts` holds each one to check it.
   */
  readonly step: <R>(step: () => Promise<R>) => Promise<R>
  /** The command has ended, and what the walk still asks the mount for is refused. */
  readonly ended: () => void
}

/** The --type-clear and --type-add values in line order. */
export type TypeChange = readonly ['clear' | 'add', string]
/** The -t and -T names in line order, each with whether it negates (-T). */
export type TypeSelection = readonly [string, boolean]

/**
 * Normalized rg options, mirrored by Python's RgFlags.
 *
 * parseFlags resolves mutually overriding options in command-line order.
 * maxDepth counts children at depth 1. null terminates filenames;
 * nullData selects NUL-delimited records. typeChanges preserves add/clear
 * order; typeSelections pairs each type name with an exclusion bit.
 */
export interface RgFlags {
  ignoreCase: boolean
  smartCase: boolean
  invert: boolean
  wholeWord: boolean
  lineRegexp: boolean
  fixedString: boolean
  lineNumbers: boolean
  column: boolean
  vimgrep: boolean
  byteOffsets: boolean
  onlyMatching: boolean
  replace: string | null
  trim: boolean
  maxColumns: number | null
  maxColumnsPreview: boolean
  null: boolean
  nullData: boolean
  crlf?: boolean
  multiline?: boolean
  multilineDotall?: boolean
  stats?: boolean
  json?: boolean
  searchZip?: boolean
  pre?: string | null
  preGlobs?: readonly string[]
  pathSeparator: string | null
  quiet: boolean
  countOnly: boolean
  countMatches: boolean
  includeZero: boolean
  filesOnly: boolean
  filesWithoutMatch: boolean
  listFiles: boolean
  typeList: boolean
  withFilename: boolean
  noFilename: boolean
  heading: boolean
  passthru: boolean
  maxCount: number | null
  stopOnNonmatch: boolean
  contextAfter: number
  contextBefore: number
  contextSeparator: string | null
  fieldMatchSeparator: string
  fieldContextSeparator: string
  globs: readonly string[]
  iglobs: readonly string[]
  globCaseInsensitive: boolean
  typeChanges: readonly TypeChange[]
  typeSelections: readonly TypeSelection[]
  hidden: boolean
  // The ignore files the walk reads, after --no-ignore and its kin.
  ignoreSources: IgnoreSources
  maxDepth: number | null
  maxFilesize: number | null
  follow: boolean
  oneFileSystem: boolean
  binary: boolean
  sort: string | null
  sortReverse: boolean
  noMessages: boolean
  // Silences what the ignore files say about themselves.
  noIgnoreMessages?: boolean
  // The regex engine: `default` (ripgrep's own), `pcre2` or `auto`.
  engine: string
  // Unicode mode for either engine, on unless --no-unicode (or its alias
  // --no-pcre2-unicode) was given last.
  unicode: boolean
  // -j, null when the line left ripgrep to pick.
  threads: number | null
  // -a, which turns binary detection off; `binary` is -a, --binary or -uuu,
  // which also searches the files a walk would skip as binary.
  text: boolean
  // -E: auto (when unset), none, or the WHATWG name of the encoding a label
  // named.
  encoding?: string
  // ripgrep's compile limits in bytes, null (or unset) for its own.
  regexSizeLimit?: number | null
  dfaSizeLimit?: number | null
  // --mmap or --no-mmap, null (or unset) when the line left ripgrep to pick.
  mmap?: boolean | null
}

export interface Tally {
  selected: boolean
  binary?: boolean
  skipped?: boolean
  matches?: number
  matchedLines?: number
  searched?: number
  nul?: number | null
  // What ended the search early, in ripgrep's words: a -P search that gave up
  // at the backtracking limit.
  error?: string
}
