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

import type { Files } from '../../../../workspace/files.ts'
import { type PathSpec, type FileStat } from '../../../../types.ts'
import type { Zone } from '../../../../utils/timezone.ts'
import type { Context } from '../../../config.ts'
import type { GitError } from './errors.ts'

/**
 * A resolved repository: where the objects live, and over what.
 *
 * `gitdir` and `worktree` are separate for the same reason they are in git: the
 * two need not be nested, and a bare repository has no worktree at all.
 *
 * `commondir` is the third: a linked worktree (`git worktree add`) gets its own
 * gitdir holding HEAD and the index, while the object database, packed-refs and
 * branches stay in the repository it was cut from. The two are the same
 * directory for an ordinary checkout, which is why one field carried both until
 * worktrees turned up.
 */
export interface RepoLocation {
  /** This checkout's git directory, which holds HEAD and the index. */
  readonly gitdir: PathSpec
  /**
   * The shared git directory, which holds objects and branches. Equal to
   * `gitdir` unless this is a linked worktree.
   */
  readonly commondir: PathSpec
  /** The working tree root. */
  readonly worktree: PathSpec
  /** The mount prefix both live under, which bounded the discovery walk. */
  readonly mountRoot: PathSpec
  /** The session's files, whose hides the repository's entries are shown under. */
  readonly vfs?: Files | null
  /**
   * What `-c` and `--config-env` set, dotted key then value, null for a bare
   * name; read after every config file.
   */
  readonly overrides?: readonly (readonly [string, string | null])[]
  /** The repository's own config says core.bare. */
  readonly bare?: boolean
  /** The line has no work tree, so git looks for no file and enters none. */
  readonly noWorkTree?: boolean
  /**
   * The way from the top of the work tree down to the folder the line runs in,
   * ending in a slash unless it is empty; null for a line outside the work tree.
   */
  readonly prefix?: string | null
}

/** A branch's configured upstream, and how far the two have moved. */
export interface Upstream {
  /** The upstream as git names it, `origin/main` or a local branch. */
  readonly label: string
  /** Commits on the branch the upstream lacks. */
  readonly ahead: number
  /** Commits on the upstream the branch lacks. */
  readonly behind: number
  /** The upstream ref is configured but missing. */
  readonly gone: boolean
}

/**
 * `branch.autoSetupMerge`: the start points that give a new branch an
 * upstream. Each member is spelled as the config value that picks it: `true`
 * takes a remote-tracking start point, `always` a local branch too, `simple` a
 * remote one of the same name, `inherit` copies the start branch's own
 * upstream, and `false` takes none.
 */
export enum Track {
  OFF = 'false',
  REMOTE = 'true',
  ALWAYS = 'always',
  SIMPLE = 'simple',
  INHERIT = 'inherit',
}

/** One pathspec as git reads it off the line. */
export interface PathPattern {
  /** The word as typed, which a refusal names. */
  readonly typed: string
  /** The repository-relative path or wildcard pattern, empty for the whole repository. */
  readonly path: string
  /** `:!`, leave out what it names. */
  readonly exclude?: boolean
  /** `:(literal)`, a wildcard is part of a name. */
  readonly literal?: boolean
  /** `:(glob)`, a wildcard stays inside one folder and `**` goes through them. */
  readonly glob?: boolean
  /** `:(icase)`, letters match in either case. */
  readonly icase?: boolean
  /**
   * How much of the start of `path` is the folder the line runs in, which
   * `icase` still matches as it is spelled.
   */
  readonly exact?: number
}

/** What HEAD points at: a branch, some other ref, or a raw commit. */
export interface HeadRef {
  /** Short branch name when HEAD is a symbolic ref under `refs/heads`. */
  readonly branch: string | null
  /** The full ref name HEAD names, null when detached. */
  readonly ref: string | null
  /** The object id HEAD holds directly, set only on a detached HEAD. */
  readonly commit: string | null
}

/** One entry of one tree object, not descended into. */
export interface TreeItem {
  readonly path: string
  readonly oid: string
  /** git's own octal spelling, e.g. `100644`; a subtree reads `040000`. */
  readonly mode: string
  readonly type: 'blob' | 'tree' | 'commit'
}

/**
 * One object id with the type git records for it.
 *
 * The pair travels together because a revision that names a tree or a blob is
 * as legal as one that names a commit wherever an object is wanted, and the
 * type is what a tag records about its target.
 */
export interface GitObject {
  readonly oid: string
  readonly type: string
}

/** One `~` or `^` suffix of a revision. */
export interface AncestryStep {
  /**
   * True for `~n` (walk n generations along first parents), false for `^n`
   * (take the n-th parent).
   */
  readonly firstParent: boolean
  /** The number after the suffix, 1 when it was bare. */
  readonly count: number
}

/** One `^{<type>}` suffix of a revision. */
export interface PeelStep {
  /** The type word inside the braces, empty for `^{}`. */
  readonly want: string
}

/** One operator of a revision, in the order git applies them. */
export type RevOp = AncestryStep | PeelStep

/**
 * One entry of `.git/index`.
 *
 * The stat fields are what git calls the stat cache; zeroing them means "do not
 * trust it", which is safe. A zeroed `size` is therefore read as "not stated"
 * rather than "empty", which is what lets a restored entry carry no length.
 */
export interface IndexEntry {
  readonly path: string
  readonly oid: string
  readonly mode: number
  readonly size: number
  /** The fingerprint the entry keeps (`withFingerprint`); 0 for none. */
  readonly dev?: number
  readonly ino?: number
  /** `INTENT_TO_ADD` and the other marks of `index_codec`; 0 for none. */
  readonly marks?: number
  /** 1, 2 or 3 for a conflicted entry; 0 for an ordinary one. */
  readonly stage: number
}

/** What a mutation hands back to the index, before the stat cache is filled. */
export interface StagedEntry {
  readonly oid: string
  readonly mode: number
  readonly size: number
  /** The fingerprint the entry keeps, as `withFingerprint` sets it; 0 for none. */
  readonly dev?: number
  readonly ino?: number
  /** `INTENT_TO_ADD` and the other marks of `index_codec`; 0 for none. */
  readonly marks?: number
}

/** Whichever of the three merge stages a conflicted path has. */
export interface ConflictedEntry {
  readonly ancestor: IndexEntry | null
  readonly this: IndexEntry | null
  readonly other: IndexEntry | null
}

/**
 * What `.git/index` says, split by whether a path is in conflict.
 *
 * Conflicted paths are carried apart rather than dropped, because a dropped one
 * reads as unmodified: the file would compare equal to nothing and vanish from
 * the report while git is refusing to commit because of it.
 */
export interface IndexState {
  /** Staged content, keyed by repository-relative path. */
  readonly entries: Map<string, IndexEntry>
  /** Paths left unmerged, each holding whichever of the three stages exist. */
  readonly conflicts: Map<string, ConflictedEntry>
  /**
   * Whether `MERGE_HEAD` is present, which is what distinguishes a merge in
   * progress from its leftovers.
   */
  readonly merging: boolean
}

/**
 * One path's status, in the two columns git reports it in.
 *
 * The pair is git's own model, not a convenience: the left column is HEAD
 * against the index and the right is the index against the working tree, so a
 * file edited, staged, then edited again is `MM` and appears in both sections of
 * the long format. Collapsing the two into one verdict is what makes a status
 * report unable to say that.
 */
export interface StatusEntry {
  /** Repository-relative path. */
  readonly path: string
  /** The left column, one character. */
  readonly indexStatus: string
  /** The right column, one character. */
  readonly treeStatus: string
  /** The path renamed from, set only for `R`. */
  readonly original: string | null
  /**
   * What changed in the repository a gitlink records, as the long format
   * names it after the path (`new commits, untracked content`); absent for
   * any other path.
   */
  readonly embedded?: string
  /** Whether the two letters are a conflict code. */
  readonly unmerged?: boolean
}

/** What one walk of the working tree found. */
export interface WorkTree {
  /**
   * Every non-ignored file that is not under an untracked collapsed directory,
   * mapped to what the mount said about it. The whole stat is kept rather than
   * the size alone because the comparison reads the mode too, and the walk has
   * already paid for it.
   */
  readonly files: Map<string, FileStat>
  /** Paths to report as untracked, already collapsed to `dir/` where git would. */
  readonly untracked: string[]
  /** Paths an ignore rule covers, listed only for a walk that asks for them. */
  readonly ignored: string[]
  /**
   * Where an ignore rule stopped the walk on the way to a path a pathspec
   * spells: that path, or a directory above it.
   */
  readonly caught: string[]
  /**
   * The directories holding a repository of their own (a `.git` inside),
   * which the walk never enters: git records one as a gitlink, never its
   * files.
   */
  readonly repos: string[]
}

/** One `.mailmap` line: the identity it matches and what it maps to. */
export interface MailmapEntry {
  /** The recorded email it matches, lowercased. */
  readonly email: string
  /** The recorded name it also requires, lowercased; null for email alone. */
  readonly name: string | null
  /** The canonical name, null to keep the recorded one. */
  readonly mappedName: string | null
  /** The canonical email, null to keep the recorded one. */
  readonly mappedEmail: string | null
}

/** One of git's date styles, spelled as `--date` names it. */
export enum DateKind {
  NORMAL = 'default',
  RELATIVE = 'relative',
  SHORT = 'short',
  ISO8601 = 'iso8601',
  ISO8601_STRICT = 'iso8601-strict',
  RFC2822 = 'rfc2822',
  HUMAN = 'human',
  RAW = 'raw',
  UNIX = 'unix',
  STRFTIME = 'format',
}

/** A parsed `--date` value, with the clock it is rendered against. */
export interface DateMode {
  readonly kind: DateKind
  /** The `-local` suffix: show the time in the session's zone. */
  readonly local: boolean
  /** The `format:` template, empty otherwise. */
  readonly strftime: string
  /** The moment `relative` and `human` count from, epoch seconds. */
  readonly now: number
  /** The session's `TZ`, UTC without one. */
  readonly zone: Zone
  /**
   * The session's `TZ` as typed, its leading colon dropped: Intl reads a zone's
   * daylight saving time only by its name, where Python's tzinfo carries it.
   */
  readonly zoneName?: string
}

/**
 * git's refusal for a verb a read-only mount turned down, built from the line
 * and the repository it opened, null when it opened none.
 */
export type ReadOnlyRefusal = (
  texts: string[],
  ctx: Context,
  location: RepoLocation | null,
) => GitError

/** Where a chain of symbolic refs ends: the last name reached, and whether any hop was symbolic. */
export interface SymbolicEnd {
  readonly name: string
  readonly symbolic: boolean
}

/**
 * How `log` and `show` label a commit with the refs that point at it, git's
 * decoration style: not at all, by short names, or by full ref names.
 */
export enum Decoration {
  NONE = 'no',
  SHORT = 'short',
  FULL = 'full',
}

/** `--shell`, `--perl`, `--python` and `--tcl`: how each field is quoted. */
export enum QuoteStyle {
  NONE = 'none',
  SHELL = 'shell',
  PERL = 'perl',
  PYTHON = 'python',
  TCL = 'tcl',
}

/** Which part of the namespace a listed ref lives in. */
export enum RefKind {
  BRANCH = 'branch',
  REMOTE = 'remote',
  TAG = 'tag',
  DETACHED = 'detached',
  ROOT = 'root',
  OTHER = 'other',
}

/** One field a format or a sort key names, read once per listing. */
export interface RefField {
  /** The field as typed, `*` and argument included, which is how a refusal names it. */
  readonly text: string
  /** The field alone, e.g. `authordate`. */
  readonly name: string
  /** The `*` prefix: read what a tag peels to. */
  readonly deref: boolean
  /** What follows the colon, null without one. */
  readonly argument: string | null
  /** The argument's choice, e.g. `short`, `lstrip`, `track` or `lines`; empty for none. */
  readonly variant: string
  /** The number the variant takes: components to strip, an id's width or message lines. */
  readonly count: number
  /** The switches an email, an upstream or an align collects from its comma list. */
  readonly options: ReadonlySet<string>
  /** A date field's style, null for the default. */
  readonly date: string | null
}

/** A field's value for one ref. */
export interface FieldValue {
  /** What the field prints. */
  readonly text: string
  /**
   * What it sorts by when it sorts as a number (a size, a count, a date's
   * instant); null to sort as text.
   */
  readonly number: number | null
}

/** A `--format` string, parsed once for every ref it renders. */
export interface RefFormat {
  /**
   * Literal text, escapes already expanded, and fields, `align` and `if`
   * blocks among them, in order.
   */
  readonly pieces: readonly (string | RefField)[]
  /** How each field, or each outermost block, is quoted. */
  readonly quote: QuoteStyle
}

/** One `--sort` key. */
export interface RefSortKey {
  readonly field: RefField
  /** The leading `-`. */
  readonly reverse: boolean
  /** The `version:` (`v:`) prefix. */
  readonly version: boolean
}

/** An object as ref fields read it: its id, type and content. */
export interface RefObject {
  readonly oid: string
  readonly type: string
  readonly raw: Uint8Array
}

/** A branch's upstream as the `upstream` field reads it. */
export interface RefUpstream {
  /** The remote-tracking (or local) ref it follows. */
  readonly ref: string
  /** `branch.<name>.remote`. */
  readonly remote: string
  /** `branch.<name>.merge`. */
  readonly merge: string
  readonly ahead: number
  readonly behind: number
  /** The upstream ref does not exist. */
  readonly gone: boolean
}

/** One listed ref, with what its fields are read from. */
export interface RefItem {
  /** The full ref name, `HEAD` for a detached HEAD. */
  readonly name: string
  /** The object the ref resolves to. */
  readonly oid: string
  readonly kind: RefKind
  /** The ref a symbolic ref points at. */
  readonly symref: string | null
  /** The object, when a field reads it. */
  readonly obj: RefObject | null
  /** What a tag peels to, when a `*` field reads it. */
  readonly peeled: RefObject | null
  /** A branch's upstream, when an `upstream` field reads it. */
  readonly upstream: RefUpstream | null
  /** The worktree a branch is checked out in. */
  readonly worktree: string
}

/** What a ref's fields read beyond the ref itself, once per listing. */
export interface RefContext {
  /** Every name that resolves, which decides whether a short name is ambiguous. */
  readonly known: ReadonlySet<string>
  /**
   * `core.warnAmbiguousRefs`: a short name is ambiguous if any other rule finds
   * a ref under it, not only an earlier one.
   */
  readonly strict: boolean
  /** The ref HEAD resolves to, `HEAD` when detached, null when it names nothing. */
  readonly head: string | null
  /** How a detached HEAD row names itself, e.g. `(HEAD detached at 1a2b3c4)`. */
  readonly headDescription: string
  /** How many hex digits a short id keeps. */
  readonly abbrev: number
  /** Minimum unique widths for the object ids abbreviated by this listing. */
  readonly abbreviations: ReadonlyMap<string, number>
  /** For the `mailmap` options. */
  readonly mailmap: readonly MailmapEntry[]
  /** The clock date fields render by. */
  readonly date: DateMode
  /** `versionsort.suffix`. */
  readonly suffixes: readonly string[]
}

/** One `[+]<src>[:<dst>]` refspec. */
export interface Refspec {
  /** The remote ref, or a pattern with one `*`. */
  readonly src: string
  /** The local ref it lands in, null for FETCH_HEAD alone. */
  readonly dst: string | null
  /** The leading `+`, which allows a non-fast-forward. */
  readonly force: boolean
}
