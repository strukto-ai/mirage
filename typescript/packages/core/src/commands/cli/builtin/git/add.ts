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

import git from 'isomorphic-git'

import type { ConfigClient } from '../../../../core/api/base.ts'
import {
  folderPattern,
  leftOut,
  matched,
  matches,
  pathspecPatterns,
  spelledOut,
  stemOf,
  under,
  unmet,
  visibleEntries,
} from './pathspec.ts'

import { fsStrerror, isEacces } from '../../../../errors/fs.ts'
import { IOResult } from '../../../../io/types.ts'
import { FileType, type FileStat, type PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../types.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import {
  BeyondLinkError,
  GitError,
  IgnoredPathsError,
  NothingSpecifiedError,
  PathspecError,
  SparsePathsError,
  SubmodulePathspecError,
  UnbornEmbeddedError,
  UnindexableFileError,
  UnknownPathspecError,
} from './errors.ts'
import { embeddedHead, embeddedLocation } from './embedded.ts'
import { INTENT_TO_ADD } from './index_codec.ts'
import {
  assumed,
  intentToAdd,
  readIndex,
  skipWorktree,
  stillStats,
  writeIndex,
  withFingerprint,
} from './index_file.ts'
import { entryBytes, isLink, lstat } from './io.ts'

import { configValues, repoArgs, type Repo } from './repo.ts'
import { opened } from './session.ts'
import {
  EXECUTABLE,
  GITLINK,
  OWNER_EXECUTE,
  REGULAR,
  SYMLINK,
  UNTRACKED_ALL,
  UNTRACKED_NO,
} from './constants.ts'
import type {
  IndexEntry,
  IndexState,
  PathPattern,
  RepoLocation,
  StagedEntry,
  WorkTree,
} from './types.ts'
import type { Files } from '../../../../workspace/files.ts'
import { checkSwitches, gitBool, startPoint, requireVfs } from './util.ts'
import { scan } from './worktree.ts'
import { mountView } from '../../../builtin/utils/links.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

/** The parsed shape of a `git add` invocation. */
interface AddFlags {
  /** `-A`, stage every change in the working tree. */
  readonly every: boolean
  /** `-u`, stage changes to tracked files only. */
  readonly update: boolean
  /** `-f`, stage a path an ignore rule covers. */
  readonly force: boolean
  /** `-v`, name each path as it is staged. */
  readonly verbose: boolean
  /** `-N`, record a new path without its content. */
  readonly intent: boolean
  /** `--sparse`, refuse no skip-worktree entry. */
  readonly sparse: boolean
}

/** Read the raw add flag kwargs into a frozen struct. */
function parseFlags(fl: FlagView): AddFlags {
  return {
    every: fl.asBool('all'),
    update: fl.asBool('update'),
    force: fl.asBool('force'),
    verbose: fl.asBool('verbose'),
    intent: fl.asBool('intent_to_add'),
    sparse: fl.asBool('sparse'),
  }
}

/** The mode git would record for a working-tree file. */
export function entryMode(info: FileStat): number {
  if (info.type === FileType.SYMLINK) return SYMLINK
  return info.mode !== null && (info.mode & OWNER_EXECUTE) !== 0 ? EXECUTABLE : REGULAR
}

/**
 * An index entry for a file just written into the object database.
 *
 * The entry keeps the mount's fingerprint of the file, taken before it was
 * read, where git caches the stat it hashes past next time (`withFingerprint`).
 * Times stay zero, because a mount serves none git could hold a later stat
 * against; that is not a corrupt entry but what git calls a smudged one, which
 * it re-hashes rather than trusts.
 */
function stagedEntry(oid: string, info: FileStat, size: number): StagedEntry {
  return withFingerprint({ oid, mode: entryMode(info), size }, info)
}

/**
 * What stands at the path a pathspec spells out, null for a pattern and for a
 * rooted path after the top magic, which names nothing here.
 */
async function standing(
  vfs: Files,
  location: RepoLocation,
  pattern: PathPattern,
): Promise<FileStat | null> {
  if (!spelledOut(pattern) || pattern.path.startsWith('/')) return null
  const info = await lstat(vfs, location.worktree.join(pattern.path))
  if (info === null || info.type === FileType.DIRECTORY) return info
  return pattern.path.endsWith('/') ? null : info
}

/** Whether a path goes through a symlink, which git tracks as itself. */
async function throughLink(vfs: Files, location: RepoLocation, path: string): Promise<boolean> {
  const steps = path.split('/').slice(0, -1)
  for (let depth = steps.length; depth > 0; depth--) {
    if (await isLink(vfs, location.worktree.join(steps.slice(0, depth).join('/')))) return true
  }
  return false
}

/**
 * Which tracked paths `-u` operands select, and the operands that match only
 * skip-worktree entries, which `skipped` names.
 *
 * `-u` restages what the index already holds, so an operand narrows that set
 * rather than adding to it: an untracked file under one is still not staged. git
 * tells two misses apart and so does this. An operand naming nothing at all is a
 * fatal about the pathspec, and one naming something the working tree has but
 * the index does not is a fatal about git not knowing it. Pinned against git
 * 2.50.1.
 */
async function updateScope(
  vfs: Files,
  location: RepoLocation,
  tracked: ReadonlySet<string>,
  skipped: ReadonlySet<string>,
  patterns: readonly PathPattern[],
): Promise<[Set<string>, string[]]> {
  const met: PathPattern[] = []
  const selected = new Set<string>()
  const sparse: string[] = []
  for (const pattern of patterns) {
    if (pattern.exclude === true) continue
    const hits = matched(tracked, pattern)
    if (hits.size > 0) met.push(pattern)
    else if ((await standing(vfs, location, pattern)) === null) {
      throw new PathspecError(pattern.typed)
    }
    if (hits.size > 0 && [...hits].every((path) => skipped.has(path))) sparse.push(pattern.typed)
    for (const path of hits) selected.add(path)
  }
  const unknown = unmet(patterns, met)
  if (unknown.length > 0) throw new UnknownPathspecError(unknown, true)
  return [new Set([...selected].filter((path) => !leftOut(path, patterns))), sparse]
}

/**
 * The paths some pathspecs stage, the ones they unstage, the ones git refuses
 * because an ignore rule covers them, and the pathspecs that match only
 * skip-worktree entries, which `skipped` names.
 *
 * A pathspec that names nothing in either the working tree or the index is git's
 * fatal, and so is a pattern with only ignored files to match. Naming an ignored
 * file outright is a different refusal, which leaves the rest of the line
 * staged: expanding a directory quietly leaves its ignored files alone, because
 * asking for a directory is not asking for the things in it that were excluded
 * (git 2.50.1).
 */
async function resolve(
  vfs: Files,
  location: RepoLocation,
  patterns: readonly PathPattern[],
  found: WorkTree,
  tracked: ReadonlySet<string>,
  skipped: ReadonlySet<string>,
  linked: ReadonlySet<string>,
  force: boolean,
): Promise<[Set<string>, Set<string>, string[], string[]]> {
  const repos = new Set(found.repos)
  const wanted = new Set([...tracked, ...found.untracked.map(stemOf)])
  const addable = [...found.files.keys(), ...found.repos].filter(
    (path) => (force || wanted.has(path)) && ![...linked].some((at) => under(path, at)),
  )
  const lost = [...tracked].filter(
    (path) => !found.files.has(path) && !linked.has(path) && !repos.has(path),
  )
  const stage = new Set<string>()
  const remove = new Set<string>()
  const ignored: string[] = []
  const sparse: string[] = []
  // A repository of its own is matched as the directory git lists.
  const listed = (path: string): string => (repos.has(path) ? `${path}/` : path)
  for (const pattern of patterns) {
    if (pattern.exclude === true) continue
    const operand = pattern.typed
    const target = stemOf(pattern.path)
    let stopped: string[] = []
    if (spelledOut(pattern)) {
      // A path inside an embedded repository is that repository's to stage:
      // git refuses it under a gitlink the index holds and passes over it
      // otherwise (git 2.47.3).
      const gitlink = [...linked, ...found.repos.filter((at) => tracked.has(at))].find((at) =>
        under(target, at),
      )
      if (gitlink !== undefined) throw new SubmodulePathspecError(operand, gitlink)
      if (!force) stopped = found.caught.filter((at) => at === target || under(target, at))
    }
    const hits = addable.filter((path) => matches(listed(path), pattern))
    const gone = matched(lost, pattern)
    const met = [...hits, ...gone]
    if (met.length > 0 && met.every((path) => skipped.has(path))) sparse.push(operand)
    for (const path of hits) stage.add(path)
    for (const path of gone) remove.add(path)
    // A path that stands with nothing to stage is no mistake: an empty
    // folder, a submodule never checked out, what `.git` holds.
    if (hits.length === 0 && gone.size === 0) {
      if ((await standing(vfs, location, pattern)) === null) throw new PathspecError(operand)
      if (stopped.length === 0 && (await throughLink(vfs, location, target))) {
        throw new BeyondLinkError(operand)
      }
    }
    ignored.push(...stopped)
  }
  const kept = (path: string): boolean => !leftOut(listed(path), patterns)
  return [new Set([...stage].filter(kept)), new Set([...remove].filter(kept)), ignored, sparse]
}

/**
 * Hash the staged paths into blobs, leaving the index to the caller.
 *
 * Returns the entries to write and what `-v` prints, in git's order: first the
 * paths the index already held whose content or mode changed, a removal among
 * them, then the new paths, each group sorted. A path restaged unchanged is not
 * named (pinned against git 2.50).
 *
 * With `intent` a new path is recorded with no content, and one the index holds
 * keeps what it has, though a changed one is named (git 2.50.1).
 */
export async function stageChanges(
  repo: Repo,
  vfs: Files,
  entries: ReadonlyMap<string, IndexEntry>,
  found: WorkTree,
  stage: ReadonlySet<string>,
  remove: ReadonlySet<string>,
  intent = false,
): Promise<[Map<string, StagedEntry>, string[]]> {
  const staged = new Map<string, StagedEntry>()
  const changed: [string, string][] = []
  const added: string[] = []
  const mounts = mountView(vfs)
  for (const path of [...stage].sort(compareCodePoints)) {
    const before = entries.get(path)
    if (found.repos.includes(path)) {
      // git records an embedded repository as a gitlink to the commit it
      // has out, and adds nothing when it has none.
      const location = await embeddedLocation(vfs, repo.location.worktree.join(path))
      const head = location === null ? null : await embeddedHead(vfs, location)
      if (head === null) throw new UnbornEmbeddedError(path)
      if (intent) {
        if (before !== undefined) continue
        added.push(path)
        staged.set(path, await intended(repo, GITLINK))
        continue
      }
      if (before === undefined) added.push(path)
      else if (before.oid !== head || before.mode !== GITLINK) changed.push([path, 'add'])
      staged.set(path, { oid: head, mode: GITLINK, size: 0 })
      continue
    }
    const info = found.files.get(path)
    if (info === undefined) continue
    if (intent && before === undefined) {
      added.push(path)
      staged.set(path, await intended(repo, entryMode(info)))
      continue
    }
    let data: Uint8Array
    try {
      data = await entryBytes(vfs, repo.location.worktree.join(path), info)
    } catch (err) {
      if (!isEacces(err)) throw err
      throw new UnindexableFileError(
        path,
        fsStrerror(err) ?? 'Permission denied',
        before !== undefined,
      )
    }
    if (intent && before !== undefined) {
      const { oid } = await git.hashBlob({ object: data })
      if (before.oid !== oid || before.mode !== entryMode(info)) changed.push([path, 'add'])
      continue
    }
    const oid = await git.writeBlob({ ...repoArgs(repo), blob: data })
    const kept =
      info.fingerprint === null ||
      info.fingerprint === '' ||
      (await stillStats(vfs, repo.location.worktree.join(path), info, mounts)) !== null
        ? info
        : info.with({ fingerprint: null })
    const entry = stagedEntry(oid, kept, data.length)
    if (before === undefined) added.push(path)
    else if (before.oid !== entry.oid || before.mode !== entry.mode) changed.push([path, 'add'])
    staged.set(path, entry)
  }
  for (const path of remove) changed.push([path, 'remove'])
  changed.sort((a, b) => compareCodePoints(a[0], b[0]))
  return [
    staged,
    [
      ...changed.map(([path, verb]) => `${verb} '${path}'`),
      ...added.map((path) => `add '${path}'`),
    ],
  ]
}

/** The entry `-N` records: the empty blob, marked as no content yet. */
async function intended(repo: Repo, mode: number): Promise<StagedEntry> {
  const oid = await git.writeBlob({ ...repoArgs(repo), blob: new Uint8Array() })
  return { oid, mode, size: 0, marks: INTENT_TO_ADD }
}

/**
 * The gitlinks the index holds whose directory still stands: one with no
 * repository there (a submodule never checked out) stays as the index has
 * it, and one whose directory is gone is staged as deleted, as git does.
 */
async function standingGitlinks(
  vfs: Files,
  location: RepoLocation,
  state: IndexState,
  tracked: ReadonlySet<string>,
): Promise<Set<string>> {
  const standing = new Set<string>()
  for (const path of tracked) {
    if (state.entries.get(path)?.mode !== GITLINK) continue
    // lstat: a link or a file put in its place is a change to stage.
    if ((await lstat(vfs, location.worktree.join(path)))?.type === FileType.DIRECTORY)
      standing.add(path)
  }
  return standing
}

/**
 * Restage every path the index holds from the working tree.
 *
 * What `add -u` does with no pathspec and `commit -a` does first: a modified
 * file is hashed again, a deleted one leaves the index, and an untracked one
 * stays untracked, as does an entry git takes as it is. `state` is updated to
 * match; the caller writes the returned entries and removals with `writeIndex`
 * once it means to keep them.
 */
export async function stageTracked(
  repo: Repo,
  vfs: Files,
  state: IndexState,
): Promise<[Map<string, StagedEntry>, Set<string>]> {
  const tracked = new Set(visibleEntries(repo.location, state.entries).keys())
  const found = await scan(vfs, repo.location, tracked, UNTRACKED_NO)
  const present = new Set([...found.files.keys(), ...found.repos])
  const linked = await standingGitlinks(vfs, repo.location, state, tracked)
  for (const path of settled(state)) tracked.delete(path)
  const kept = new Set([...tracked].filter((path) => present.has(path)))
  const removed = new Set([...tracked].filter((path) => !present.has(path) && !linked.has(path)))
  const [staged] = await stageChanges(repo, vfs, state.entries, found, kept, removed)
  for (const path of removed) state.entries.delete(path)
  for (const [path, entry] of staged) state.entries.set(path, { path, ...entry, stage: 0 })
  return [staged, removed]
}

/** The paths whose entry git takes as it is, which nothing restages. */
function settled(state: IndexState): Set<string> {
  return new Set([...state.entries].filter(([, entry]) => assumed(entry)).map(([path]) => path))
}

/**
 * Stage working-tree content into the index.
 *
 * Every path is hashed and written as a loose object, then recorded in the
 * index. Staging a path that is gone records the removal instead, which is what
 * makes `git add <deleted>` and `git add -A` stage a deletion without a separate
 * verb.
 *
 * `-A` and `-u` both narrow to the pathspecs when any are given, and differ in
 * what they will stage: `-A` takes untracked files too, `-u` only what the index
 * already holds.
 */
export async function add(
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  const vfs = requireVfs(ctx)
  checkSwitches(ctx, texts)
  const parsed = parseFlags(fl)
  if (texts.length === 0 && !parsed.every && !parsed.update) throw new NothingSpecifiedError()
  const repo: Repo = await opened(ctx, fl, true)
  const state = await readIndex(repo, vfs)
  const tracked = new Set([
    ...visibleEntries(repo.location, state.entries).keys(),
    ...visibleEntries(repo.location, state.conflicts).keys(),
  ])
  const skipped = new Set(
    [...state.entries].filter(([, entry]) => skipWorktree(entry)).map(([path]) => path),
  )
  const typed = pathspecPatterns(repo.location, startPoint(fl).virtual, texts)
  const patterns = typed.length > 0 ? typed : [folderPattern('')]
  // `-f` walks ignored directories too, as git enters them for it.
  const gitlinks = new Set([...tracked].filter((path) => state.entries.get(path)?.mode === GITLINK))
  const found = await scan(
    vfs,
    repo.location,
    tracked,
    UNTRACKED_ALL,
    parsed.force,
    patterns,
    null,
    undefined,
    false,
    gitlinks,
  )
  const present = new Set([...found.files.keys(), ...found.repos])
  const linked = await standingGitlinks(vfs, repo.location, state, tracked)
  if (parsed.sparse) {
    // Only what stands there is then matched (git 2.50.1).
    for (const path of skipped) if (!present.has(path)) tracked.delete(path)
    skipped.clear()
  }
  const missing = (path: string): boolean => !present.has(path) && !linked.has(path)
  let stage: Set<string>
  let remove: Set<string>
  let ignored: string[] = []
  let sparse: string[] = []
  if (parsed.update) {
    let scope = tracked
    if (texts.length > 0)
      [scope, sparse] = await updateScope(vfs, repo.location, tracked, skipped, patterns)
    stage = new Set([...scope].filter((path) => present.has(path)))
    remove = new Set([...scope].filter(missing))
  } else {
    ;[stage, remove, ignored, sparse] = await resolve(
      vfs,
      repo.location,
      patterns,
      found,
      tracked,
      skipped,
      linked,
      parsed.force,
    )
  }
  const kept = settled(state)
  if (parsed.intent)
    // Read only where `-v` has a changed one to name.
    for (const [path, entry] of state.entries)
      if (present.has(path) && (intentToAdd(entry) || !parsed.verbose)) kept.add(path)
  for (const path of kept) {
    stage.delete(path)
    remove.delete(path)
  }
  let warned =
    sparse.length > 0 && texts.length > 0 ? `${new SparsePathsError(sparse).message}\n` : ''
  const exitCode = warned !== '' || ignored.length > 0 ? 1 : 0
  const [staged, lines] = await stageChanges(
    repo,
    vfs,
    state.entries,
    found,
    stage,
    remove,
    parsed.intent,
  ).catch((err: unknown) => {
    if (err instanceof GitError) err.warned = warned
    throw err
  })
  await writeIndex(repo, staged, remove)
  const embedded = [...staged]
    .filter(([path, entry]) => entry.mode === GITLINK && !state.entries.has(path))
    .map(([path]) => path)
  if (ignored.length > 0) warned += `${new IgnoredPathsError(ignored).message}\n`
  warned += await embeddedWarnings(vfs, repo.location, embedded)
  const out = parsed.verbose && lines.length > 0 ? lines.map((line) => `${line}\n`).join('') : ''
  return [
    out === '' ? null : encodeText(out),
    new IOResult({
      exitCode,
      stderr: warned === '' ? null : encodeText(warned),
    }),
  ]
}

/**
 * git's warning for each embedded repository `add` records anew, with the
 * advice after the first unless `advice.addEmbeddedRepo` turns it off, and the
 * line saying how to turn it off unless that is already set (git 2.47.3).
 */
async function embeddedWarnings(
  vfs: Files,
  location: RepoLocation,
  paths: readonly string[],
): Promise<string> {
  if (paths.length === 0) return ''
  const values = await configValues(vfs, location, 'advice.addEmbeddedRepo')
  const advise = gitBool(values, 'advice.addembeddedrepo', true)
  return paths
    .map((path, i) => {
      const warning = `warning: adding embedded git repository: ${path}\n`
      if (i > 0 || !advise) return warning
      const hint = [
        "You've added another git repository inside your current repository.",
        'Clones of the outer repository will not contain the contents of',
        'the embedded repository and will not know how to obtain it.',
        'If you meant to add a submodule, use:',
        '',
        `\tgit submodule add <url> ${path}`,
        '',
        'If you added this path by mistake, you can remove it from the',
        'index with:',
        '',
        `\tgit rm --cached ${path}`,
        '',
        'See "git help submodule" for more information.',
        ...(values.length === 0
          ? ['Disable this message with "git config advice.addEmbeddedRepo false"']
          : []),
      ]
      return warning + hint.map((line) => (line === '' ? 'hint:\n' : `hint: ${line}\n`)).join('')
    })
    .join('')
}
