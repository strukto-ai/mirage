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

import { resolvedRefs } from './history.ts'
import { exists } from './io.ts'
import { HEAD } from './constants.ts'
import type { ConfigClient } from '../../../../core/api/base.ts'
import {
  wildcard,
  pathspecSelects,
  pathspecPatterns,
  namedFile,
  visibleEntries,
} from './pathspec.ts'
import { IOResult } from '../../../../io/types.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { headEntries, workChanges } from './changes.ts'
import { requireDirectory } from './discover.ts'
import {
  RevisionAndFilenameError,
  AmbiguousArgumentError,
  BareResetError,
  GitError,
  InvalidPathError,
  RevisionResetError,
} from './errors.ts'
import { SKIP_WORKTREE } from './index_codec.ts'
import { readIndex, writeIndex } from './index_file.ts'
import type { Repo } from './repo.ts'
import { opened } from './session.ts'
import { resolveCommit } from './revparse.ts'
import { treeEntries, resolveTree, validPath, type Tree, type TreeEntry } from './tree.ts'
import { splitMarked, MARKER, checkSwitches, startPoint, requireVfs } from './util.ts'
import { scan, UNTRACKED_NO } from './worktree.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import type { StagedEntry } from './types.ts'

const UNSTAGED_HEADER = 'Unstaged changes after reset:'

/**
 * The revision a line resets the index from, null for HEAD, and the pathspecs it
 * is limited to.
 *
 * Only the first word is looked at: it is the revision, or else a path that is a
 * pattern or stands in the working tree. git takes every word after it for a
 * path, and one that matches nothing resets nothing (git 2.50.1). A revision
 * with no path moves HEAD, which this build does not.
 */
async function operands(
  ctx: Context,
  repo: Repo,
  start: string,
  texts: readonly string[],
): Promise<[string | null, readonly string[]]> {
  const [before, after] = splitMarked(texts, ctx.argv ?? [])
  const word = before[0]
  if (word === undefined) return [null, after]
  const rest = [...before.slice(1), ...after]
  const alone = (ctx.argv ?? []).includes(MARKER) && before.length === 1
  const there =
    word !== '' && !alone && (await exists(repo.vfs, namedFile(repo.location, start, word)))
  let commit = ''
  try {
    if (rest.length > 0) await resolveTree(repo, word)
    else commit = await resolveCommit(repo, word)
  } catch (err) {
    if (!(err instanceof GitError)) throw err
    if (alone) {
      const kind = rest.length > 0 ? 'tree' : 'revision'
      throw new GitError(`Failed to resolve '${word}' as a valid ${kind}.`)
    }
    if (!there && !wildcard(word)) throw new AmbiguousArgumentError(word)
    return [null, [word, ...rest]]
  }
  if (there) throw new RevisionAndFilenameError(word)
  if (rest.length > 0) return [word, rest]
  if (commit !== (await resolvedRefs(repo)).get(HEAD)) throw new RevisionResetError(word)
  return [null, []]
}

/** The files a revision's tree holds, HEAD's for null and nothing on an unborn branch. */
async function recorded(repo: Repo, source: string | null): Promise<Tree> {
  if (source === null) return (await headEntries(repo)) ?? new Map<string, TreeEntry>()
  return treeEntries(repo, await resolveTree(repo, source))
}

/**
 * An index entry putting a path back to what HEAD records.
 *
 * The stat fields are zeroed for the same reason staging zeroes them: a mount
 * serves none of them meaningfully, and git reads a zeroed entry as one whose
 * cache it should not trust rather than as a corrupt one. The size is zero
 * because the blob was never read; every reader here takes that as "not stated".
 *
 * @param held the entry it takes the place of, which passes on a skip-worktree
 *   mark and no other (git 2.50.1)
 */
export function restored(oid: string, mode: number, held?: StagedEntry): StagedEntry {
  return { oid, mode, size: 0, marks: (held?.marks ?? 0) & SKIP_WORKTREE }
}

/**
 * Put the index back to what HEAD records, staging nothing.
 *
 * The working tree is never touched: this is `git reset` in its default mixed
 * mode, which unstages. `--hard` is deliberately not offered, because it
 * destroys uncommitted work and there is no reflog here to recover it from.
 *
 * A pathspec limits the reset to those paths, which is how a single file is
 * unstaged, and lets a revision before it say what they are put back to.
 *
 * An entry that says so already is left as it is, marks and all.
 */
export async function reset(
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  const vfs = requireVfs(ctx)
  checkSwitches(ctx, texts)
  const repo = await opened(ctx, fl)
  if (fl.asPath('work_tree') === undefined && repo.location.bare === true)
    throw new BareResetError()
  await requireDirectory(vfs, repo.location)
  const start = startPoint(fl).virtual
  const [source, pathspecs] = await operands(ctx, repo, start, texts)
  const patterns = pathspecPatterns(repo.location, start, pathspecs)
  const state = await readIndex(repo, vfs)
  const tree = await recorded(repo, source)
  const names = new Set([
    ...visibleEntries(repo.location, tree).keys(),
    ...visibleEntries(repo.location, state.entries).keys(),
    ...visibleEntries(repo.location, state.conflicts).keys(),
  ])
  const selected = [...names].filter(
    (name) => patterns.length === 0 || pathspecSelects(name, patterns),
  )
  const staged = new Map<string, StagedEntry>()
  const removed: string[] = []
  for (const name of selected.sort(compareCodePoints)) {
    const entry = tree.get(name)
    const held = state.entries.get(name)
    if (entry === undefined) {
      removed.push(name)
      continue
    }
    const mode = Number.parseInt(entry.mode, 8)
    if (held?.oid === entry.oid && held.mode === mode) continue
    if (!validPath(name, entry.mode)) {
      throw new InvalidPathError(
        [name],
        [new GitError(`make_cache_entry failed for path '${name}'`)],
      )
    }
    staged.set(name, restored(entry.oid, mode, held))
  }
  // The tree is walked before the index is written, so a work tree past its
  // walk_limit leaves the index as it was.
  const tracked = new Set(visibleEntries(repo.location, state.entries).keys())
  for (const name of removed) tracked.delete(name)
  for (const name of staged.keys()) tracked.add(name)
  const found = await scan(vfs, repo.location, tracked, UNTRACKED_NO)
  await writeIndex(repo, staged, removed)
  const after = await readIndex(repo, vfs)
  const unstaged = await workChanges(
    repo,
    vfs,
    repo.location.worktree,
    visibleEntries(repo.location, after.entries),
    found,
  )
  if (unstaged.size === 0 || fl.asBool('quiet')) return [null, new IOResult()]
  const lines = [UNSTAGED_HEADER]
  // Python is `sorted(unstaged.items())`, a tuple sort: path then letter.
  // A bare .sort() here compared `${path},${letter}` instead, which orders
  // `a+b` before `a` because ',' outranks '+'.
  const entries = [...unstaged.entries()].sort(
    (a, b) => compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1]),
  )
  for (const [path, letter] of entries) lines.push(`${letter}\t${path}`)
  return [encodeText(lines.map((line) => `${line}\n`).join('')), new IOResult()]
}
