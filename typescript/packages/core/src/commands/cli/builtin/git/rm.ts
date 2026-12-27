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

import type { ConfigClient } from '../../../../core/api/base.ts'
import {
  goesInto,
  leftOut,
  matched,
  pathBase,
  pathspecPatterns,
  pathspecSelects,
  repoRelative,
  stemOf,
  visibleEntries,
} from './pathspec.ts'
import { type PathSpec, FileType } from '../../../../types.ts'
import { IOResult } from '../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import {
  ADDED,
  DELETED,
  embeddedChange,
  headEntries,
  MODIFIED,
  TYPE_CHANGED,
  workChanges,
} from './changes.ts'
import { GIT_DIR, GITLINK, IGNORE_NONE } from './constants.ts'
import { followGitfile } from './discover.ts'
import { embeddedLocation } from './embedded.ts'
import {
  GitError,
  NoPathspecRemoveError,
  NotRecursiveError,
  PathspecError,
  RemovalRefusedError,
  RemovePathError,
  SparsePathsError,
  SubmoduleLinkError,
} from './errors.ts'
import { assumed, intentToAdd, readIndex, skipWorktree, writeIndex } from './index_file.ts'
import {
  blockingAncestor,
  isLink,
  lstat,
  readNames,
  refuseMount,
  removeEmptyParents,
  removeFile,
  removeTree,
  statOf,
} from './io.ts'

import type { Repo } from './repo.ts'
import { refuseRuledUnder } from './restore.ts'
import { checkRules, ruledUnder } from './seen.ts'
import { opened } from './session.ts'
import {
  absorb,
  accounted,
  checkModules,
  editSection,
  stageModules,
  submodules,
} from './submodules.ts'
import type { TreeEntry } from './tree.ts'
import type {
  IndexEntry,
  IndexState,
  PathPattern,
  RepoLocation,
  StagedEntry,
  WorkTree,
} from './types.ts'
import type { Files } from '../../../../workspace/files.ts'
import { checkSwitches, requireVfs } from './util.ts'
import { scan, UNTRACKED_NO } from './worktree.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { encodeText } from '../../../../shell/bytes.ts'

const UNSTAGED_MODULES = 'please stage your changes to .gitmodules or stash them to proceed'

/** The parsed shape of a `git rm` invocation. */
export interface RmFlags {
  /** `-r`, allow a directory operand. */
  readonly recursive: boolean
  /** `--cached`, unstage only and keep the file. */
  readonly cached: boolean
  /** `-f`, remove even over uncommitted changes. */
  readonly force: boolean
  /** `-q`, print no `rm` line per path. */
  readonly quiet: boolean
  /** `--ignore-unmatch`, an operand naming nothing is not an error. */
  readonly ignoreUnmatch: boolean
  /** `--sparse`, remove skip-worktree entries too. */
  readonly sparse?: boolean
}

/** Read the raw rm flag kwargs into a frozen struct. */
function parseFlags(fl: FlagView): RmFlags {
  return {
    recursive: fl.asBool('r'),
    cached: fl.asBool('cached'),
    force: fl.asBool('force'),
    quiet: fl.asBool('quiet'),
    ignoreUnmatch: fl.asBool('ignore_unmatch'),
    sparse: fl.asBool('sparse'),
  }
}

/**
 * Which tracked paths the pathspecs remove, in index order.
 *
 * Every pathspec is checked before anything is removed, which is git's order
 * too: a line with one bad pathspec removes nothing. A directory is refused
 * without `-r` rather than expanded, a wildcard that crosses one is not, and a
 * pathspec that names nothing tracked is a fatal unless `--ignore-unmatch` says
 * otherwise. An untracked file is "nothing tracked": git has nothing to remove
 * it from. The skip-worktree entries, which `skipped` names, stay.
 */
export function select(
  patterns: readonly PathPattern[],
  tracked: ReadonlySet<string>,
  flags: RmFlags,
  skipped: ReadonlySet<string> = new Set(),
): string[] {
  const selected = new Set<string>()
  for (const pattern of patterns) {
    if (pattern.exclude === true) continue
    const met = matched(tracked, pattern)
    if (met.size === 0 && !flags.ignoreUnmatch) throw new PathspecError(pattern.typed)
    const hits = [...met].filter((path) => !skipped.has(path))
    if (!flags.recursive && hits.some((path) => goesInto(path, pattern))) {
      throw new NotRecursiveError(pattern.typed)
    }
    for (const path of hits) selected.add(path)
  }
  return [...selected].filter((path) => !leftOut(path, patterns)).sort(compareCodePoints)
}

/**
 * The selected paths as `rm` goes through them, each with whether it is a
 * submodule: an unmerged one once for each of its stages, or for the first alone
 * where a pathspec spells it (git 2.50.1).
 */
function listed(
  state: IndexState,
  patterns: readonly PathPattern[],
  selected: readonly string[],
): [string, boolean][] {
  const spelled = new Set(patterns.filter((p) => p.exclude !== true).map((p) => p.path))
  return selected.flatMap((path) => {
    const stages = state.conflicts.get(path)
    const held =
      stages === undefined
        ? [state.entries.get(path) ?? null]
        : [stages.ancestor, stages.this, stages.other]
    const found = held.flatMap((entry): [string, boolean][] =>
      entry === null ? [] : [[path, entry.mode === GITLINK]],
    )
    return spelled.has(path) ? found.slice(0, 1) : found
  })
}

/**
 * Which absent paths a link above them is only hiding.
 *
 * git lstats a tracked path to decide whether it still has local work to lose,
 * and that lstat resolves every component above the file, so a symlink standing
 * where a directory was does not hide the file: it points the check at whatever
 * lies at the other end, which is some other file entirely and therefore a
 * local change. The walk answers the opposite way on purpose, because git's own
 * diff refuses to follow a leading link and reports the path deleted, which is
 * why `git status` says `D` here and `git rm` still refuses. Nothing is
 * compared: two files agreeing byte for byte are still two files, and git
 * refuses that case too. Pinned against git 2.50.1.
 *
 * @param vfs the session's files
 * @param worktree absolute virtual path of the working tree root
 * @param paths the selected paths that hold an index entry
 * @param missing what the walk said about each path
 */
export async function shadowed(
  vfs: Files,
  worktree: PathSpec,
  paths: readonly string[],
  missing: ReadonlyMap<string, string>,
): Promise<Set<string>> {
  const found = new Set<string>()
  for (const path of paths) {
    if (missing.get(path) !== DELETED) continue
    if ((await blockingAncestor(vfs, worktree, path)) === null) continue
    if (await vfs.exists(worktree.join(path))) found.add(path)
  }
  return found
}

/**
 * What would be lost with a submodule's folder: anything in it that is not in the
 * commit the index records, whatever the settings that quiet `status` say, and
 * all of it where that cannot be told. An empty folder holds nothing to lose.
 *
 * A `.git` folder is a change in itself, since the history in it would go too.
 * Pinned against git 2.50.1, except that git does not see new commits in a
 * repository whose `.git` folder the same line has moved; here they are refused
 * as in any other.
 */
async function submoduleChange(
  repo: Repo,
  vfs: Files,
  path: string,
  entry: IndexEntry,
): Promise<string | null> {
  const folder = repo.location.worktree.join(path)
  const info = await lstat(vfs, folder)
  if (info === null) return DELETED
  if (info.type !== FileType.DIRECTORY) return TYPE_CHANGED
  const own = await statOf(vfs, folder.join(GIT_DIR))
  if (own === null) return (await readNames(vfs, folder)).length > 0 ? MODIFIED : null
  if (own.type === FileType.DIRECTORY) return MODIFIED
  try {
    const inner = await embeddedLocation(vfs, folder)
    if (inner === null || !(await accounted(vfs, inner))) return MODIFIED
    const change = await embeddedChange(repo, vfs, path, entry.oid, IGNORE_NONE)
    return change === null ? null : MODIFIED
  } catch (err) {
    if (!(err instanceof GitError)) throw err
    return MODIFIED
  }
}

/**
 * Refuse a removal that would throw away uncommitted work.
 *
 * git's own three-way test per path: whether the index differs from HEAD, and
 * whether the working tree differs from the index. A path that differs both
 * ways is refused outright; one that differs one way is refused unless
 * `--cached` keeps the file. A file already gone from the working tree has no
 * local change to lose, which is what makes `git rm <deleted>` the way to stage
 * a deletion, and what `add -N` put there has nothing staged to lose. Pinned
 * against git 2.50.1.
 */
export async function refuseLostWork(
  repo: Repo,
  vfs: Files,
  tree: ReadonlyMap<string, TreeEntry>,
  entries: ReadonlyMap<string, IndexEntry>,
  found: WorkTree,
  paths: readonly string[],
  cached: boolean,
): Promise<void> {
  const chosen = new Map<string, IndexEntry>()
  for (const path of paths) {
    const entry = entries.get(path)
    if (entry !== undefined) chosen.set(path, entry)
  }
  const unstaged = await workChanges(repo, vfs, repo.location.worktree, chosen, found)
  for (const [path, entry] of chosen) {
    if (entry.mode !== GITLINK || intentToAdd(entry)) continue
    const change = await submoduleChange(repo, vfs, path, entry)
    if (change !== null) unstaged.set(path, change)
  }
  const hidden = await shadowed(vfs, repo.location.worktree, paths, unstaged)
  const both: string[] = []
  const staged: string[] = []
  const local: string[] = []
  for (const path of paths) {
    const entry = chosen.get(path)
    if (entry === undefined) continue
    const code = unstaged.get(path)
    const gone =
      code === DELETED ||
      (assumed(entry) && (await lstat(vfs, repo.location.worktree.join(path))) === null)
    if (gone && !hidden.has(path)) continue
    if (cached && intentToAdd(entry)) continue
    const recorded = tree.get(path)
    const stagedChanges =
      recorded?.oid !== entry.oid || Number.parseInt(recorded.mode, 8) !== entry.mode
    const localChanges = [ADDED, MODIFIED, TYPE_CHANGED].includes(code ?? '') || hidden.has(path)
    if (localChanges && stagedChanges) both.push(path)
    else if (!cached) {
      if (stagedChanges) staged.push(path)
      if (localChanges) local.push(path)
    }
  }
  if (both.length > 0 || staged.length > 0 || local.length > 0) {
    throw new RemovalRefusedError(both, staged, local)
  }
}

/**
 * Delete every selected path from the working tree, and say whether
 * `.gitmodules` is now to be staged.
 *
 * A submodule's folder goes with everything in it, and its section in
 * `.gitmodules` with it. The folders above it stay, and a file standing where it
 * was is always fatal.
 *
 * A directory standing where a tracked file was is the one deletion a mount
 * cannot make: `unlink` is not the call that empties a tree, and git reports
 * the strerror rather than removing what it never tracked. It reports it in
 * index order and only while nothing has been deleted yet; once one path is
 * gone the rest of the loop tolerates a failure and the line still succeeds.
 * That is git's own rule rather than a reading of it, and it is observable both
 * ways: `git rm slot z.txt` is fatal with the index untouched, while
 * `git rm a.txt slot` exits 0 with both entries unstaged and the directory
 * still on disk. Pinned against git 2.50.1.
 *
 * A tracked symlink to a directory is not this case and must not be read as
 * one: it is removed as the link it is, which is why the namespace is asked
 * before the type.
 *
 * @param vfs the session's files
 * @param repo the opened repository
 * @param state the index
 * @param listed the paths to delete, in index order, each with whether it is a
 *   submodule
 * @param warned what the verb says on stderr, added to
 */
export async function clearWorktree(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  listed: readonly [string, boolean][],
  warned: string[],
): Promise<boolean> {
  const { worktree } = repo.location
  let removed = false
  const edited = new Set<string>()
  for (const [path, submodule] of listed) {
    const absolute = worktree.join(path)
    if (submodule) {
      const info = await lstat(vfs, absolute)
      if (info !== null) {
        if (info.type !== FileType.DIRECTORY) throw new GitError(`could not remove '${path}'`)
        await removeTree(vfs, absolute)
      }
      removed = true
      // An unmerged path is here once for each of its stages.
      if (!edited.has(path) && (await editSection(vfs, repo, state, path, null, warned)))
        edited.add(path)
      continue
    }
    if (!(await isLink(vfs, absolute))) {
      const info = await statOf(vfs, absolute)
      if (info !== null && info.type === FileType.DIRECTORY) {
        if (!removed) throw new RemovePathError(path)
        continue
      }
    }
    await removeFile(vfs, absolute)
    await removeEmptyParents(vfs, absolute, worktree)
    removed = true
  }
  return edited.size > 0
}

/**
 * Ask the rules about everything a line removes, before any of it goes: each path,
 * and everything in a submodule.
 */
async function admit(
  vfs: Files,
  location: RepoLocation,
  selected: readonly string[],
  modules: readonly string[],
): Promise<void> {
  for (const path of selected) checkRules(location, path)
  for (const path of modules)
    if (ruledUnder(location, path))
      await refuseRuledUnder(vfs, location, location.worktree.join(path))
}

/**
 * Refuse a submodule git could not take away: one reached through a link, one
 * whose `.git` file leads nowhere, or, as mirage's own rule, one holding a mount.
 * `--cached` leaves the folder itself alone.
 */
async function checkSubmodules(
  vfs: Files,
  worktree: PathSpec,
  paths: readonly string[],
  cached: boolean,
): Promise<void> {
  for (const path of paths) {
    const folder = worktree.join(path)
    const above = await blockingAncestor(vfs, worktree, path)
    if (above !== null && (await isLink(vfs, above)))
      throw new SubmoduleLinkError(
        path,
        above.virtual.slice(rstripSlash(worktree.virtual).length + 1),
      )
    const info = above === null ? await lstat(vfs, folder) : null
    if (info === null) continue
    if (info.type === FileType.SYMLINK && !cached) throw new SubmoduleLinkError(path, path)
    if (info.type !== FileType.DIRECTORY) continue
    if (!cached) refuseMount(vfs, folder)
    const own = await statOf(vfs, folder.join(GIT_DIR))
    if (own !== null && own.type !== FileType.DIRECTORY)
      await followGitfile(vfs, folder.join(GIT_DIR), `${path}/${GIT_DIR}`, true)
  }
}

/**
 * Remove paths from the index, and from the working tree too.
 *
 * `--cached` leaves the file where it is and only stops tracking it. Without
 * `-f` a path carrying uncommitted work is refused rather than deleted, which is
 * the one check that makes the verb safe to hand an agent: there is no reflog
 * here to recover a file from.
 */
export async function rm(
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  const vfs = requireVfs(ctx)
  checkSwitches(ctx, texts)
  const flags = parseFlags(fl)
  if (texts.length === 0) throw new NoPathspecRemoveError()
  const repo = await opened(ctx, fl, !flags.cached)
  const state = await readIndex(repo, vfs)
  const tracked = new Set([
    ...visibleEntries(repo.location, state.entries).keys(),
    ...visibleEntries(repo.location, state.conflicts).keys(),
  ])
  const start = pathBase(repo.location)
  const here = repoRelative(repo.location, start, '.')
  const modules = submodules(state)
  // `in/` names a submodule too, which the index holds as `in`.
  const patterns = pathspecPatterns(repo.location, start, texts, here).map((pattern) => {
    const path = stemOf(pattern.path)
    return modules.has(path) ? { ...pattern, path } : pattern
  })
  const skipped = new Set(
    [...state.entries]
      .filter(([, entry]) => flags.sparse !== true && skipWorktree(entry))
      .map(([path]) => path),
  )
  const linked = [...modules]
    .filter((path) => tracked.has(path) && !skipped.has(path) && pathspecSelects(path, patterns))
    .sort(compareCodePoints)
  const chosen = [
    ...new Set(listed(state, patterns, linked).flatMap(([path, module]) => (module ? [path] : []))),
  ]
  if (chosen.length > 0) await checkModules(vfs, repo, state, UNSTAGED_MODULES)
  const selected = select(patterns, tracked, flags, skipped)
  const named = listed(state, patterns, selected)
  const hits = new Map(
    patterns
      .filter((pattern) => pattern.exclude !== true)
      .map((pattern) => [pattern, [...matched(tracked, pattern)]]),
  )
  // git names an exclusion too where nothing but such entries is matched.
  const alone = [...hits.values()].every((found) => found.every((path) => skipped.has(path)))
  const sparse = patterns.filter((pattern) => {
    const found = hits.get(pattern)
    if (found === undefined) return alone
    return found.length > 0 && found.every((path) => skipped.has(path))
  })
  const warned: string[] = []
  const advised = sparse.length > 0 && !flags.ignoreUnmatch
  if (advised)
    warned.push(`${new SparsePathsError(sparse.map((pattern) => pattern.typed)).message}\n`)
  let printed = ''
  let staged = new Map<string, StagedEntry>()
  try {
    await checkSubmodules(vfs, repo.location.worktree, chosen, flags.cached)
    if (chosen.length > 0 && !flags.cached) {
      // Before any history moves, which a refusal would not undo.
      await admit(vfs, repo.location, selected, chosen)
      await absorb(vfs, repo, state, chosen, warned)
    }
    if (!flags.force) {
      const entries = new Map(state.entries)
      for (const path of linked) {
        // git compares an unmerged path with our side of it, where that is a
        // submodule.
        const ours = state.conflicts.get(path)?.this ?? null
        if (ours?.mode === GITLINK) entries.set(path, ours)
      }
      const checkable = named.flatMap(([path]) => (entries.has(path) ? [path] : []))
      const walked = await scan(vfs, repo.location, tracked, UNTRACKED_NO, false, patterns)
      const tree = (await headEntries(repo)) ?? new Map<string, TreeEntry>()
      await refuseLostWork(repo, vfs, tree, entries, walked, checkable, flags.cached)
    }
    if (chosen.length === 0 && !flags.cached) await admit(vfs, repo.location, selected, chosen)
    if (!flags.quiet) printed = named.map(([path]) => `rm '${path}'\n`).join('')
    if (!flags.cached && (await clearWorktree(vfs, repo, state, named, warned)))
      staged = await stageModules(vfs, repo, state)
  } catch (err) {
    // git prints these lines before it deletes anything, so a deletion that
    // fails leaves them printed.
    if (err instanceof GitError) {
      err.report = printed
      err.warned = warned.join('')
    }
    throw err
  }
  // Last, because the deletions above can fail: git writes the index only
  // once the working tree is done with, so a refused deletion leaves the
  // entry staged exactly as it stood rather than staging a removal that
  // never happened.
  await writeIndex(repo, staged, selected)
  return [
    printed === '' ? null : encodeText(printed),
    new IOResult({
      exitCode: advised ? 1 : 0,
      stderr: warned.length === 0 ? null : encodeText(warned.join('')),
    }),
  ]
}
