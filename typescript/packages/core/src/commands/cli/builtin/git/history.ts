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

import git, { Errors } from 'isomorphic-git'
import { RegexError, SearchLimit } from '../../../../rs/errors.ts'
import { byteView, encodeText, utf8Locale } from '../../../../shell/bytes.ts'
import { LineRegex, posixRegex, type PosixRegex } from '../../../../rs/regex.ts'
import { BOUNDARY_MARK, GRAFTED, HEAD, LEFT_MARK, RIGHT_MARK, TEMPLATE_KINDS } from './constants.ts'

import { OPERAND } from '../../../spec/constants.ts'
import type { FlagView } from '../../../spec/flag_view.ts'
import { isoTimestamp } from '../../../../utils/dates.ts'
import {
  AmbiguousArgumentError,
  BadDateError,
  BadRevisionError,
  GitError,
  IncompatibleLogOptionsError,
  InvalidDecorateError,
  LateOptionError,
  NoSuchPathError,
  NoWalkOrderError,
  PatternCompileError,
  PatternLimitError,
  RevisionAndFilenameError,
  UnbornBranchError,
  UnrecognizedArgumentError,
  UnresolvedRevisionError,
  UsageError,
} from './errors.ts'
import {
  type CommitFacts,
  type LogFormat,
  MEDIUM,
  needsDecorations,
  parsePretty,
  type ReflogEntry,
} from './format.ts'
import { entries, shows, type DiffFlags } from './diff_output.ts'
import { HUNK_CONTEXT } from './patch.ts'
import type { Pickaxe } from './pickaxe.ts'
import {
  ALL_REFS,
  BRANCH_PREFIX,
  EXCLUDE_OPTION,
  excludedRef,
  listedRefs,
  loadRefs,
  MAX_SYMREF_DEPTH,
  otherHeads,
  REMOTE_PREFIX,
  resolveSymbolic,
  SYMREF_PREFIX,
  TAG_PREFIX,
} from './refs.ts'
import { commitFacts, configBool, configValues, repoArgs, type Repo } from './repo.ts'
import { fnmatch } from '../../../../utils/fnmatch.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { sha1Hex } from '../../../../utils/hash.ts'
import { loadMailmap, mappedIdentity, useMailmap } from './mailmap.ts'
import { dateClock, parseDateMode } from './dates.ts'
import { MARKER, maybeBool, splitMarked, startPoint } from './util.ts'
import { namedFile, opensMagic, pathBase, pathspecPatterns, wildcard } from './pathspec.ts'
import { exists } from './io.ts'
import { headBranch, NEGATION, resolveCommit, splitRevision } from './revparse.ts'
import type { Context } from '../../../config.ts'
import { type PathPattern, Decoration, type DateMode, type MailmapEntry } from './types.ts'
import { getLogger } from '../../../../utils/log.ts'

const logger = getLogger('mirage.commands.cli.builtin.git.history')

// How many hidden commits a limited walk takes past the point where only
// hidden ones are queued, git's SLOP.
const SLOP = 5
// The diff a walk's pickaxe searches when the caller read no diff options: no
// renames paired and merges not diffed.
const PLUMBING_DIFF: DiffFlags = {
  nameOnly: false,
  nameStatus: false,
  stat: false,
  numstat: false,
  shortstat: false,
  summary: false,
  patch: false,
  noPatch: false,
  check: false,
  terminator: '\n',
  renames: null,
  merge: 'off',
  raw: false,
  abbrev: false,
  functionContext: false,
  forceText: false,
  context: HUNK_CONTEXT,
  quotePathFully: true,
  pathspecs: [],
}
const BASIC_REGEXP = 'basic_regexp'
const EXTENDED_REGEXP = 'extended_regexp'
const FIXED_STRINGS = 'fixed_strings'
const PERL_REGEXP = 'perl_regexp'
// The pattern syntax switches; the last one on the line wins.
const PATTERN_SYNTAXES = [BASIC_REGEXP, EXTENDED_REGEXP, FIXED_STRINGS, PERL_REGEXP]
const COMMAND_LINE_ORIGIN = 'command line'
const HEADER_ORIGIN = 'header'
// The options that stand among a walk's revisions, by the name each is parsed
// under, and the two orders of `--no-walk`.
const PLACED_OPTIONS = [
  'all',
  'branches',
  'tags',
  'remotes',
  'glob',
  'exclude',
  'not',
  'no_walk',
  'do_walk',
]
export const NOT_OPTION = '--not'
export const NO_WALK = '--no-walk'
export const DO_WALK = '--do-walk'
const SORTED = 'sorted'
export const UNSORTED = 'unsorted'
// What `log` and `show` label while the config names no other set.
const LABELLED = [HEAD, 'refs/stash']
const LABELLED_PREFIXES = [BRANCH_PREFIX, REMOTE_PREFIX, TAG_PREFIX]
/** A `--grep`, `--author` or `--committer` pattern, compiled by mirage-rs. */
export type LinePattern = LineRegex | PosixRegex

/** The parsed shape of a `git log` invocation. */
export interface LogFlags {
  /** `--author` patterns, any of which may match. */
  readonly authors: readonly LinePattern[]
  /** `--grep` patterns, any of which may match a line of the message. */
  readonly greps: readonly LinePattern[]
  /** `--all-match`, each of which has to. */
  readonly allMatch: boolean
  /** `--committer` patterns, any of which may match. */
  readonly committers: readonly LinePattern[]
  /** The worktree `.mailmap`, which `%aN`-style placeholders always read. */
  readonly mailmap: readonly MailmapEntry[]
  /**
   * `log.mailmap` or `--[no-]mailmap`: map the header identities and what
   * `--author` and `--committer` match.
   */
  readonly useMailmap: boolean
  /** `-i`, which folds case for `--grep`, `--author` and `-S` alike. */
  readonly ignoreCase: boolean
  readonly minParents: number | null
  readonly maxParents: number | null
  readonly firstParent: boolean
  readonly date: DateMode
  /**
   * How commits are labelled with their refs; parseFlags leaves it off, and
   * `decorationFor` settles it once the repository's config can be read.
   */
  readonly decorate: Decoration
  /** `-n`/`--max-count`, how many commits to print; null when unlimited. */
  readonly maxCount: number | null
  /** `--skip`, how many commits to pass by before that. */
  readonly skip: number
  /** `--oneline`, one abbreviated row per commit. */
  readonly oneline: boolean
  /** `--reverse`, oldest first. */
  readonly reverse: boolean
  /** `-S` or `-G`, null for neither. */
  readonly pickaxe: Pickaxe | null
  /** `--since` as an epoch second. */
  readonly since: number | null
  /** `--until` as an epoch second. */
  readonly until: number | null
  /**
   * How each commit renders; medium unless `--oneline` or
   * `--pretty`/`--format` said otherwise.
   */
  readonly pretty: LogFormat
  /**
   * Print abbreviated ids, which `--abbrev-commit` asks for, `--oneline` implies
   * and `--pretty=oneline` alone does not.
   */
  readonly abbrevCommit: boolean
  /** `--graph`, draw the history beside the commits. */
  readonly graph: boolean
  /**
   * The walk order: newest first (`default`), `topo` (`--topo-order`, which
   * `--graph` implies) or `date` (`--date-order`).
   */
  readonly order: 'default' | 'topo' | 'date'
  /** `--boundary`, print the commits the walk stops at after the ones it shows. */
  readonly boundary: boolean
  /** `--left-right`, print each commit's mark. */
  readonly leftRight: boolean
  /** The mark of the one side `--left-only` or `--right-only` shows, null for both. */
  readonly side: string | null
  /** The pathspecs the history is limited to, none for the whole tree. */
  readonly pathspecs: readonly PathPattern[]
  /** The line's abort, which a long `--grep`, `--author` or `--committer` search stops at. */
  readonly signal?: AbortSignal
  /**
   * Whether `-m` or a `--diff-merges` asks for merges' diffs against their
   * parents, though a later option takes the format back. Only then does a path
   * walk keep merges' whole history; the first-parent diff `--first-parent`
   * implies leaves it simplified (git 2.47.3 and 2.50.1).
   */
  readonly mergeDiffs: boolean
}

/** Where a walk starts and stops. */
export interface WalkEnds {
  /**
   * The commits the line names, in its order, what a range hides before what it
   * shows.
   */
  readonly tips: readonly CommitFacts[]
  /**
   * The ids of the ones whose whole history is left out, the `A` of `A..B`; the
   * rest are walked from.
   */
  readonly hidden: ReadonlySet<string>
  /** The ids of the `A` of each `A...B`. */
  readonly left: ReadonlySet<string>
  /**
   * `--no-walk`: show the tips alone, newest first (`sorted`) or as typed
   * (`unsorted`); null to walk.
   */
  readonly noWalk: string | null
}

/** One commit of a walk: drawn by `--graph` always, printed unless `-S` passed it by. */
export interface WalkStep {
  readonly commit: CommitFacts
  readonly shown: boolean
}

/** The commits a log walks, in order, and the ones a graph may draw an edge to. */
export interface Walk {
  readonly steps: readonly WalkStep[]
  /**
   * Every commit in the walk that no filter leaves out, which is what makes
   * it a parent `--graph` draws a line to. Filled only for an ordered walk.
   */
  readonly interesting: ReadonlySet<string>
  /** The `--boundary` commits, in the order they print after the walk. */
  readonly boundary: readonly CommitFacts[]
  /**
   * The parents a path-limited walk prints each of its commits with: under
   * `--graph` the nearest shown commits along the history it kept, otherwise
   * the ones it followed; empty when the walk is not limited.
   */
  readonly parents: ReadonlyMap<string, readonly string[]>
  /**
   * What `%m` prints for a commit on the left side of an `A...B` and for a
   * boundary one; every other commit is on the right.
   */
  readonly marks: ReadonlyMap<string, string>
  /**
   * The commits on the left side, boundary ones too, which `--count` tells from
   * the rest.
   */
  readonly left: ReadonlySet<string>
}

/**
 * Read a date flag as an epoch second, refusing what it cannot read.
 *
 * Accepts an ISO-8601 date or a bare epoch second. git accepts far more
 * (`2 weeks ago`, `yesterday`); anything else is refused here rather than
 * silently ignored, which would quietly widen the window. An empty value is
 * now, as git reads a date that says nothing (git 2.47: `--since=` lists no
 * past commit).
 */
function timestamp(value: string | null, flag: string, now: number): number | null {
  if (value === null) return null
  if (value === '') return now
  const parsed = isoTimestamp(value)
  if (parsed !== null) return parsed
  const asNumber = Number(value)
  if (value.trim() !== '' && Number.isFinite(asNumber)) return asNumber
  throw new BadDateError(flag, value)
}

/**
 * One end of the date window, from the last of its two spellings: `--after`
 * and `--since` (`--before` and `--until`) set one limit, and each occurrence
 * overwrites it, so the one typed last wins. Mirrors Python's `_window_end`.
 */
function windowEnd(
  fl: FlagView,
  names: readonly [string, string],
  flag: string,
  now: number,
): number | null {
  const last = fl.typedOrder(...names).at(-1)
  return timestamp(last === undefined ? null : (fl.asStr(last) ?? null), flag, now)
}

/**
 * Read display formats in command-line order, validating every occurrence.
 * --oneline sets the format; its abbreviation side effect is read separately.
 * Bare --pretty resets to medium, while bare --format is always an error
 * (Git 2.50.1).
 */
export function prettyFormat(fl: FlagView): LogFormat {
  let pretty: LogFormat = MEDIUM
  for (const [key, raw] of fl.occurrences('oneline', 'pretty', 'format')) {
    if (key === 'oneline') {
      if (raw === true) pretty = { kind: 'oneline', template: null }
    } else if (typeof raw === 'string') {
      pretty = parsePretty(raw, fl.raw('date') !== undefined)
    } else if (raw === true) {
      if (key === 'format') throw new UnrecognizedArgumentError('--format')
      pretty = MEDIUM
    }
  }
  return pretty
}

/**
 * One `--grep`, `--author` or `--committer` pattern, compiled.
 *
 * Every syntax uses mirage-rs. Basic and extended expressions keep regcomp's
 * dialect; fixed strings and Perl patterns use its line matcher. A refusal
 * names the pattern's origin as git does.
 */
function pattern(
  value: string,
  syntax: string,
  ignoreCase: boolean,
  origin: string,
  utf8: boolean,
): LinePattern {
  try {
    if (syntax === PERL_REGEXP || syntax === FIXED_STRINGS) {
      return new LineRegex(
        [byteView(value, utf8)],
        syntax === PERL_REGEXP ? 'perl' : 'fixed',
        ignoreCase,
        utf8,
        false,
        false,
        true,
      )
    }
    return posixRegex(byteView(value, utf8), syntax === EXTENDED_REGEXP, 'posix', ignoreCase, utf8)
  } catch (err) {
    if (err instanceof RegexError) throw new PatternCompileError(origin, value, err.message)
    throw err
  }
}

/**
 * Whether a `--grep`, `--author` or `--committer` pattern matches `text`. A -P
 * search that gives up at PCRE2's match limit is git's fatal, in its words.
 */
async function hits(pattern: LinePattern, text: string, signal?: AbortSignal): Promise<boolean> {
  const view = byteView(text, pattern.utf8)
  if (!(pattern instanceof LineRegex)) return (await pattern.search(view, 0, signal)) !== null
  try {
    return await pattern.matches(view, signal)
  } catch (err) {
    if (err instanceof SearchLimit) throw new PatternLimitError()
    throw err
  }
}

/**
 * A `-G` or `--pickaxe-regex` pattern, compiled as git's diffcore-pickaxe
 * compiles it: POSIX extended whatever -E, -F or -P say, `-i` folding case,
 * and matched one line at a time (REG_NEWLINE). Linux regcomp keeps dot off
 * NUL, unlike Darwin.
 */
function pickaxePattern(value: string, ignoreCase: boolean, utf8: boolean): PosixRegex {
  try {
    return posixRegex(byteView(value, utf8), true, 'posix', ignoreCase, utf8, true)
  } catch (err) {
    if (err instanceof RegexError) throw new GitError(`invalid regex: ${err.message}`)
    throw err
  }
}

export function parseFlags(
  fl: FlagView,
  env: Readonly<Record<string, string>> | null = null,
  signal?: AbortSignal,
): LogFlags {
  const oneline = fl.asBool('oneline')
  let short = false
  for (const [name] of fl.occurrences('abbrev_commit', 'no_abbrev_commit', 'oneline'))
    short = name !== 'no_abbrev_commit'
  const pretty = prettyFormat(fl)
  const leftOnly = fl.asBool('left_only')
  const rightOnly = fl.asBool('right_only')
  if (leftOnly && rightOnly) {
    // git stops at the second of the two and names it first.
    throw fl.occurrences('left_only', 'right_only')[0]?.[0] === 'left_only'
      ? new IncompatibleLogOptionsError('--right-only', '--left-only')
      : new IncompatibleLogOptionsError('--left-only', '--right-only/--cherry')
  }
  const graph = fl.asBool('graph')
  if (graph && fl.asBool('reverse')) throw new IncompatibleLogOptionsError('--graph', '--reverse')
  let order: LogFlags['order'] = graph ? 'topo' : 'default'
  for (const name of fl.typedOrder('topo_order', 'date_order')) {
    if (fl.asBool(name)) order = name === 'topo_order' ? 'topo' : 'date'
  }
  const ignoreCase = fl.asBool('regexp_ignore_case')
  const utf8 = utf8Locale(env ?? undefined)
  let syntax = BASIC_REGEXP
  for (const [key] of fl.occurrences(...PATTERN_SYNTAXES)) syntax = key
  const committers = fl
    .asList('committer')
    .map((value) => pattern(value, syntax, ignoreCase, HEADER_ORIGIN, utf8))
  const authors = fl
    .asList('author')
    .map((value) => pattern(value, syntax, ignoreCase, HEADER_ORIGIN, utf8))
  const greps = fl
    .asList('grep')
    .flatMap((values) =>
      values
        .split('\n')
        .map((value) => pattern(value, syntax, ignoreCase, COMMAND_LINE_ORIGIN, utf8)),
    )
  const search = fl.asStr('S') ?? null
  const changed = fl.asStr('G') ?? null
  for (const [option, value] of [
    ['-S', search],
    ['-G', changed],
  ] as const) {
    if (value === '') throw new UsageError('', `error: ${option} requires a non-empty argument\n`)
  }
  if (search !== null && changed !== null) {
    throw new IncompatibleLogOptionsError('-G', '-S', '--find-object')
  }
  let pickaxe: Pickaxe | null = null
  if (search !== null || changed !== null) {
    pickaxe = {
      needle:
        search !== null && fl.asBool('pickaxe_regex')
          ? pickaxePattern(search, ignoreCase, utf8)
          : search,
      changed: changed === null ? null : pickaxePattern(changed, ignoreCase, utf8),
      ignoreCase,
      forceText: fl.asBool('text'),
      every: fl.asBool('pickaxe_all'),
      ...(signal === undefined ? {} : { signal }),
    }
  }
  const maxCount = fl.asInt('max_count') ?? null
  const clock = dateClock(env)
  return {
    authors,
    committers,
    mailmap: [],
    useMailmap: true,
    greps,
    allMatch: fl.asBool('all_match'),
    ignoreCase,
    date: parseDateMode(fl.asStr('date', 'default'), clock),
    decorate: Decoration.NONE,
    // git reads a negative count as no limit at all.
    maxCount: maxCount !== null && maxCount < 0 ? null : maxCount,
    skip: fl.asInt('skip', 0),
    minParents: fl.asBool('merges') ? 2 : (fl.asInt('min_parents') ?? null),
    maxParents: fl.asBool('no_merges') ? 1 : (fl.asInt('max_parents') ?? null),
    firstParent: fl.asBool('first_parent'),
    oneline,
    reverse: fl.asBool('reverse'),
    pickaxe,
    since: windowEnd(fl, ['after', 'since'], '--since', clock.now),
    until: windowEnd(fl, ['before', 'until'], '--until', clock.now),
    pretty,
    abbrevCommit: short,
    graph,
    order,
    boundary: fl.asBool('boundary'),
    leftRight: fl.asBool('left_right'),
    side: leftOnly ? LEFT_MARK : rightOnly ? RIGHT_MARK : null,
    mergeDiffs:
      fl.asBool('m') ||
      fl.occurrences('diff_merges').some(([, value]) => PARENT_DIFFS.has(String(value))),
    pathspecs: [],
    ...(signal === undefined ? {} : { signal }),
  }
}

// The options a walk reads only with a value joined on (`--x=value`); of these
// `log` and its kin take `--glob` and `--exclude` either way.
const JOINED_OPTIONS = ['max_parents', 'min_parents', 'glob', 'exclude']

/**
 * The first of `JOINED_OPTIONS` a line gives no value, which makes it one the walk
 * does not have; null for none. git reads the word after it as an operand, and says
 * so of the option last (git 2.50.1).
 */
export function bareOption(fl: FlagView): string | null {
  const bare = fl.occurrences(...JOINED_OPTIONS).find(([, value]) => value === true)
  return bare === undefined ? null : `--${bare[0].replaceAll('_', '-')}`
}

// The `--diff-merges` values that diff a merge against its parents, one by one
// or the first alone.
const PARENT_DIFFS = new Set(['on', '1', 'm', 'separate', 'first-parent'])

/** The first option typed after a line's first path, null for none. */
function lateOption(argv: readonly string[], paths: readonly string[]): string | null {
  const first = paths.length ? argv.indexOf(paths[0] ?? '') : -1
  const tail = argv.slice(argv.length - paths.length)
  if (first === -1 || paths.every((path, at) => path === tail[at])) return null
  return argv.slice(first + 1).find((word) => word.startsWith('-')) ?? null
}

/**
 * A walk's revisions, each option of `PLACED_OPTIONS` where it was typed among
 * them, and the patterns of the paths the walk is limited to; see `operands`. A
 * count stands there as `--do-walk`, which it also is but for `shortlog`
 * (git 2.50.1).
 *
 * @param ctx the line's context, carrying its argv
 * @param fl the verb's flags, for `-C`
 * @param repo the opened repository
 * @param texts the operands
 * @param permuted whether options may follow the paths, as `shortlog` takes its
 *   own
 * @throws LateOptionError an option follows a path
 */
export async function walkOperands(
  ctx: Context,
  fl: FlagView,
  repo: Repo,
  texts: readonly string[],
  permuted = false,
): Promise<[string[], PathPattern[]]> {
  const argv = ctx.argv ?? []
  const start = startPoint(fl).virtual
  const [leading, marked] = splitMarked(texts, argv)
  const dashed = argv.includes(MARKER)
  const present = dashed ? new Set<string>() : await presentOperands(repo, start, leading)
  const inside = repo.location.prefix !== null
  const [words, paths] = await operands(repo, leading, dashed, present, inside)
  const late = permuted ? null : lateOption(argv, paths)
  if (late !== null) throw new LateOptionError(late)
  const count = permuted ? [] : ['max_count']
  const typed = fl.occurrences(OPERAND, ...PLACED_OPTIONS, ...count)
  for (const [at, [name, value]] of typed.entries()) {
    if (name === OPERAND || value === false) continue
    const option = `--${name.replaceAll('_', '-')}`
    const word = value === true ? option : `${option}=${String(value)}`
    words.splice(at, 0, name === 'max_count' ? DO_WALK : word)
  }
  const base = pathBase(repo.location)
  return [words, pathspecPatterns(repo.location, base, [...paths, ...marked])]
}

/**
 * Whether a walk's words ask for any commit, rather than leave it at HEAD: a
 * revision does, and an option that lists refs, though it finds none.
 *
 * @param words the words, as `walkOperands` gives them
 */
export function namesRevisions(words: readonly string[]): boolean {
  const modes = [NOT_OPTION, NO_WALK, DO_WALK, EXCLUDE_OPTION]
  return words.some((word) => !modes.includes(word.split('=', 1)[0] ?? ''))
}

/**
 * The commit a walk starts from when its line names none.
 *
 * @throws UnbornBranchError the branch HEAD is on has no commit
 */
async function headCommit(repo: Repo): Promise<CommitFacts> {
  try {
    return await commitFacts(repo, await resolveCommit(repo, HEAD))
  } catch (err) {
    if (!(err instanceof AmbiguousArgumentError)) throw err
    const refs = await loadRefs(repo.vfs, repo.location.gitdir, repo.location.commondir)
    const branch = headBranch(refs)
    throw branch === null ? err : new UnbornBranchError(branch)
  }
}

/**
 * Where a walk's words start it and stop it, HEAD when they name nothing.
 *
 * The tips are in the order typed, since commits of the same second print in
 * the order the walk was given them. `--not` swaps what the words after it show
 * and hide until the next one, `--exclude` speaks to the next option that lists
 * refs, and anything hidden makes the line a walk again, as `--do-walk` does
 * (git 2.50.1).
 *
 * @param repo the opened repository
 * @param words the words, as `walkOperands` gives them
 * @param noWalk what the verb does without `--no-walk`
 * @throws NoWalkOrderError `--no-walk` names no order there is
 * @throws UnbornBranchError the line leaves it at HEAD, which has no commit
 */
export async function walkEnds(
  repo: Repo,
  words: readonly string[],
  noWalk: string | null = null,
): Promise<WalkEnds> {
  // HEAD stands for itself, whatever `--not` says.
  const tips = namesRevisions(words) ? [] : [await headCommit(repo)]
  const hidden = new Set<string>()
  const left = new Set<string>()
  let excludes: string[] = []
  let negated = false
  for (const word of words) {
    const equals = word.indexOf('=')
    const name = equals === -1 ? word : word.slice(0, equals)
    if (word === NOT_OPTION) {
      negated = !negated
      continue
    }
    if (word === DO_WALK) {
      noWalk = null
      continue
    }
    if (name === NO_WALK) {
      noWalk = equals === -1 ? SORTED : word.slice(equals + 1)
      if (noWalk !== SORTED && noWalk !== UNSORTED) throw new NoWalkOrderError(noWalk)
      continue
    }
    if (name === EXCLUDE_OPTION) {
      excludes.push(word.slice(equals + 1))
      continue
    }
    const listing = word.startsWith('--')
    const [shown, kept, lefts]: [CommitFacts[], CommitFacts[], CommitFacts[]] = listing
      ? [await refCommits(repo, word, excludes), [], []]
      : await splitRevision(repo, word)
    if (listing) excludes = []
    for (const commit of [...kept, ...shown]) tips.push(commit)
    const excluded = negated ? shown : kept
    // Hiding a tree or a blob hides no commit, and still walks.
    if (excluded.length || (!listing && word.startsWith(NEGATION) !== negated)) noWalk = null
    for (const commit of excluded) hidden.add(commit.oid)
    for (const commit of lefts) left.add(commit.oid)
  }
  return { tips, hidden, left, noWalk }
}

/**
 * The operands that name something in the working tree, as git looks before it
 * reads an operand as a path.
 */
async function presentOperands(
  repo: Repo,
  start: string,
  texts: readonly string[],
): Promise<Set<string>> {
  const found = new Set<string>()
  for (const text of texts) {
    if (text && (await exists(repo.vfs, namedFile(repo.location, start, text)))) found.add(text)
  }
  return found
}

/**
 * Resolve revisions a line resolves twice, dropping the warnings that gives
 * this time.
 *
 * @param repo the opened repository
 * @param resolve what resolves them
 */
export async function unwarned<T>(repo: Repo, resolve: () => Promise<T>): Promise<T> {
  const kept = repo.ambiguous?.length ?? 0
  try {
    return await resolve()
  } finally {
    repo.ambiguous?.splice(kept)
  }
}

/**
 * Split the operands before any `--` into revisions and paths.
 *
 * With `--` on the line they are all revisions, and one that resolves to nothing
 * is a bad revision. Without it each is a revision while it resolves as one,
 * whatever the object, and one that also names a file is refused as ambiguous,
 * though only in the work tree; the first that does not resolve starts the paths,
 * which then have to name something in the working tree, as every later operand
 * does, unless it is a wildcard pattern (git 2.47.3).
 *
 * @param inside whether the line runs in the work tree
 */
async function operands(
  repo: Repo,
  leading: readonly string[],
  dashed: boolean,
  present: ReadonlySet<string>,
  inside: boolean,
): Promise<[string[], string[]]> {
  for (const [index, text] of leading.entries()) {
    try {
      // The warnings resolving it gives are left to the walk, which resolves it
      // again.
      await unwarned(repo, () => splitRevision(repo, text))
    } catch (err) {
      if (!(err instanceof UnresolvedRevisionError)) throw err
      if (dashed) throw new BadRevisionError(text)
      if (!present.has(text) && !wildcard(text)) {
        throw opensMagic(text) ? new AmbiguousArgumentError(text) : err
      }
      for (const later of leading.slice(index + 1)) {
        if (!present.has(later) && !wildcard(later)) throw new NoSuchPathError(later)
      }
      return [leading.slice(0, index), leading.slice(index)]
    }
    if (inside && present.has(text)) throw new RevisionAndFilenameError(text)
  }
  return [[...leading], []]
}

/** Whether an isomorphic-git error means "not that object type". */
function isWrongType(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && (err as { code?: string }).code === 'ObjectTypeError'
  )
}

/** Follow tag objects down to the commit a ref ultimately names. */
export async function peelToCommit(repo: Repo, oid: string): Promise<CommitFacts | null> {
  let cursor = oid
  for (;;) {
    try {
      const { tag } = await git.readTag({ ...repoArgs(repo), oid: cursor })
      cursor = tag.object
    } catch (err) {
      // Not a tag object: read it as a commit instead.
      if (isWrongType(err)) break
      throw err
    }
  }
  try {
    return await commitFacts(repo, cursor)
  } catch (err) {
    // A ref may name a tree or blob, which no log walks from.
    if (isWrongType(err)) return null
    throw err
  }
}

/** A ref table with every chain of symrefs resolved to the id it ends at. */
export async function resolvedRefs(repo: Repo): Promise<Map<string, string>> {
  const refs = await loadRefs(repo.vfs, repo.location.gitdir, repo.location.commondir)
  const out = new Map<string, string>()
  for (const [name, value] of refs) {
    let target: string | undefined = value
    for (let hop = 1; hop < MAX_SYMREF_DEPTH && target?.startsWith(SYMREF_PREFIX); hop++)
      target = refs.get(target.slice(SYMREF_PREFIX.length).trim())
    // A symref to an unborn branch names nothing yet.
    if (target !== undefined && !target.startsWith(SYMREF_PREFIX)) out.set(name, target)
  }
  return out
}

/**
 * What the refs an option lists point at, in name order: each ref as the option
 * spells it, its full name and the id. `--all` goes on to HEAD, then to the HEADs
 * of the repository's other checkouts (git 2.50.1).
 *
 * @param repo repository whose refs to enumerate
 * @param word the option as typed
 * @param excludes the `--exclude` patterns before it
 */
export async function listedTips(
  repo: Repo,
  word: string,
  excludes: readonly string[],
): Promise<[string, string, string][]> {
  const refs = await resolvedRefs(repo)
  const names = [...refs.keys()].sort(compareCodePoints)
  const chosen = [...(listedRefs(names, word, excludes) ?? [])]
  const every = word === ALL_REFS
  if (every && !excludedRef(HEAD, excludes)) chosen.push([HEAD, HEAD])
  const tips: [string, string, string][] = []
  for (const [short, name] of chosen) {
    const oid = refs.get(name)
    if (oid !== undefined) tips.push([short, name, oid])
  }
  if (every)
    for (const [name, , oid] of await otherHeads(repo.vfs, repo.location, refs))
      if (!excludedRef(name, excludes)) tips.push([name, name, oid])
  return tips
}

/**
 * Every commit the refs an option lists point at, tags peeled.
 *
 * @param repo repository whose refs to enumerate
 * @param word the option as typed
 * @param excludes the `--exclude` patterns before it
 * @throws GitError a ref names an object the repository lacks
 */
async function refCommits(
  repo: Repo,
  word: string,
  excludes: readonly string[],
): Promise<CommitFacts[]> {
  const commits: CommitFacts[] = []
  for (const [, name, oid] of await listedTips(repo, word, excludes)) {
    try {
      const commit = await peelToCommit(repo, oid)
      if (commit !== null) commits.push(commit)
    } catch (err) {
      if (err instanceof Errors.NotFoundError) throw new GitError(`bad object ${name}`)
      throw err
    }
  }
  return commits
}

/**
 * The decoration style a value names: a boolean word or number, `short`, `full`
 * or `auto`, which decorates only a terminal and so never here; null for
 * anything else.
 *
 * @param value the `--decorate=` or `log.decorate` value
 */
export function decorationStyle(value: string): Decoration | null {
  const flag = maybeBool(value)
  if (flag !== null) return flag ? Decoration.SHORT : Decoration.NONE
  if (value === 'short') return Decoration.SHORT
  if (value === 'full') return Decoration.FULL
  if (value === 'auto') return Decoration.NONE
  return null
}

/**
 * How a `log` or `show` line labels its commits, as git settles it (pinned
 * against git 2.47.3).
 *
 * `log.decorate` sets the style, a value it cannot read meaning none, and the
 * line's `--decorate[=<style>]` and `--no-decorate` override it, the last one
 * typed winning; `--pretty=raw` ignores the config. A template that prints
 * `%d` or `%D` is decorated even when nothing asked, by short names unless a
 * style says full, and one that prints neither loads no labels at all.
 *
 * @param repo the opened repository
 * @param fl the line's flags
 * @param pretty the line's format
 * @throws InvalidDecorateError a `--decorate` value that names no style
 */
export async function decorationFor(
  repo: Repo,
  fl: FlagView,
  pretty: LogFormat,
): Promise<Decoration> {
  let style: Decoration | null = null
  for (const [key, value] of fl.occurrences('decorate', 'no_decorate')) {
    if (key === 'no_decorate') style = Decoration.NONE
    else if (typeof value !== 'string') style = Decoration.SHORT
    else {
      style = decorationStyle(value)
      if (style === null) throw new InvalidDecorateError(value)
    }
  }
  if (style === null && pretty.kind !== 'raw') {
    const configured = (await configValues(repo.vfs, repo.location, 'log.decorate')).at(-1)
    if (configured !== undefined) style = decorationStyle(configured)
  }
  style ??= Decoration.NONE
  if (!TEMPLATE_KINDS.includes(pretty.kind)) return style
  if (!needsDecorations(pretty)) return Decoration.NONE
  return style === Decoration.NONE ? Decoration.SHORT : style
}

/**
 * How `log` and `show` present commits, once the repository's config can be
 * read: the worktree `.mailmap`, whether the header identities map through it
 * (`log.mailmap` unless the line's `--[no-]mailmap` says otherwise), and the
 * decoration style.
 *
 * @param repo the opened repository
 * @param fl the line's flags
 * @param pretty the line's format
 * @throws BadConfigValueError a `log.mailmap` git cannot read as a boolean
 * @throws InvalidDecorateError a `--decorate` value that names no style
 */
export async function displayed(
  repo: Repo,
  fl: FlagView,
  pretty: LogFormat,
): Promise<[readonly MailmapEntry[], boolean, Decoration]> {
  return [
    await loadMailmap(repo.vfs, repo.location),
    useMailmap(fl, await configBool(repo, 'log.mailmap', true)),
    await decorationFor(repo, fl, pretty),
  ]
}

/**
 * The patterns of the refs the config leaves unlabelled, null while it names no
 * set of its own: no `log.excludeDecoration`, and no
 * `log.initialDecorationSet=all` (git 2.50.1).
 */
async function labelExcludes(repo: Repo): Promise<string[] | null> {
  const excluded = await configValues(repo.vfs, repo.location, 'log.excludeDecoration')
  const initial = await configValues(repo.vfs, repo.location, 'log.initialDecorationSet')
  return excluded.length || initial.at(-1) === 'all' ? excluded : null
}

/**
 * Whether a ref is labelled.
 *
 * An exclude pattern names a ref or a folder of them, with or without its
 * `refs/`, or is a glob whose `*` crosses a `/` (git 2.50.1).
 *
 * @param name the full ref name
 * @param excluded the exclude patterns, null for the default set
 */
function labelled(name: string, excluded: readonly string[] | null): boolean {
  if (excluded === null)
    return LABELLED.includes(name) || LABELLED_PREFIXES.some((prefix) => name.startsWith(prefix))
  return !excluded.some((pattern) => {
    const whole = pattern === HEAD || pattern.startsWith('refs/')
    const full = (whole ? pattern : `refs/${pattern}`).replace(/\/$/, '')
    return fnmatch(name, full) || name.startsWith(`${full}/`)
  })
}

/**
 * Ref labels per commit, in the order git prints them; null for a line that
 * prints none.
 *
 * git walks refs alphabetically and prepends each label, so a commit's labels
 * read in reverse ref order; HEAD is pulled to the front, spelled
 * `HEAD -> branch` when attached (the branch's own label is absorbed) and
 * `HEAD` alone when detached. Pinned against git 2.50. A shallow repository's
 * boundary commits lead with `grafted` (git 2.47.3).
 *
 * @param repo the opened repository
 * @param style `FULL` keeps each ref's whole name, `NONE` loads nothing;
 *   anything else shortens it
 * @param every label every ref, as `rev-list` does, not only the ones `log` and
 *   `show` do
 */
export async function decorations(
  repo: Repo,
  style: Decoration = Decoration.SHORT,
  every = false,
): Promise<Map<string, string[]> | null> {
  if (style === Decoration.NONE) return null
  const refs = await loadRefs(repo.vfs, repo.location.gitdir, repo.location.commondir)
  const resolved = await resolvedRefs(repo)
  const full = style === Decoration.FULL
  const excluded = every ? [] : await labelExcludes(repo)
  const labels = new Map<string, string[]>()
  for (const name of [...resolved.keys()].sort(compareCodePoints)) {
    if (name === HEAD || !labelled(name, excluded)) continue
    const oid = resolved.get(name)
    if (oid === undefined) continue
    let commit: CommitFacts | null
    try {
      commit = await peelToCommit(repo, oid)
    } catch (err) {
      // A ref whose object is missing labels nothing.
      if (!(err instanceof Errors.NotFoundError)) throw err
      logger.debug?.(`ref ${name} names no commit: ${String(err)}`)
      continue
    }
    if (commit === null) continue
    const list = labels.get(commit.oid) ?? []
    list.unshift(refLabel(name, full))
    labels.set(commit.oid, list)
  }
  if (labelled(HEAD, excluded)) await decorateHead(repo, refs, resolved, labels, full)
  for (const oid of [...repo.shallow].sort(compareCodePoints))
    labels.set(oid, [GRAFTED, ...(labels.get(oid) ?? [])])
  return labels
}

/** One ref's decoration label, in git's spelling, by its short or its full name. */
function refLabel(name: string, full: boolean): string {
  if (name.startsWith(TAG_PREFIX)) return `tag: ${full ? name : name.slice(TAG_PREFIX.length)}`
  if (full) return name
  if (name.startsWith(BRANCH_PREFIX)) return name.slice(BRANCH_PREFIX.length)
  if (name.startsWith(REMOTE_PREFIX)) return name.slice(REMOTE_PREFIX.length)
  return name
}

/**
 * Prepend the HEAD label, absorbing that of the branch it is on; a HEAD on any
 * other ref stands alone (git 2.50.1).
 */
async function decorateHead(
  repo: Repo,
  refs: ReadonlyMap<string, string>,
  resolved: ReadonlyMap<string, string>,
  labels: Map<string, string[]>,
  full: boolean,
): Promise<void> {
  const oid = resolved.get(HEAD)
  if (oid === undefined) return
  const commit = await peelToCommit(repo, oid)
  if (commit === null) return
  const list = labels.get(commit.oid) ?? []
  const end = await resolveSymbolic(repo.vfs, repo.location.gitdir, refs, HEAD, true)
  const name = end?.name ?? HEAD
  const branch = refLabel(name, full)
  const at = name.startsWith(BRANCH_PREFIX) ? list.indexOf(branch) : -1
  if (at !== -1) list.splice(at, 1)
  list.unshift(at === -1 ? HEAD : `HEAD -> ${branch}`)
  labels.set(commit.oid, list)
}

/**
 * git's default history simplification, for a walk limited to paths.
 *
 * A commit is shown when it is not TREESAME to its parents, its tree and theirs
 * holding the same entries at the paths: a root when the paths hold anything, a
 * commit with one parent when it changed them, and a merge only when no parent
 * is TREESAME to it. A merge TREESAME to a parent leads on to the first such
 * parent alone, so history the paths came by some other way drops out. A parent
 * the walk hid on its way down does not count, while one it was told to hide
 * (`^A`, a range's left end, the merge base of `A...B`) does (git 2.47.3). A
 * merge with no parent that counts is shown when it differs from any, and
 * `--first-parent` still counts the second (git 2.50.1). When merges are diffed
 * against each parent (`-m`, `--diff-merges=first-parent`) git keeps their
 * whole history instead: a merge leads on to every parent and is shown when it
 * differs from any of them, or always where `--graph` draws the history.
 * Mirrors _Simplifier in history.py.
 */
class Simplifier {
  private readonly views = new Map<string, string | null>()
  private readonly nearest = new Map<string, readonly string[]>()
  private hidden: ReadonlySet<string> = new Set()
  readonly followed = new Map<string, readonly string[]>()
  readonly shown = new Map<string, boolean>()

  constructor(
    private readonly repo: Repo,
    private readonly patterns: readonly PathPattern[],
    private readonly full = false,
    private readonly graph = false,
    private readonly bottoms: ReadonlySet<string> = new Set(),
  ) {}

  /**
   * A digest of the entries one commit holds at the paths, null when they hold
   * nothing.
   *
   * The walk only asks whether two commits hold the same entries, so only the
   * digest is kept, and a path log over a long history does not hold every
   * file at every commit.
   */
  private async view(oid: string): Promise<string | null> {
    let found = this.views.get(oid)
    if (found === undefined) {
      const tree = (await commitFacts(this.repo, oid)).tree
      const held = await entries(this.repo, tree, true, this.patterns)
      const lines = [...held]
        .sort(([a], [b]) => compareCodePoints(a, b))
        .map(([path, entry]) => `${entry.mode} ${path}\0${entry.oid}`)
      found = held.size ? await sha1Hex(encodeText(lines.join(''))) : null
      this.views.set(oid, found)
    }
    return found
  }

  /** Whether two commits hold the same entries at the paths. */
  private async same(a: string, b: string): Promise<boolean> {
    return (await this.view(a)) === (await this.view(b))
  }

  /**
   * Settle whether a walked commit is shown, and the parents it leads on to.
   *
   * @param commit the commit, just taken off the queue
   * @param parents the parents the walk would follow
   * @param hidden the commits hidden so far
   */
  async follow(
    commit: CommitFacts,
    parents: readonly string[],
    hidden: ReadonlySet<string>,
  ): Promise<readonly string[]> {
    this.hidden = hidden
    const counts = (parent: string): boolean => !hidden.has(parent) || this.bottoms.has(parent)
    const counted = parents.filter(counts)
    // `--first-parent` hands over one parent of several.
    const weighed = commit.parents.slice(0, parents.length + 1)
    const compared = weighed.some(counts) ? counted : parents
    const differs = async (): Promise<boolean> => {
      for (const parent of compared) if (!(await this.same(commit.oid, parent))) return true
      return false
    }
    let followed = parents
    let shown: boolean
    const [first] = commit.parents
    if (first === undefined) shown = (await this.view(commit.oid)) !== null
    else if (commit.parents.length === 1) shown = !(await this.same(commit.oid, first))
    else if (this.full) shown = this.graph || (await differs())
    else {
      let same: string | null = null
      for (const parent of counted) {
        if (await this.same(commit.oid, parent)) {
          same = parent
          break
        }
      }
      shown = same === null && (await differs())
      if (same !== null) followed = [same]
    }
    this.shown.set(commit.oid, shown)
    this.followed.set(commit.oid, followed)
    return followed
  }

  /**
   * A shown commit's parents as `--graph` sees them: each followed parent, or
   * the nearest shown commits it leads on to when it is not shown itself, a
   * hidden one standing for itself.
   */
  rewritten(commit: CommitFacts): readonly string[] {
    const out = new Set<string>()
    for (const parent of this.followed.get(commit.oid) ?? []) {
      for (const oid of this.shownBelow(parent)) out.add(oid)
    }
    return [...out]
  }

  /** The nearest shown commits at or below one, null while not worked out. */
  private known(oid: string): readonly string[] | null {
    if (this.shown.get(oid) === true || this.hidden.has(oid)) return [oid]
    if (!this.followed.has(oid)) return []
    return this.nearest.get(oid) ?? null
  }

  /**
   * The nearest shown commits at or below one the walk followed, itself when
   * it is shown. Worked out from the bottom on a stack of its own, since a path
   * can go unchanged for longer than the engine can recurse.
   */
  private shownBelow(oid: string): readonly string[] {
    const stack = [oid]
    for (let top = stack.at(-1); top !== undefined; top = stack.at(-1)) {
      if (this.known(top) !== null) {
        stack.pop()
        continue
      }
      const followed = this.followed.get(top) ?? []
      const waiting = followed.filter((parent) => this.known(parent) === null)
      if (waiting.length) {
        for (const item of waiting.reverse()) stack.push(item)
        continue
      }
      const out = new Set<string>()
      for (const parent of followed) for (const below of this.known(parent) ?? []) out.add(below)
      this.nearest.set(top, [...out])
      stack.pop()
    }
    return this.known(oid) ?? []
  }
}

/**
 * Hide commits, and all that is known to lie below them.
 *
 * @param oids the ids to hide
 * @param hidden takes every id hidden
 * @param known the commits read so far, by id
 */
function hide(
  oids: readonly string[],
  hidden: Set<string>,
  known: ReadonlyMap<string, CommitFacts>,
): void {
  const stack = [...oids]
  for (let oid = stack.pop(); oid !== undefined; oid = stack.pop()) {
    if (hidden.has(oid)) continue
    hidden.add(oid)
    for (const parent of known.get(oid)?.parents ?? []) stack.push(parent)
  }
}

/**
 * Hide what a line hides before any walk: the tips it says and their parents
 * (git 2.50.1).
 *
 * @param ends where the walk starts and stops
 * @param hidden takes every id hidden
 */
function hideTips(ends: WalkEnds, hidden: Set<string>): void {
  const known = new Map(ends.tips.map((commit) => [commit.oid, commit]))
  for (const oid of ends.hidden) hidden.add(oid)
  for (const oid of ends.hidden) hide(known.get(oid)?.parents ?? [], hidden, known)
}

/**
 * Walk history from a set of commits, newest first, along every parent.
 *
 * Ordered by committer time with ties broken by insertion, which is what a
 * git log without `--topo-order` prints. Each commit is visited once however
 * many branches reach it.
 *
 * A hidden commit takes its whole ancestry out of the walk, through every
 * parent even under `--first-parent`, which is how git carries a range's
 * exclusion. Its parents are hidden from the start and theirs once it leaves
 * the queue, with everything known to lie below, which settles what a merge
 * limited to paths is compared with. With anything hidden the walk is git's
 * limited one: it holds what it finds, so a commit that a later hidden one
 * turns out to reach still drops out, and it runs past the point where every
 * queued commit is hidden by git's slop of five hidden commits, restarted
 * whenever one is dated no older than the last shown one. That slack is what
 * keeps a history whose dates run backwards from leaking commits the hidden
 * side reaches late.
 *
 * @param repo repository to walk
 * @param ends where the walk starts and stops
 * @param firstParent `--first-parent`
 * @param left the `A` of each `A...B`, to which the walk adds every parent it
 *   goes on to from one
 * @param simplify the path limiting that picks which parents a commit leads on
 *   to, null to follow them all
 */
async function* walkHistory(
  repo: Repo,
  ends: WalkEnds,
  firstParent: boolean,
  left: Set<string>,
  simplify: Simplifier | null = null,
): AsyncGenerator<CommitFacts> {
  const seen = new Map<string, CommitFacts>()
  const excluded = new Set<string>()
  const queue: CommitFacts[] = []
  const held: CommitFacts[] = []
  const add = (commit: CommitFacts): void => {
    if (seen.has(commit.oid)) return
    seen.set(commit.oid, commit)
    queue.push(commit)
  }
  for (const commit of ends.tips) add(commit)
  hideTips(ends, excluded)
  const limited = ends.hidden.size > 0
  let slop = SLOP
  let date = Infinity
  while (queue.length > 0) {
    queue.sort((a, b) => b.committerTime - a.committerTime)
    const next = queue.shift()
    if (next === undefined) break
    if (excluded.has(next.oid)) {
      for (const parent of next.parents) {
        hide([parent], excluded, seen)
        if (seen.has(parent)) continue
        const loaded = await commitFacts(repo, parent)
        add(loaded)
        hide(loaded.parents, excluded, seen)
      }
      if (queue.length === 0) break
      const newest = queue.reduce((most, commit) => Math.max(most, commit.committerTime), -Infinity)
      if (date <= newest || !queue.every((commit) => excluded.has(commit.oid))) slop = SLOP
      else slop -= 1
      if (slop === 0) break
      continue
    }
    date = next.committerTime
    let parents = firstParent ? next.parents.slice(0, 1) : next.parents
    if (simplify !== null) parents = await simplify.follow(next, parents, excluded)
    if (left.has(next.oid)) for (const parent of parents) left.add(parent)
    if (limited) held.push(next)
    else yield next
    for (const parent of parents) if (!seen.has(parent)) add(await commitFacts(repo, parent))
  }
  for (const commit of held) if (!excluded.has(commit.oid)) yield commit
}

/**
 * Order a walk's commits so no parent comes before any of its children.
 *
 * A commit is ready once every child of it in the list is printed; children
 * outside the list do not hold it back, and every parent counts,
 * `--first-parent` or not. `topo` prints the commit a printed child made
 * ready last before the next tip in walk order, so a merge's last parent's
 * line runs to its end before an earlier parent's: git 2.50.1 prints
 * `M P2b P2a P1b P1a base` for a merge `M` of `P1b` and `P2b` whatever their
 * dates. `date` prints the newest ready commit, ties in the order they became
 * ready, the tips first in walk order.
 *
 * @param list the walk, newest first
 * @param order `--topo-order` or `--date-order`
 * @param parents the parents to order by, each commit's own when null
 */
function sortCommits(
  list: readonly CommitFacts[],
  order: 'topo' | 'date',
  parents: ReadonlyMap<string, readonly string[]> | null = null,
): CommitFacts[] {
  const parentsOf = (commit: CommitFacts): readonly string[] =>
    parents === null ? commit.parents : (parents.get(commit.oid) ?? [])
  const byOid = new Map(list.map((commit) => [commit.oid, commit]))
  const unprintedChildren = new Map(list.map((commit) => [commit.oid, 0]))
  for (const commit of list) {
    for (const parent of parentsOf(commit)) {
      const count = unprintedChildren.get(parent)
      if (count !== undefined) unprintedChildren.set(parent, count + 1)
    }
  }
  const tips = list.filter((commit) => unprintedChildren.get(commit.oid) === 0)
  const printed: CommitFacts[] = []
  const printCommit = (commit: CommitFacts): CommitFacts[] => {
    printed.push(commit)
    const freed: CommitFacts[] = []
    for (const parent of parentsOf(commit)) {
      const count = unprintedChildren.get(parent)
      if (count === undefined) continue
      unprintedChildren.set(parent, count - 1)
      const parentCommit = byOid.get(parent)
      if (count === 1 && parentCommit !== undefined) freed.push(parentCommit)
    }
    return freed
  }
  if (order === 'topo') {
    const freed: CommitFacts[] = []
    let upcoming = 0
    for (;;) {
      const commit = freed.length > 0 ? freed.pop() : tips[upcoming++]
      if (commit === undefined) return printed
      for (const item of printCommit(commit)) freed.push(item)
    }
  }
  // The ready commits on a heap keyed newest first and then earliest readied,
  // so the next one to print is at its top.
  const ready: { commit: CommitFacts; arrival: number }[] = []
  let arrivals = 0
  const before = (a: number, b: number): boolean => {
    const x = ready[a]
    const y = ready[b]
    if (x === undefined || y === undefined) return false
    if (x.commit.committerTime !== y.commit.committerTime) {
      return x.commit.committerTime > y.commit.committerTime
    }
    return x.arrival < y.arrival
  }
  const swap = (a: number, b: number): void => {
    const x = ready[a]
    const y = ready[b]
    if (x === undefined || y === undefined) return
    ready[a] = y
    ready[b] = x
  }
  const push = (commit: CommitFacts): void => {
    ready.push({ commit, arrival: arrivals++ })
    for (let at = ready.length - 1; at > 0 && before(at, (at - 1) >> 1); at = (at - 1) >> 1) {
      swap(at, (at - 1) >> 1)
    }
  }
  const pop = (): CommitFacts | undefined => {
    swap(0, ready.length - 1)
    const top = ready.pop()
    for (let at = 0; ;) {
      let next = at
      for (const child of [2 * at + 1, 2 * at + 2]) {
        if (child < ready.length && before(child, next)) next = child
      }
      if (next === at) break
      swap(at, next)
      at = next
    }
    return top?.commit
  }
  for (const tip of tips) push(tip)
  for (let next = pop(); next !== undefined; next = pop()) {
    for (const parent of printCommit(next)) push(parent)
  }
  return printed
}

/** Whether a commit's date, or a reflog's move's, is inside `--since`/`--until`. */
function inWindow(when: number, flags: LogFlags): boolean {
  if (flags.since !== null && when < flags.since) return false
  return flags.until === null || when <= flags.until
}

/**
 * Whether a `--grep` pattern matches the message. git searches the message a
 * line at a time, so `^` and `$` anchor to a line, and never the author or
 * committer header.
 */
async function messageMatches(
  message: string,
  greps: readonly LinePattern[],
  every: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  const lines = message.split('\n')
  const matches = async (pattern: LinePattern): Promise<boolean> => {
    for (const line of lines) if (await hits(pattern, line, signal)) return true
    return false
  }
  // The first pattern that settles it: one that fails when each has to match,
  // one that matches when any may.
  for (const pattern of greps) if ((await matches(pattern)) !== every) return !every
  return every
}

/**
 * Whether an `--author` or `--committer` pattern matches `ident`, the recorded
 * `Name <email>`, or `exact`, the same identity as its own bytes when they were
 * not UTF-8, once the mailmap (empty under `--no-mailmap`) has mapped it.
 */
async function identMatches(
  ident: string,
  exact: string | undefined,
  patterns: readonly LinePattern[],
  mailmap: readonly MailmapEntry[],
  signal?: AbortSignal,
): Promise<boolean> {
  // The map is read as text, so the identity is looked up the same way; one it
  // leaves alone is matched as its own bytes.
  const mapped = mappedIdentity(ident, mailmap)
  const subject = mapped === ident ? (exact ?? ident) : mapped
  for (const pattern of patterns) if (await hits(pattern, subject, signal)) return true
  return false
}

/**
 * Whether a commit passes `--author`, `--grep`, `--merges`, `--no-merges` and
 * kin. Several `--author`s or several `--grep`s are alternatives, except that
 * `--all-match` asks for every `--grep`, while an `--author` and a `--grep` must
 * both match.
 */
async function filtersPass(commit: CommitFacts, flags: LogFlags): Promise<boolean> {
  const mailmap = flags.useMailmap ? flags.mailmap : []
  // A commit whose text was not UTF-8 is matched as its bytes.
  const bytes = commit.bytes
  const idents: [string, string | undefined, readonly LinePattern[]][] = [
    [`${commit.authorName} <${commit.authorEmail}>`, bytes?.author, flags.authors],
    [`${commit.committerName} <${commit.committerEmail}>`, bytes?.committer, flags.committers],
  ]
  for (const [ident, exact, patterns] of idents) {
    if (patterns.length && !(await identMatches(ident, exact, patterns, mailmap, flags.signal)))
      return false
  }
  if (
    flags.greps.length &&
    !(await messageMatches(
      bytes?.message ?? commit.message,
      flags.greps,
      flags.allMatch,
      flags.signal,
    ))
  )
    return false
  if (flags.minParents !== null && commit.parents.length < flags.minParents) return false
  return !(
    flags.maxParents !== null &&
    flags.maxParents >= 0 &&
    commit.parents.length > flags.maxParents
  )
}

/**
 * The commits `--boundary` prints after the walk, in git's order.
 *
 * A boundary commit is a parent, any parent, of a walked commit that the walk
 * did not take itself: a hidden one, one a filter left out, or one past `-n`. A
 * pickaxe does not leave a commit out of the walk, so the parents of a commit it
 * passed by count too; the paths do.
 *
 * They print in the reverse of the order the walked commits first name them in,
 * except that none comes before a child of its own (git 2.50.1).
 *
 * @param repo repository holding the commits
 * @param steps the walked commits
 * @param dropped the commits of the side the line leaves out, which bound nothing
 * @param order `date` under `--date-order`. Null where git has not read whose child
 *   each is: under `--no-walk` without paths
 * @param parents the parents the walk prints its commits with, each commit's own
 *   when absent
 * @param followed the parents paths cut a commit down to, each commit's own when
 *   absent
 */
async function boundaryOf(
  repo: Repo,
  steps: readonly WalkStep[],
  dropped: ReadonlySet<string>,
  order: 'topo' | 'date' | null,
  parents: ReadonlyMap<string, readonly string[]>,
  followed: ReadonlyMap<string, readonly string[]>,
): Promise<CommitFacts[]> {
  const taken = new Set([...steps.map((step) => step.commit.oid), ...dropped])
  const named = new Set<string>()
  for (const { commit } of steps)
    for (const parent of parents.get(commit.oid) ?? commit.parents)
      if (!taken.has(parent)) named.add(parent)
  const found: CommitFacts[] = []
  for (const oid of [...named].reverse()) found.push(await commitFacts(repo, oid))
  if (order === null) return found
  const below = new Map(found.map(({ oid, parents }) => [oid, followed.get(oid) ?? parents]))
  return sortCommits(found, order, below)
}

/**
 * The commits a line names, each once, for `--no-walk`.
 *
 * @param ends the commits, and the order they print in
 * @param firstParent `--first-parent`
 * @param simplify the path limiting that settles which are shown, null for no
 *   paths
 */
async function* namedCommits(
  ends: WalkEnds,
  firstParent: boolean,
  simplify: Simplifier | null,
): AsyncGenerator<CommitFacts> {
  const hidden = new Set<string>()
  hideTips(ends, hidden)
  const named = new Map<string, CommitFacts>()
  for (const commit of ends.tips) if (!hidden.has(commit.oid)) named.set(commit.oid, commit)
  const commits = [...named.values()]
  if (ends.noWalk === SORTED) commits.sort((a, b) => b.committerTime - a.committerTime)
  for (const commit of commits) {
    const parents = firstParent ? commit.parents.slice(0, 1) : commit.parents
    await simplify?.follow(commit, parents, new Set())
    yield commit
  }
}

/**
 * The commits a log walks, in the order it walks them.
 *
 * Order of operations is git's: walk history, drop what the filters reject,
 * pass `--skip` commits by, and cut at `-n` printed commits. A topological or
 * date order needs the whole walk first (git's limited walk), and is taken over
 * the commits inside the date window before the other filters run. The pickaxe
 * is the one filter that leaves a commit in the walk: git still draws it into
 * the graph and only declines to print it, which is why `--graph -S` shows
 * `...` rows.
 *
 * @param repo repository to walk
 * @param ends where the walk starts and stops
 * @param flags the parsed invocation
 * @param diff the diff the pickaxe searches: its renames, its merge diff and its paths
 */
export async function walked(
  repo: Repo,
  ends: WalkEnds,
  flags: LogFlags,
  diff: DiffFlags = PLUMBING_DIFF,
): Promise<Walk> {
  if (ends.noWalk !== null && flags.graph) throw new IncompatibleLogOptionsError(NO_WALK, '--graph')
  const steps: WalkStep[] = []
  const interesting = new Set<string>()
  // The parents a path-limited walk prints its commits with: the ones `--graph`
  // draws, and for a merge the paths cut down to the parent it follows, which
  // only `--boundary` ever prints, that one parent.
  const parents = new Map<string, readonly string[]>()
  const marks = new Map<string, string>()
  if (flags.maxCount === 0)
    return { steps, interesting, boundary: [], parents, marks, left: new Set() }
  const searched: DiffFlags = { ...diff, pickaxe: flags.pickaxe }
  const simplify = flags.pathspecs.length
    ? new Simplifier(repo, flags.pathspecs, flags.mergeDiffs, flags.graph, ends.hidden)
    : null
  const kept = (commit: CommitFacts): boolean =>
    simplify === null || simplify.shown.get(commit.oid) === true
  const lefts = new Set(ends.left)
  let source: AsyncIterable<CommitFacts> | Iterable<CommitFacts> =
    ends.noWalk === null
      ? walkHistory(repo, ends, flags.firstParent, lefts, simplify)
      : namedCommits(ends, flags.firstParent, simplify)
  const dropped = new Set<string>()
  if (flags.side !== null) {
    // git ends the walk, and so its marks, before it leaves one out.
    const whole: CommitFacts[] = []
    for await (const commit of source) if (inWindow(commit.committerTime, flags)) whole.push(commit)
    const keepLeft = flags.side === LEFT_MARK
    for (const { oid } of whole) if (lefts.has(oid) !== keepLeft) dropped.add(oid)
    source = whole.filter((commit) => !dropped.has(commit.oid))
  }
  if (flags.order !== 'default') {
    // The commits the paths leave out still take their place in the order,
    // merges leading only to the parent they follow; they drop out after,
    // which is where a log draws its graph from.
    const window: CommitFacts[] = []
    for await (const commit of source)
      if (inWindow(commit.committerTime, flags)) window.push(commit)
    for (const commit of window) {
      if (simplify !== null && flags.graph && kept(commit))
        parents.set(commit.oid, simplify.rewritten(commit))
      if ((await filtersPass(commit, flags)) && kept(commit)) interesting.add(commit.oid)
    }
    source = sortCommits(window, flags.order, simplify?.followed ?? null)
  }
  let printed = 0
  let skipped = 0
  for await (const commit of source) {
    if (!inWindow(commit.committerTime, flags)) continue
    if (!(await filtersPass(commit, flags)) || !kept(commit)) continue
    if (skipped < flags.skip) {
      skipped += 1
      continue
    }
    const shown = await shows(repo, commit, searched)
    steps.push({ commit, shown })
    if (lefts.has(commit.oid)) marks.set(commit.oid, LEFT_MARK)
    if (shown) printed += 1
    if (flags.maxCount !== null && printed >= flags.maxCount) break
  }
  // Under `--reverse` every commit prints after the walk, with the marks it
  // ended on.
  if (flags.reverse) for (const oid of lefts) marks.set(oid, LEFT_MARK)
  const onLeft = new Set(marks.keys())
  if (!flags.boundary) return { steps, interesting, boundary: [], parents, marks, left: onLeft }
  const boundary: CommitFacts[] = []
  const read = ends.noWalk === null || flags.pathspecs.length > 0
  const order = !read ? null : flags.order === 'date' ? 'date' : 'topo'
  const cut = simplify?.followed ?? new Map<string, readonly string[]>()
  for (const commit of await boundaryOf(repo, steps, dropped, order, parents, cut)) {
    if (await shows(repo, commit, searched)) boundary.push(commit)
  }
  for (const commit of boundary) {
    interesting.add(commit.oid)
    marks.set(commit.oid, BOUNDARY_MARK)
    if (lefts.has(commit.oid)) onLeft.add(commit.oid)
    const followed = simplify?.followed.get(commit.oid)
    if (simplify?.shown.get(commit.oid) === false && followed !== undefined)
      parents.set(commit.oid, followed)
  }
  return { steps, interesting, boundary, parents, marks, left: onLeft }
}

/** Whether a log leaves commits out for what they hold. */
function reads(flags: LogFlags): boolean {
  return (
    [flags.authors, flags.committers, flags.greps, flags.pathspecs].some((held) => held.length) ||
    flags.pickaxe !== null ||
    flags.minParents !== null ||
    flags.maxParents !== null
  )
}

/**
 * The moves of a ref a log prints, each with the commit it was to.
 *
 * The filters, `--skip` and `-n` read as they do in `walked`, but for `--since`
 * and `--until`, which take the date of the move (git 2.50.1); a path keeps the
 * moves to a commit that changed it. Mirrors Python's `reflog_steps`.
 *
 * @param repo repository holding the commits
 * @param moves the moves, newest first
 * @param flags the parsed invocation
 * @param diff the diff the pickaxe searches
 * @param whole whether the output prints more of a commit than its id. Without
 *   it, and with nothing to filter by, none is read
 */
export async function reflogSteps(
  repo: Repo,
  moves: readonly ReflogEntry[],
  flags: LogFlags,
  diff: DiffFlags,
  whole: boolean,
): Promise<[CommitFacts, ReflogEntry][]> {
  const read = whole || reads(flags) || (diff.diffFilter ?? null) !== null
  const simplify = flags.pathspecs.length
    ? new Simplifier(repo, flags.pathspecs, flags.mergeDiffs)
    : null
  // What stands for a commit when only its id is printed.
  const unread: CommitFacts = {
    oid: '',
    tree: '',
    message: '',
    authorName: '',
    authorEmail: '',
    authorTime: 0,
    authorTimezoneMinutes: 0,
    committerName: '',
    committerEmail: '',
    committerTime: 0,
    committerTimezoneMinutes: 0,
    parents: [],
  }
  const steps: [CommitFacts, ReflogEntry][] = []
  let skipped = 0
  for (const move of moves) {
    if (flags.maxCount !== null && steps.length >= flags.maxCount) break
    if (!inWindow(move.when, flags)) continue
    let commit = { ...unread, oid: move.oid }
    if (read) {
      commit = await commitFacts(repo, move.oid)
      if (!(await filtersPass(commit, flags))) continue
      if (simplify !== null) {
        await simplify.follow(commit, commit.parents, new Set())
        if (simplify.shown.get(commit.oid) !== true) continue
      }
      if (skipped >= flags.skip && !(await shows(repo, commit, diff))) continue
    }
    if (skipped < flags.skip) skipped++
    else steps.push([commit, move])
  }
  return steps
}

/**
 * The commits a log invocation prints, in the order it prints them.
 *
 * The walk's printed commits, reversed last when asked: reversing after the
 * cut is what makes `-S <name> --reverse` name the commit that introduced a
 * string rather than the most recent one to touch it.
 *
 * @param repo repository to walk
 * @param ends where the walk starts and stops
 * @param flags the parsed invocation
 * @param diff the diff the pickaxe searches
 */
export async function select(
  repo: Repo,
  ends: WalkEnds,
  flags: LogFlags,
  diff: DiffFlags = PLUMBING_DIFF,
): Promise<CommitFacts[]> {
  return inPrintOrder(await walked(repo, ends, flags, diff), flags)
}

/**
 * The commits a walk prints, in the order it prints them: the shown ones, then
 * the `--boundary` ones, all of them reversed under `--reverse`.
 *
 * @param walk the walk
 * @param flags the parsed invocation
 */
export function inPrintOrder(walk: Walk, flags: LogFlags): CommitFacts[] {
  const selected = walk.steps.filter((step) => step.shown).map((step) => step.commit)
  for (const item of walk.boundary) selected.push(item)
  if (flags.reverse) selected.reverse()
  return selected
}
