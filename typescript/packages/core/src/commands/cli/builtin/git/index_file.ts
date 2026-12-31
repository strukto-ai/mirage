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

import { ResolveIndexError } from './errors.ts'
import { eacces, isEacces } from '../../../../errors/fs.ts'
import {
  ASSUME_UNCHANGED,
  INTENT_TO_ADD,
  parseIndex,
  renderIndex,
  rowEntry,
  SKIP_WORKTREE,
  stagedRow,
} from './index_codec.ts'
import { exists, lstat, readOptional, rewriting, writeFile } from './io.ts'
import { visiblePath } from './pathspec.ts'
import { Digest } from '../../../../stdlib/hashlib.ts'

import type { Repo } from './repo.ts'
import type { ConflictedEntry, IndexEntry, IndexState, RepoLocation, StagedEntry } from './types.ts'
import type { FileStat, PathSpec } from '../../../../types.ts'
import type { MountView } from '../../../../view/types.ts'
import type { Files } from '../../../../workspace/files.ts'
import { getLogger } from '../../../../utils/log.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

const logger = getLogger('mirage.commands.cli.builtin.git.index_file')

const MERGE_HEAD = 'MERGE_HEAD'

/** Whether an entry is what `add -N` leaves: a path to be added, with no content yet. */
export function intentToAdd(entry: StagedEntry): boolean {
  return ((entry.marks ?? 0) & INTENT_TO_ADD) !== 0
}

/** Whether an entry is one a sparse checkout, or `--skip-worktree`, left out of the work tree. */
export function skipWorktree(entry: StagedEntry): boolean {
  return ((entry.marks ?? 0) & SKIP_WORKTREE) !== 0
}

/**
 * Whether git takes the file to be as the entry has it and never looks:
 * `update-index --skip-worktree`, which a sparse checkout sets too, or
 * `--assume-unchanged`.
 */
export function assumed(entry: StagedEntry): boolean {
  return ((entry.marks ?? 0) & (SKIP_WORKTREE | ASSUME_UNCHANGED)) !== 0
}

/**
 * The `dev` and `ino` an entry keeps a fingerprint as: the first eight bytes
 * of its SHA-1. Mirrors Python's `_kept`.
 */
function kept(fingerprint: string): readonly [number, number] {
  const digest = new Digest('sha1')
  digest.update(new TextEncoder().encode(fingerprint))
  const hex = digest.digest()
  return [Number.parseInt(hex.slice(0, 8), 16), Number.parseInt(hex.slice(8, 16), 16)]
}

/**
 * `entry` keeping what the mount says of the file it was read from or written
 * to, so a later comparison can find it unchanged unread.
 *
 * git caches a file's stat (device, inode, times, size) in its entry to the
 * same end. A mount has no inode or device a later stat could be held
 * against, but it has a fingerprint that moves whenever the file's bytes
 * change, so the entry keeps that in the two fields instead. A mount that
 * answers none leaves them zero, which git reads as nothing cached, and the
 * file is read next time. Mirrors Python's `with_fingerprint`.
 *
 * @param entry the entry for the file's bytes
 * @param info the mount's stat of the file, taken before it was read or
 *   after it was written
 */
export function withFingerprint(entry: StagedEntry, info: FileStat): StagedEntry {
  if (info.fingerprint === null || info.fingerprint === '') return { ...entry, dev: 0, ino: 0 }
  const [dev, ino] = kept(info.fingerprint)
  return { ...entry, dev, ino }
}

/**
 * The backend's own stat of a file just read, when it still gives the
 * fingerprint `info` had before the read; null when it gives another, none, or
 * refuses the stat, or when the read may not have asked it.
 *
 * A fingerprint kept with a blob has to describe the bytes hashed, and a stat
 * from before the read may be older than they are: a kept listing's row, or a
 * file another writer changed in between. One more stat after the read catches
 * either; a file that changed and changed back within the read is the window
 * that remains. A mount that keeps bodies may have answered the read from bytes
 * older than either stat, so its fingerprints are not kept from a read at all.
 * Mirrors Python's `still_stats`.
 *
 * @param vfs the session's files
 * @param path absolute virtual path of the file
 * @param info the stat taken before the read
 * @param mounts the session's mount boundaries
 */
export async function stillStats(
  vfs: Files,
  path: PathSpec,
  info: FileStat,
  mounts: MountView | undefined,
): Promise<FileStat | null> {
  if (mounts?.keepsBodies?.(path.virtual) === true) return null
  let after: FileStat | null
  try {
    after = await lstat(vfs, path, true)
  } catch (err) {
    if (!isEacces(err)) throw err
    logger.debug?.(`git: no fresh stat of ${path.virtual}: ${String(err)}`)
    return null
  }
  if (after === null || (after.fingerprint ?? '') === '') return null
  return after.fingerprint === info.fingerprint ? after : null
}

/**
 * Whether the mount says the file is still the one `entry` kept, which
 * settles it without reading the file. Mirrors Python's `unchanged`.
 *
 * @param entry what the index records for the path
 * @param info what the mount says about it now
 */
export function unchanged(entry: StagedEntry, info: FileStat): boolean {
  const dev = entry.dev ?? 0
  const ino = entry.ino ?? 0
  if (info.fingerprint === null || info.fingerprint === '' || (dev === 0 && ino === 0)) {
    return false
  }
  const [keptDev, keptIno] = kept(info.fingerprint)
  return keptDev === dev && keptIno === ino
}

/**
 * Read `.git/index` through the dispatcher.
 *
 * The index is the third thing `status` compares, and the only one that is a
 * single file: HEAD's tree is assembled from objects and the working tree is
 * walked, but staged content is one binary blob.
 *
 * An absent index is not an error. `git init` writes none until the first
 * `git add`, and every path is then untracked, which is what an empty table
 * already says.
 */
export async function readIndex(
  repo: { readonly location: Pick<RepoLocation, 'gitdir'> },
  vfs: Files,
): Promise<IndexState> {
  const merging = await exists(vfs, repo.location.gitdir.join(MERGE_HEAD))
  const entries = new Map<string, IndexEntry>()
  const conflicts = new Map<string, ConflictedEntry>()
  const [, rows] = parseIndex(await readOptional(vfs, repo.location.gitdir.join('index')))
  for (const row of rows.map(rowEntry)) {
    if (row.stage === 0) {
      entries.set(row.path, row)
      continue
    }
    // Conflicted paths are carried apart rather than dropped, because a dropped
    // one reads as unmodified: the file would compare equal to nothing and
    // vanish from the report while git is refusing to commit because of it.
    const held = conflicts.get(row.path) ?? { ancestor: null, this: null, other: null }
    conflicts.set(row.path, {
      ancestor: row.stage === 1 ? row : held.ancestor,
      this: row.stage === 2 ? row : held.this,
      other: row.stage === 3 ? row : held.other,
    })
  }
  return { entries, conflicts, merging }
}

/** Every folder above a path, the nearest first. */
function folders(path: string): string[] {
  const found: string[] = []
  for (let cut = path.lastIndexOf('/'); cut > 0; cut = path.lastIndexOf('/', cut - 1))
    found.push(path.slice(0, cut))
  return found
}

/**
 * The paths that give way to new ones.
 *
 * A path is not both a file and a folder, so a new one takes the place of an
 * entry above or below it, and of another new one above it: `mv --sparse` may
 * bring a file and a folder to one name. A path the index held already takes
 * none, and the stages of a conflict stay (git 2.50.1).
 *
 * An entry the session cannot see is not dropped. The new path is refused
 * instead, and named, since the entry cannot be.
 *
 * @param location the discovered repository
 * @param held the paths the index had an entry for
 * @param staged the paths it is to have one for
 */
export function displaced(
  location: RepoLocation,
  held: ReadonlySet<string>,
  staged: Iterable<string>,
): Set<string> {
  const fresh = new Set([...staged].filter((path) => !held.has(path)))
  const taken: [string, string][] = []
  for (const path of fresh)
    for (const folder of folders(path))
      if (held.has(folder) || fresh.has(folder)) taken.push([folder, path])
  if (fresh.size > 0)
    for (const path of held)
      for (const folder of folders(path)) if (fresh.has(folder)) taken.push([path, folder])
  const refused = taken
    .filter(([entry]) => !visiblePath(location, entry))
    .map(([, path]) => path)
    .sort(compareCodePoints)[0]
  if (refused !== undefined) throw eacces(location.worktree.join(refused))
  return new Set(taken.map(([entry]) => entry))
}

/**
 * Replace the staged entries, leaving conflicts alone. The paths that give way
 * to new ones (`displaced`) go.
 *
 * The times are written zeroed, which git reads as "do not trust them": a
 * mount serves none git could hold a later stat against. `dev` and `ino` keep
 * the fingerprint `withFingerprint` set, zero for none. A zeroed `size` means
 * "not stated" to every reader here, never "empty".
 *
 * @param repo the opened repository
 * @param staged the paths to set, mapped to what should be recorded for them
 * @param removed the paths to drop from the index entirely
 */
export async function writeIndex(
  repo: Repo,
  staged: ReadonlyMap<string, StagedEntry>,
  removed: Iterable<string> = [],
): Promise<void> {
  const gone = new Set([...removed, ...staged.keys()])
  if (gone.size === 0) return
  const path = repo.location.gitdir.join('index')
  await rewriting(path, async () => {
    const [version, read] = parseIndex(await readOptional(repo.vfs, path))
    const held = new Set(read.filter((row) => row.stage === 0).map((row) => row.path))
    const taken = displaced(repo.location, held, staged.keys())
    const kept = read.filter(
      (row) => !gone.has(row.path) && !(row.stage === 0 && taken.has(row.path)),
    )
    const added = [...staged].filter(([name]) => !taken.has(name))
    const rows = [...kept, ...added.map(([name, entry]) => stagedRow(name, entry))]
    await writeFile(repo.vfs, path, renderIndex(version, rows))
  })
}

/**
 * Refuse a branch move while the index still records conflict stages.
 *
 * Every collision check a checkout makes reads stage 0, so a path held only as
 * stages 1-3 is invisible to all of them, and git refuses before it reads
 * either tree. The refusal is not the moving side's alone: `git switch
 * <current>` and `git checkout <current>` move nothing and still die on it, so
 * a line that answers "Already on" out of a shortcut has to ask the index
 * first. Pinned against git 2.50.1, where `git switch -c <new>` is the one line
 * that survives an unresolved index, because it writes a ref and nothing else.
 */
export function refuseUnresolved(state: IndexState): void {
  if (state.conflicts.size === 0) return
  throw new ResolveIndexError([...state.conflicts.keys()])
}
