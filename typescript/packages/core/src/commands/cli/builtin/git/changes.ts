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

import { type PathSpec, FileType, type FileStat } from '../../../../types.ts'
import git from 'isomorphic-git'

import { fsStrerror, isEacces, isEisdir, isEnotdir, isMissingPath } from '../../../../errors/fs.ts'
import { AmbiguousArgumentError, GitError, UnhashableFileError } from './errors.ts'
import { entryMode } from './add.ts'
import {
  EXECUTABLE_MODE,
  GITLINK,
  GITLINK_MODE,
  IGNORE_ALL,
  IGNORE_DIRTY,
  IGNORE_NONE,
  IGNORE_UNTRACKED,
  REGULAR_MODE,
  SYMLINK,
} from './constants.ts'
import {
  assumed,
  intentToAdd,
  readIndex,
  stillStats,
  unchanged,
  withFingerprint,
} from './index_file.ts'
import { entryBytes, lstat } from './io.ts'
import { mountView } from '../../../builtin/utils/links.ts'
import type { MountView } from '../../../../view/types.ts'
import { visibleEntries } from './pathspec.ts'

import { embeddedHead, embeddedLocation } from './embedded.ts'
import { openRepo, readBlobBytes, type Repo } from './repo.ts'
import { resolveCommit } from './revparse.ts'
import { shownEntries } from './seen.ts'
import { similarityScore } from './similarity.ts'
import { commitEntries, type Tree, type TreeEntry } from './tree.ts'
import type {
  PathPattern,
  ConflictedEntry,
  IndexEntry,
  IndexState,
  StagedEntry,
  StatusEntry,
  WorkTree,
} from './types.ts'
import { readerOf, type Files } from '../../../../workspace/files.ts'
import type { FlagView } from '../../../spec/flag_view.ts'
import { scan, UNTRACKED_NO, UNTRACKED_NORMAL } from './worktree.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { getLogger } from '../../../../utils/log.ts'

const logger = getLogger('mirage.commands.cli.builtin.git.changes')

const UNCHANGED = ' '
// What git diff adds to the commit of a gitlink whose repository has changes
// of its own.
const DIRTY = '-dirty'
export const MODIFIED = 'M'
export const ADDED = 'A'
export const DELETED = 'D'
export const TYPE_CHANGED = 'T'
const RENAMED = 'R'
export const UNTRACKED = '?'
export const IGNORED = '!'
// git's own two rename knobs: a pair counts as a rename at 60% shared content,
// and the search is abandoned entirely once the add-by-delete matrix would
// exceed 200 by 200. Matching both is what makes mirage give up exactly where
// git gives up rather than answer differently.
export const RENAME_THRESHOLD = 60
const MAX_RENAME_FILES = 200
// git spells an unmerged path by which of the three index stages it kept, keyed
// here as (ancestor, ours, theirs). The pair is the porcelain XY, and the long
// format's label follows from it.
const CONFLICT_CODES: Record<string, string> = {
  'true,true,true': 'UU',
  'true,true,false': 'UD',
  'true,false,true': 'DU',
  'true,false,false': 'DD',
  'false,true,true': 'AA',
  'false,true,false': 'AU',
  'false,false,true': 'UA',
}

/**
 * One verdict of either column: its letter, the path it was renamed from, and
 * how similar the two are (0 when it is no rename).
 */
type StagedRow = readonly [string, string | null, number]

/**
 * What a mode makes a path, for a rename pair that must not cross kinds: the
 * mode itself, but for the executable bit, which alone separates the two
 * regular modes and which git renames across. Only a regular file is scored
 * for similarity: a symlink is paired only with another symlink holding the
 * same bytes, since scoring one against a file would pair two unrelated things
 * by the bytes of a path.
 */
export function kindOf(mode: string): string {
  return mode === EXECUTABLE_MODE ? REGULAR_MODE : mode
}

/**
 * Every path HEAD's tree holds, with its mode and blob id.
 *
 * Null rather than an empty map when HEAD resolves to nothing: a repository
 * before its first commit is a different thing from one whose commit is empty,
 * and git says so ("No commits yet").
 *
 * Resolved through the revision parser so a HEAD detached onto a tag peels to
 * the commit it names, rather than being read as a tree it does not have.
 */
export async function headEntries(repo: Repo): Promise<Tree | null> {
  let head: string
  try {
    head = await resolveCommit(repo, 'HEAD')
  } catch (err) {
    if (err instanceof AmbiguousArgumentError) return null
    throw err
  }
  return commitEntries(repo, head)
}

/**
 * Pair an add with a delete holding byte-identical content.
 *
 * Costs a map rather than a read, so it runs first and takes every pair it can
 * before anything is fetched. Keyed by kind as well as content, because a
 * symlink and a regular file that happen to share bytes are not a rename of
 * each other, while a moved symlink is exactly one.
 */
function exactRenames(
  adds: readonly string[],
  deletes: readonly string[],
  oids: ReadonlyMap<string, string>,
  kinds: ReadonlyMap<string, string>,
): [string, string][] {
  const key = (path: string): string | undefined => {
    const oid = oids.get(path)
    return oid === undefined ? undefined : `${kinds.get(path) ?? ''}:${oid}`
  }
  const sources = new Map<string, string>()
  for (const path of deletes) {
    const held = key(path)
    if (held !== undefined && !sources.has(held)) sources.set(held, path)
  }
  const taken = new Set<string>()
  const pairs: [string, string][] = []
  for (const path of adds) {
    const held = key(path)
    const origin = held === undefined ? undefined : sources.get(held)
    if (origin !== undefined && !taken.has(origin)) {
      taken.add(origin)
      pairs.push([path, origin])
    }
  }
  return pairs
}

/**
 * Pair the rest by how much content they still have in common.
 *
 * This is what makes a move that also edited the file read as one rename instead
 * of an add beside a delete. It costs a read of both sides of every candidate
 * pair, which is why git bounds the matrix and stops trying rather than slow
 * down on a large rewrite; the same bound is kept here so the answer agrees with
 * git's on the trees where git gives up.
 */
async function contentRenames(
  repo: Repo,
  adds: readonly string[],
  deletes: readonly string[],
  oids: ReadonlyMap<string, string>,
  threshold: number = RENAME_THRESHOLD,
): Promise<[string, string, number][]> {
  if (
    adds.length === 0 ||
    deletes.length === 0 ||
    adds.length * deletes.length > MAX_RENAME_FILES ** 2
  ) {
    return []
  }
  const blobs = new Map<string, Uint8Array>()
  const load = async (oid: string): Promise<Uint8Array> => {
    const held = blobs.get(oid)
    if (held !== undefined) return held
    const blob = await readBlobBytes(repo, oid)
    blobs.set(oid, blob)
    return blob
  }
  const candidates: [number, string, string][] = []
  for (const old of deletes) {
    const oldOid = oids.get(old)
    if (oldOid === undefined) continue
    const source = await load(oldOid)
    for (const fresh of adds) {
      const newOid = oids.get(fresh)
      if (newOid === undefined) continue
      const score = similarityScore(source, await load(newOid))
      // Negative score so the strongest pair sorts first while paths still
      // tie-break in ascending order, which is what makes two equally similar
      // candidates resolve the same way on every run.
      if (score >= threshold) candidates.push([-score, fresh, old])
    }
  }
  // Python is `candidates.sort()`, a code-point tuple sort, so the paths
  // tie-break by code point rather than ICU collation. The comment above
  // promises the same resolution on every run; that only holds if both
  // trees break the tie the same way.
  candidates.sort(
    (a, b) => a[0] - b[0] || compareCodePoints(a[1], b[1]) || compareCodePoints(a[2], b[2]),
  )
  const takenNew = new Set<string>()
  const takenOld = new Set<string>()
  const pairs: [string, string, number][] = []
  for (const [score, fresh, old] of candidates) {
    if (takenNew.has(fresh) || takenOld.has(old)) continue
    takenNew.add(fresh)
    takenOld.add(old)
    pairs.push([fresh, old, -score])
  }
  return pairs
}

/**
 * Fold an add and a delete of the same file into one rename.
 *
 * Two passes, git's own order: identical content first, then what is merely
 * similar enough. Both pair within one kind, and only the second is limited to
 * regular files: a moved symlink is a rename git reports as one. Each rename
 * carries its similarity, 100 for identical content.
 */
export async function pairRenames(
  repo: Repo,
  staged: ReadonlyMap<string, string>,
  oids: ReadonlyMap<string, string>,
  kinds: ReadonlyMap<string, string>,
  threshold: number = RENAME_THRESHOLD,
): Promise<Map<string, StagedRow>> {
  const pick = (letter: string): string[] =>
    [...staged.entries()]
      .filter(([path, held]) => held === letter && kinds.has(path))
      .map(([path]) => path)
      .sort(compareCodePoints)
  const adds = pick(ADDED)
  const deletes = pick(DELETED)
  const pairs: [string, string, number][] = exactRenames(adds, deletes, oids, kinds).map(
    ([fresh, old]) => [fresh, old, 100],
  )
  const matchedNew = new Set(pairs.map(([fresh]) => fresh))
  const matchedOld = new Set(pairs.map(([, old]) => old))
  const scored = (side: string[]): string[] => side.filter((p) => kinds.get(p) === REGULAR_MODE)
  pairs.push(
    ...(await contentRenames(
      repo,
      scored(adds.filter((p) => !matchedNew.has(p))),
      scored(deletes.filter((p) => !matchedOld.has(p))),
      oids,
      threshold,
    )),
  )
  const paired = new Map(
    pairs.map(([fresh, old, score]) => [fresh, [RENAMED, old, score] as StagedRow]),
  )
  const consumed = new Set(pairs.map(([, old]) => old))
  const out = new Map<string, StagedRow>()
  for (const [path, letter] of staged) {
    if (consumed.has(path)) continue
    out.set(path, paired.get(path) ?? [letter, null, 0])
  }
  return out
}

/**
 * Compare HEAD's tree with the index: what a commit would record, before an
 * add and a delete pair into a rename.
 *
 * Conflicted paths are excluded rather than compared. An unmerged path holds no
 * ordinary index entry, so comparing it against HEAD's tree would find the path
 * on one side only and call it deleted, which is the opposite of what is
 * happening to it. A path `add -N` put there is no part of a commit, so it reads
 * as one the index does not hold. Returns each changed path's letter, then the
 * blob id and the kind of each added and deleted path, which is what
 * `pairRenames` takes. Mirrors Python's `staged_letters`.
 */
function stagedLetters(
  head: ReadonlyMap<string, TreeEntry> | null,
  entries: ReadonlyMap<string, IndexEntry>,
  conflicts: ReadonlySet<string>,
): [Map<string, string>, Map<string, string>, Map<string, string>] {
  const tree = head ?? new Map<string, TreeEntry>()
  const held = new Map([...entries].filter(([, entry]) => !intentToAdd(entry)))
  const staged = new Map<string, string>()
  const oids = new Map<string, string>()
  const kinds = new Map<string, string>()
  for (const [path, entry] of held) {
    const recorded = tree.get(path)
    if (recorded === undefined) {
      staged.set(path, ADDED)
      oids.set(path, entry.oid)
      kinds.set(path, kindOf(entry.mode.toString(8)))
    } else if (kindOf(recorded.mode) !== kindOf(entry.mode.toString(8))) {
      // A file, a link and a gitlink are kinds of entry; the executable bit is
      // not one.
      staged.set(path, TYPE_CHANGED)
    } else if (recorded.oid !== entry.oid || Number.parseInt(recorded.mode, 8) !== entry.mode) {
      staged.set(path, MODIFIED)
    }
  }
  for (const [path, recorded] of tree) {
    if (held.has(path) || conflicts.has(path)) continue
    staged.set(path, DELETED)
    oids.set(path, recorded.oid)
    kinds.set(path, kindOf(recorded.mode))
  }
  return [staged, oids, kinds]
}

/** The two-letter code for each unmerged path. */
function conflictCodes(conflicts: ReadonlyMap<string, ConflictedEntry>): Map<string, string> {
  const codes = new Map<string, string>()
  for (const [path, entry] of conflicts) {
    const key = [entry.ancestor !== null, entry.this !== null, entry.other !== null].join(',')
    codes.set(path, CONFLICT_CODES[key] ?? 'UU')
  }
  return codes
}

/**
 * Whether the executable bit moved since the path was staged.
 *
 * git tracks exactly one permission bit and only the owner's copy of it:
 * `chmod 744` is a modification and `chmod 645` is not, pinned against git 2.47.
 * Nothing is claimed when the mount reports no mode at all, which is most of
 * them; a backend that has no permissions to report would otherwise make every
 * executable file look changed.
 */
function modeDiffers(entry: IndexEntry, info: FileStat): boolean {
  if (info.mode === null || kindOf(entry.mode.toString(8)) !== REGULAR_MODE) return false
  return Boolean(entry.mode & 0o100) !== Boolean(info.mode & 0o100)
}

/**
 * Whether a working-tree file differs from what the index staged.
 *
 * A size the mount already reported settles most of it for free, since an edit
 * that keeps the byte count is the exception. When the sizes agree, the
 * fingerprint the entry kept settles it if the mount still stats the same one:
 * git skips the read the same way, trusting the stat data it cached. A mount
 * that keeps listings may have answered the walk from one as old as the
 * listing, so its stat is asked again of the backend first. Otherwise the
 * file is read and hashed, because that is the only thing that actually
 * answers the question.
 *
 * A recorded size of zero is read as "not stated" rather than "empty", because
 * that is what mirage writes for an entry it restored from a tree without
 * reading the blob. Trusting it would report every tracked file as modified the
 * moment anything was unstaged. Nothing is lost: a genuinely empty file falls
 * through to the hash and compares equal there.
 */
async function differs(
  repo: Repo,
  vfs: Files,
  worktree: PathSpec,
  path: string,
  entry: IndexEntry,
  info: FileStat,
  mounts: MountView | undefined,
): Promise<boolean> {
  if (modeDiffers(entry, info) || sizedApart(entry, info)) return true
  const where = worktree.join(path)
  if (unchanged(entry, info)) {
    const now = await current(vfs, where, info, mounts)
    if (now !== null && (modeDiffers(entry, now) || sizedApart(entry, now))) return true
    if (now !== null && unchanged(entry, now)) return false
  }
  let data: Uint8Array
  try {
    data = await entryBytes(vfs, where, info)
  } catch (err) {
    if (isMissingPath(err) || isEnotdir(err) || isEisdir(err)) return true
    // git counts a file it cannot read as changed; a command that needs its
    // bytes then refuses it (UnhashableFileError).
    if (isEacces(err)) return true
    throw err
  }
  const oid = await git.hashBlob({ object: data })
  return oid.oid !== entry.oid
}

/**
 * The row a kept fingerprint is judged by: the walk's own where the mount keeps
 * no listings, since the backend answered it; the backend's own stat where it
 * does, since a kept listing may be older than the file. Null when the backend
 * has none or refuses it. Mirrors Python's `_current`.
 */
async function current(
  vfs: Files,
  where: PathSpec,
  info: FileStat,
  mounts: MountView | undefined,
): Promise<FileStat | null> {
  if (mounts?.keepsListings?.(where.virtual) !== true) return info
  try {
    return await lstat(vfs, where, true)
  } catch (err) {
    if (!isEacces(err)) throw err
    logger.debug?.(`git: no fresh stat of ${where.virtual}: ${String(err)}`)
    return null
  }
}

/** Whether a stated size settles the file as changed. Mirrors Python's `_sized_apart`. */
function sizedApart(entry: IndexEntry, info: FileStat): boolean {
  return info.size !== null && entry.size !== 0 && info.size !== entry.size
}

/** What changed in the repository a gitlink records, and the commit it has out. */
export interface EmbeddedChange {
  /** The long format's words for it: `new commits, modified content`. */
  readonly note: string
  /** The embedded repository's HEAD, the recorded commit on an unborn branch. */
  readonly head: string
}

/**
 * Whether a row of an embedded repository's status is untracked content: an
 * untracked path, or a gitlink of its own whose repository has only that.
 */
function untracked(row: StatusRow): boolean {
  return row.indexStatus === UNTRACKED || row.embedded === 'untracked content'
}

/**
 * What `--ignore-submodules` leaves out, all of it for a bare one. A value git
 * gives no meaning is git's own fatal.
 *
 * @param fl parsed flags
 * @param fallback the answer without the option
 */
export function ignoredSubmodules(fl: FlagView, fallback: string): string {
  const spelled = fl.occurrences('ignore_submodules').at(-1)
  if (spelled === undefined) return fallback
  const when = typeof spelled[1] === 'string' ? spelled[1] : IGNORE_ALL
  if (![IGNORE_NONE, IGNORE_UNTRACKED, IGNORE_DIRTY, IGNORE_ALL].includes(when))
    throw new GitError(`bad --ignore-submodules argument: ${when}`)
  return when
}

/**
 * The paths that are a submodule wherever two sides hold them. One that is a
 * file on the other side changed its type, which is no change of the
 * submodule's own: `--ignore-submodules` keeps it (git 2.50.1).
 */
export function submodulePaths(
  before: ReadonlyMap<string, TreeEntry>,
  after: ReadonlyMap<string, TreeEntry>,
): Set<string> {
  const linked = (entry: TreeEntry | undefined): boolean =>
    entry === undefined || entry.mode === GITLINK_MODE
  const paths = new Set([...before.keys(), ...after.keys()])
  return new Set([...paths].filter((path) => linked(before.get(path)) && linked(after.get(path))))
}

/**
 * What changed in the repository a gitlink records, as git's long format
 * names it: commits past the recorded one, then modified and untracked
 * content. Null when nothing did, or no repository is there.
 */
export async function embeddedChange(
  outer: Repo,
  vfs: Files,
  path: string,
  recorded: string,
  ignored: string,
): Promise<EmbeddedChange | null> {
  const location = await embeddedLocation(vfs, outer.location.worktree.join(path))
  if (location === null) return null
  // On an unborn branch it has no commit to differ by (git 2.50.1).
  const head = (await embeddedHead(vfs, location)) ?? recorded
  const moved = head === recorded ? [] : ['new commits']
  if (ignored === IGNORE_DIRTY) return moved.length === 0 ? null : { note: moved.join(', '), head }
  // Only what the session sees counts, and a repository nested in this one
  // reports its content as git's recursive status does.
  const [all] = await collect(
    await openRepo(vfs, location, null),
    vfs,
    ignored === IGNORE_UNTRACKED ? UNTRACKED_NO : UNTRACKED_NORMAL,
    false,
    [],
    new Map(),
    ignored,
    null,
    false,
  )
  const rows = all.filter((row) => readerOf(vfs).visible(row.path))
  const notes = [
    ...moved,
    ...(rows.some((row) => row.indexStatus !== IGNORED && !untracked(row))
      ? ['modified content']
      : []),
    ...(rows.some((row) => untracked(row) || row.embedded?.includes('untracked content') === true)
      ? ['untracked content']
      : []),
  ]
  return notes.length === 0 ? null : { note: notes.join(', '), head }
}

/**
 * Compare the index with the working tree: what is not staged yet.
 *
 * A 160000 entry records another repository's HEAD, and what stands at the
 * name is a directory. With `embedded`, a gitlink whose repository is there
 * reads modified when that repository moved past the recorded commit or has
 * changes of its own, as git's status says, and what changed is kept there;
 * without it, or with no repository there (a submodule never checked out), a
 * gitlink reads unchanged, which keeps a branch switch from being refused over
 * a file that was never missing. `ignored` is what `--ignore-submodules` leaves
 * out; for all of it no gitlink's repository is read.
 *
 * An entry git takes as it is (`assumed`) reads unchanged, whatever stands
 * there. One `add -N` made reads added while anything stands there, a repository
 * of its own too, whose HEAD is all a diff shows.
 *
 * With `refreshed`, a file that had to be read and matched its entry gets an
 * entry keeping its fingerprint there, as git refreshes a stat it had to look
 * behind; a caller that writes the index keeps them, so the next comparison
 * skips the read.
 */
export async function workChanges(
  repo: Repo,
  vfs: Files,
  worktree: PathSpec,
  entries: ReadonlyMap<string, IndexEntry>,
  found: WorkTree,
  embedded: Map<string, EmbeddedChange> | null = null,
  ignored: string = IGNORE_NONE,
  refreshed: Map<string, StagedEntry> | null = null,
): Promise<Map<string, string>> {
  const changes = new Map<string, string>()
  const mounts = mountView(vfs)
  for (const [path, entry] of entries) {
    if (assumed(entry)) continue
    if (intentToAdd(entry)) {
      const linked = entry.mode === GITLINK
      if (linked && ignored === IGNORE_ALL) continue
      const there =
        found.files.has(path) || (linked && (await lstat(vfs, worktree.join(path))) !== null)
      changes.set(path, there ? ADDED : DELETED)
      if (linked && embedded !== null && found.repos.includes(path)) {
        const change = await embeddedChange(repo, vfs, path, entry.oid, IGNORE_DIRTY)
        if (change !== null) embedded.set(path, { ...change, note: '' })
      }
      continue
    }
    if (entry.mode === Number.parseInt(GITLINK_MODE, 8)) {
      if (embedded === null || ignored === IGNORE_ALL) continue
      if (found.files.has(path)) changes.set(path, TYPE_CHANGED)
      if (!found.repos.includes(path)) continue
      const change = await embeddedChange(repo, vfs, path, entry.oid, ignored)
      if (change === null) continue
      changes.set(path, MODIFIED)
      embedded.set(path, change)
      continue
    }
    const info = found.files.get(path)
    if (info === undefined) changes.set(path, DELETED)
    // A symlink and a file holding its target text hash alike.
    else if ((info.type === FileType.SYMLINK) !== ((entry.mode & 0o170000) === SYMLINK)) {
      changes.set(path, TYPE_CHANGED)
    } else if (await differs(repo, vfs, worktree, path, entry, info, mounts)) {
      changes.set(path, MODIFIED)
    } else if (
      refreshed !== null &&
      info.fingerprint !== null &&
      info.fingerprint !== '' &&
      !unchanged(entry, info)
    ) {
      // Kept only when the backend still gives the walk's fingerprint once the
      // bytes are read, so it describes the bytes hashed.
      const after = await stillStats(vfs, worktree.join(path), info, mounts)
      if (after !== null) refreshed.set(path, withFingerprint(entry, after))
    }
  }
  return changes
}

/** The submodules the index holds. */
export function gitlinks(state: IndexState): Set<string> {
  const linked = [...state.entries].filter(
    ([, entry]) => entry.mode === Number.parseInt(GITLINK_MODE, 8),
  )
  return new Set(linked.map(([path]) => path))
}

/**
 * What a commit would record, path to mode and id: the index without its
 * conflict stages and what `add -N` put there.
 */
export function stagedEntries(state: IndexState): Tree {
  const entries = indexEntries(state)
  for (const [path, entry] of state.entries) if (intentToAdd(entry)) entries.delete(path)
  return entries
}

/**
 * The index as the side the work tree is compared with.
 *
 * An `add -N` entry stands for nothing there, so its file reads as added. With
 * the file gone git shows the entry itself, an empty blob, as deleted (git
 * 2.50.1).
 *
 * @param state the index as read
 * @param work the work tree's side, none for the index alone
 */
export function indexEntries(
  state: IndexState,
  work: ReadonlyMap<string, TreeEntry> = new Map(),
): Tree {
  const entries = new Map<string, TreeEntry>()
  for (const [path, entry] of state.entries) {
    if (work.has(path) && intentToAdd(entry) && !assumed(entry)) continue
    entries.set(path, { oid: entry.oid, mode: entry.mode.toString(8).padStart(6, '0') })
  }
  return entries
}

/**
 * A working-tree file as an entry, its blob held on the repo for this
 * invocation only, as git writes nothing to compare one. Mirrors Python's
 * `_hashed`.
 */
async function hashed(repo: Repo, vfs: Files, path: string, info: FileStat): Promise<TreeEntry> {
  let data: Uint8Array
  try {
    data = await entryBytes(vfs, repo.location.worktree.join(path), info)
  } catch (err) {
    if (!isEacces(err)) throw err
    throw new UnhashableFileError(path, fsStrerror(err) ?? 'Permission denied')
  }
  const { oid } = await git.hashBlob({ object: data })
  repo.held.set(oid, data)
  return { oid, mode: entryMode(info).toString(8).padStart(6, '0') }
}

/**
 * The working tree as entries, for the side `git diff` compares.
 *
 * The index stands for every file the walk found unchanged; a modified file is
 * hashed. Untracked files are not part of it. A path the index holds only as
 * conflict stages is the file standing there, if any: what a revision is
 * compared with, while the index side leaves it out (git shows a combined diff
 * there, which is not offered). The pathspecs narrow the walk; an entry
 * it did not go to reads as gone, for the caller to drop. `ignored` is what
 * `--ignore-submodules` leaves out, untracked files in one by default (git
 * 2.50.1). The sides are noted as `shownEntries` notes a tree's, so a blob an
 * allowed file holds reads there whatever else stores those bytes.
 * Mirrors Python's work_entries.
 */
export async function workEntries(
  repo: Repo,
  vfs: Files,
  state: IndexState,
  patterns: readonly PathPattern[] = [],
  ignored: string = IGNORE_UNTRACKED,
): Promise<Tree> {
  const tracked = new Set([...state.entries.keys(), ...state.conflicts.keys()])
  const found = await scan(
    vfs,
    repo.location,
    tracked,
    UNTRACKED_NO,
    false,
    patterns,
    null,
    undefined,
    false,
    gitlinks(state),
    false,
    ignored === IGNORE_ALL,
  )
  const embedded = new Map<string, EmbeddedChange>()
  const changes = await workChanges(
    repo,
    vfs,
    repo.location.worktree,
    state.entries,
    found,
    embedded,
    ignored,
  )
  const entries = indexEntries(state)
  for (const path of state.conflicts.keys()) {
    if (found.files.has(path)) changes.set(path, MODIFIED)
  }
  for (const [path, code] of changes) {
    // A gitlink reads as the commit its repository has out, marked dirty
    // when that repository has changes of its own, as git diff shows it.
    const moved = embedded.get(path)
    if (moved !== undefined) {
      const dirty = moved.note.includes('content') ? DIRTY : ''
      entries.set(path, { oid: `${moved.head}${dirty}`, mode: GITLINK_MODE })
      continue
    }
    const info = found.files.get(path)
    if (info === undefined) {
      // An added folder that holds no commit stays as the index has it.
      if (code !== ADDED) entries.delete(path)
      continue
    }
    entries.set(path, await hashed(repo, vfs, path, info))
  }
  return shownEntries(repo, entries)
}

/**
 * The kind and blob id of each path the work tree added and each it lost, which
 * a rename there pairs by. None unless it did both, which takes an `add -N`: any
 * other new file is untracked. A gitlink pairs with nothing, since what `add -N`
 * records is no commit, nor does a file that cannot be read. Mirrors Python's
 * `_work_ends`.
 */
async function workEnds(
  repo: Repo,
  vfs: Files,
  state: IndexState,
  found: WorkTree,
  unstaged: ReadonlyMap<string, string>,
): Promise<Map<string, readonly [string, string]>> {
  const ends = new Map<string, readonly [string, string]>()
  const letters = new Set(unstaged.values())
  if (!letters.has(ADDED) || !letters.has(DELETED)) return ends
  const entries = indexEntries(state)
  for (const [path, letter] of unstaged) {
    const info = found.files.get(path)
    let end = entries.get(path)
    if (letter === ADDED && info !== undefined) {
      try {
        end = await hashed(repo, vfs, path, info)
      } catch (err) {
        if (!(err instanceof UnhashableFileError)) throw err
        logger.debug?.(`git: ${path} is paired with nothing: ${String(err)}`)
        continue
      }
    }
    if (end !== undefined && end.mode !== GITLINK_MODE) ends.set(path, [kindOf(end.mode), end.oid])
  }
  return ends
}

/**
 * Assemble one row per path from the three comparisons.
 *
 * A path can appear in both the staged and unstaged mappings, and that is the
 * point of carrying two columns: it is one row reading `MM`, not two rows.
 *
 * Sorting is per group, not overall, which is git's own order: everything
 * tracked sorts together (an unmerged path among the rest, verified against git
 * 2.47), and untracked paths follow as their own sorted block however they
 * collate against the tracked ones.
 */
function merge(
  staged: ReadonlyMap<string, StagedRow>,
  unstaged: ReadonlyMap<string, StagedRow>,
  conflicts: ReadonlyMap<string, string>,
  untracked: readonly string[],
): StatusEntry[] {
  const rows: StatusEntry[] = []
  const paths = [...new Set([...staged.keys(), ...unstaged.keys(), ...conflicts.keys()])].sort(
    compareCodePoints,
  )
  for (const path of paths) {
    const code = conflicts.get(path)
    if (code !== undefined) {
      rows.push({
        path,
        indexStatus: code.charAt(0),
        treeStatus: code.charAt(1),
        original: null,
        unmerged: true,
      })
      continue
    }
    const [letter, origin] = staged.get(path) ?? [UNCHANGED, null]
    const [tree, moved] = unstaged.get(path) ?? [UNCHANGED, null]
    rows.push({ path, indexStatus: letter, treeStatus: tree, original: origin ?? moved })
  }
  for (const path of [...untracked].sort(compareCodePoints)) {
    rows.push({ path, indexStatus: UNTRACKED, treeStatus: UNTRACKED, original: null })
  }
  return rows
}

/**
 * One path's status before renames pair, as the row `status` hands over.
 *
 * An added and a deleted path stay two rows, so a hide drops either alone and
 * the renderer pairs only the renames the session sees. Mirrors Python's
 * `StatusRow`.
 */
export interface StatusRow {
  /** Where it sits in the session's tree. */
  readonly path: PathSpec
  /** Git's repository-relative name; a collapsed untracked directory ends in `/`. */
  readonly name: string
  /** HEAD against the index, `?` untracked and `!` ignored. */
  readonly indexStatus: string
  /** The index against the working tree. */
  readonly treeStatus: string
  /** The kind and blob id of a staged add or delete, which a rename pairs by. */
  readonly end: readonly [string, string] | null
  /** Whether the two letters are a conflict code. */
  readonly unmerged: boolean
  /** What changed in the repository a gitlink records, as `EmbeddedChange.note`. */
  readonly embedded?: string
  /** `end` for the working tree's own add or delete. */
  readonly treeEnd?: readonly [string, string] | undefined
}

/**
 * The status entries the rows a session sees make, renames paired. Mirrors
 * Python's `assembled`.
 */
export async function assembled(
  repo: Repo,
  shown: readonly StatusRow[],
  threshold: number | null = RENAME_THRESHOLD,
): Promise<StatusEntry[]> {
  const staged = new Map<string, string>()
  const unstaged = new Map<string, string>()
  const conflicts = new Map<string, string>()
  const untracked: string[] = []
  const ignored: string[] = []
  for (const row of shown) {
    if (row.indexStatus === UNTRACKED) untracked.push(row.name)
    else if (row.indexStatus === IGNORED) ignored.push(row.name)
    else if (row.unmerged) conflicts.set(row.name, row.indexStatus + row.treeStatus)
    else {
      if (row.indexStatus !== UNCHANGED) staged.set(row.name, row.indexStatus)
      if (row.treeStatus !== UNCHANGED) unstaged.set(row.name, row.treeStatus)
    }
  }
  const paired = async (
    letters: ReadonlyMap<string, string>,
    endOf: (row: StatusRow) => readonly [string, string] | null | undefined,
  ): Promise<Map<string, StagedRow>> => {
    if (threshold === null)
      return new Map([...letters].map(([path, letter]) => [path, [letter, null, 0]]))
    const oids = new Map<string, string>()
    const kinds = new Map<string, string>()
    for (const row of shown) {
      const end = endOf(row)
      if (end == null) continue
      kinds.set(row.name, end[0])
      oids.set(row.name, end[1])
    }
    return pairRenames(repo, letters, oids, kinds, threshold)
  }
  const notes = new Map(
    shown.flatMap((row) => (row.embedded === undefined ? [] : [[row.name, row.embedded] as const])),
  )
  const rows = merge(
    await paired(staged, (row) => row.end),
    await paired(unstaged, (row) => row.treeEnd),
    conflicts,
    untracked,
  ).map((row) => {
    const note = notes.get(row.path)
    return note === undefined ? row : { ...row, embedded: note }
  })
  for (const path of ignored.sort(compareCodePoints))
    rows.push({ path, indexStatus: IGNORED, treeStatus: IGNORED, original: null })
  return rows
}

/**
 * Everything `status` reports, in one pass over the three sources. `ignored` is
 * what `--ignore-submodules` leaves out; without the option, untracked files that
 * are not reported are not in a gitlink's repository either (git 2.47.3). `index`
 * is the index, null to read the file. `renames` reads each new file where one is
 * gone, so that `assembled` can pair the two.
 */
export async function collect(
  repo: Repo,
  vfs: Files,
  mode: string,
  showIgnored = false,
  patterns: readonly PathPattern[] = [],
  embedded: Map<string, EmbeddedChange> | null = null,
  ignored: string = IGNORE_NONE,
  index: IndexState | null = null,
  renames = true,
): Promise<[StatusRow[], IndexState, boolean]> {
  const state = index ?? (await readIndex(repo, vfs))
  const head = await headEntries(repo)
  const [staged, oids, kinds] = stagedLetters(head, state.entries, new Set(state.conflicts.keys()))
  // The walk collapses a directory holding nothing tracked into `dir/`, and
  // which directories those are is the session's view of the index: one whose
  // only tracked file is hidden reads as untracked, as it would in a checkout
  // of what the session sees.
  const tracked = new Set([
    ...visibleEntries(repo.location, state.entries).keys(),
    ...visibleEntries(repo.location, state.conflicts).keys(),
  ])
  const found = await scan(
    vfs,
    repo.location,
    tracked,
    mode,
    showIgnored,
    patterns,
    null,
    undefined,
    false,
    gitlinks(state),
    false,
    ignored === IGNORE_ALL,
  )
  const unstaged = await workChanges(
    repo,
    vfs,
    repo.location.worktree,
    state.entries,
    found,
    embedded,
    ignored,
  )
  if (ignored === IGNORE_ALL)
    for (const path of submodulePaths(head ?? new Map(), stagedEntries(state))) staged.delete(path)
  const ends = renames ? await workEnds(repo, vfs, state, found, unstaged) : null
  const at = (name: string): PathSpec => repo.location.worktree.join(rstripSlash(name))
  const row = (
    name: string,
    indexStatus: string,
    treeStatus: string,
    end: readonly [string, string] | null = null,
    unmerged = false,
  ): StatusRow => ({ path: at(name), name, indexStatus, treeStatus, end, unmerged })
  const rows: StatusRow[] = []
  for (const [name, code] of conflictCodes(state.conflicts))
    rows.push(row(name, code.charAt(0), code.charAt(1), null, true))
  for (const name of [...new Set([...staged.keys(), ...unstaged.keys()])].sort(compareCodePoints)) {
    const oid = oids.get(name)
    const kind = kinds.get(name)
    const made = row(
      name,
      staged.get(name) ?? UNCHANGED,
      unstaged.get(name) ?? UNCHANGED,
      oid !== undefined && kind !== undefined ? [kind, oid] : null,
    )
    const note = embedded?.get(name)?.note ?? ''
    rows.push({ ...made, treeEnd: ends?.get(name), ...(note === '' ? {} : { embedded: note }) })
  }
  for (const name of found.untracked) rows.push(row(name, UNTRACKED, UNTRACKED))
  for (const name of found.ignored) rows.push(row(name, IGNORED, IGNORED))
  return [rows, state, head === null]
}
