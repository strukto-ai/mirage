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
  repoRelative,
  visibleEntries,
} from './pathspec.ts'
import { type PathSpec, FileType } from '../../../../types.ts'
import { IOResult } from '../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { ADDED, DELETED, headEntries, MODIFIED, TYPE_CHANGED, workChanges } from './changes.ts'
import {
  GitError,
  NoPathspecRemoveError,
  NotRecursiveError,
  PathspecError,
  RemovalRefusedError,
  RemovePathError,
  SparsePathsError,
} from './errors.ts'
import { assumed, intentToAdd, readIndex, skipWorktree, writeIndex } from './index_file.ts'
import { blockingAncestor, isLink, lstat, removeEmptyParents, removeFile, statOf } from './io.ts'

import type { Repo } from './repo.ts'
import { opened } from './session.ts'
import type { TreeEntry } from './tree.ts'
import type { IndexEntry, PathPattern, WorkTree } from './types.ts'
import type { Files } from '../../../../workspace/files.ts'
import { checkSwitches, requireVfs } from './util.ts'
import { scan, UNTRACKED_NO } from './worktree.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { encodeText } from '../../../../shell/bytes.ts'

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
  const hidden = await shadowed(vfs, repo.location.worktree, paths, unstaged)
  const both: string[] = []
  const staged: string[] = []
  const local: string[] = []
  for (const [path, entry] of chosen) {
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
 * Delete every selected path from the working tree.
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
 * @param worktree absolute virtual path of the working tree root
 * @param selected the paths to delete, in index order
 * @param lines the `rm` lines already printed, for a refusal to carry on stdout
 *   the way git prints them anyway
 */
export async function clearWorktree(
  vfs: Files,
  worktree: PathSpec,
  selected: readonly string[],
  lines: string,
): Promise<void> {
  let removed = false
  for (const path of selected) {
    const absolute = worktree.join(path)
    if (!(await isLink(vfs, absolute))) {
      const info = await statOf(vfs, absolute)
      if (info !== null && info.type === FileType.DIRECTORY) {
        if (!removed) throw new RemovePathError(path, lines)
        continue
      }
    }
    await removeFile(vfs, absolute)
    await removeEmptyParents(vfs, absolute, worktree)
    removed = true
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
  const patterns = pathspecPatterns(repo.location, start, texts, here)
  const skipped = new Set(
    [...state.entries]
      .filter(([, entry]) => flags.sparse !== true && skipWorktree(entry))
      .map(([path]) => path),
  )
  const selected = select(patterns, tracked, flags, skipped)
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
  let warned = ''
  if (sparse.length > 0 && !flags.ignoreUnmatch)
    warned = `${new SparsePathsError(sparse.map((pattern) => pattern.typed)).message}\n`
  const lines = flags.quiet ? '' : selected.map((path) => `rm '${path}'\n`).join('')
  try {
    if (!flags.force) {
      const checkable = selected.filter((path) => state.entries.has(path))
      const walked = await scan(vfs, repo.location, tracked, UNTRACKED_NO, false, patterns)
      const tree = (await headEntries(repo)) ?? new Map<string, TreeEntry>()
      await refuseLostWork(repo, vfs, tree, state.entries, walked, checkable, flags.cached)
    }
    if (!flags.cached) {
      await clearWorktree(vfs, repo.location.worktree, selected, lines)
    }
  } catch (err) {
    if (err instanceof GitError) err.warned = warned
    throw err
  }
  // Last, because the deletions above can fail: git writes the index only
  // once the working tree is done with, so a refused deletion leaves the
  // entry staged exactly as it stood rather than staging a removal that
  // never happened.
  await writeIndex(repo, new Map(), selected)
  return [
    lines === '' ? null : encodeText(lines),
    new IOResult({
      exitCode: warned === '' ? 0 : 1,
      stderr: warned === '' ? null : encodeText(warned),
    }),
  ]
}
