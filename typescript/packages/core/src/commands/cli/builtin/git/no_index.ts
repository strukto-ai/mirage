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

import { gnuBasename } from '../../../../utils/path.ts'
import { entryName } from '../../../../utils/remnants.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { type FileStat, FileType, PathSpec } from '../../../../types.ts'
import type { Files } from '../../../../workspace/files.ts'
import { entryMode } from './add.ts'
import { ADDED, DELETED, kindOf, MODIFIED, pairRenames, TYPE_CHANGED } from './changes.ts'
import type { Change } from './diff_output.ts'
import { InaccessiblePathError, UnhashableFileError } from './errors.ts'
import { fsStrerror, isEacces } from '../../../../errors/fs.ts'
import { entryBytes, lstat, readNames, statOf } from './io.ts'
import { DEV_NULL } from './patch.ts'
import type { Repo } from './repo.ts'
import type { TreeEntry } from './tree.ts'
import { FileCount } from './worktree.ts'

/** A path as it is named on the line, and what stands there. */
type End = readonly [string, FileStat]

function place(start: string, word: string): PathSpec {
  return PathSpec.fromStrPath(word, undefined, start)
}

/**
 * A path and what stands there, a link reported as itself unless a slash after it
 * asks for its folder.
 *
 * @throws InaccessiblePathError when nothing stands there, which git 2.56.1 says of
 *   the path as typed and 2.50.1 named from the top of the work tree
 */
async function standing(vfs: Files, start: string, word: string): Promise<End> {
  const folder = word.endsWith('/')
  const info = await (folder ? statOf : lstat)(vfs, place(start, word))
  if (info === null || (folder && info.type !== FileType.DIRECTORY))
    throw new InaccessiblePathError(word)
  return [word, info]
}

function below(folder: string, name: string): string {
  return `${folder.replace(/\/$/, '')}/${name}`
}

/** The folder an end is, null for a file or for no end. */
function folderOf(end: End | null): string | null {
  return end?.[1].type === FileType.DIRECTORY ? end[0] : null
}

/**
 * The two ends a line names, null for `/dev/null`. Beside a file, a folder stands
 * for the file of that name in it (git 2.50.1).
 *
 * @throws InaccessiblePathError when nothing stands at one, or it is empty
 */
async function operands(
  vfs: Files,
  start: string,
  words: readonly [string, string],
): Promise<[End | null, End | null]> {
  if (words.includes('')) throw new InaccessiblePathError('')
  const isFolder = async (word: string): Promise<boolean> =>
    (await statOf(vfs, place(start, word)))?.type === FileType.DIRECTORY
  let [left, right] = words
  const beside = [await isFolder(left), await isFolder(right)]
  if (beside[0] === true && beside[1] !== true) left = below(left, gnuBasename(right))
  else if (beside[1] === true && beside[0] !== true) right = below(right, gnuBasename(left))
  const at = async (word: string): Promise<End | null> =>
    word === DEV_NULL ? null : await standing(vfs, start, word)
  return [await at(left), await at(right)]
}

/**
 * Every file at two ends beside the one of its name at the other, in the order of
 * the names, folder by folder, each one in a folder counted.
 *
 * @throws WorkTreeLimitError when a mount's `walkLimit` is spent
 */
async function pairs(
  vfs: Files,
  start: string,
  count: FileCount,
  old: End | null,
  fresh: End | null,
): Promise<[End | null, End | null][]> {
  const left = folderOf(old)
  const right = folderOf(fresh)
  const files: [End | null, End | null] = [
    left === null ? old : null,
    right === null ? fresh : null,
  ]
  const found = files[0] !== null || files[1] !== null ? [files] : []
  const listed = async (folder: string | null): Promise<Set<string>> =>
    new Set(folder === null ? [] : (await readNames(vfs, place(start, folder))).map(entryName))
  const mine = await listed(left)
  const theirs = await listed(right)
  for (const name of [...new Set([...mine, ...theirs])].sort(compareCodePoints)) {
    const inside = async (folder: string | null, names: Set<string>): Promise<End | null> =>
      folder !== null && names.has(name) ? await standing(vfs, start, below(folder, name)) : null
    const ends = [await inside(left, mine), await inside(right, theirs)] as const
    for (const end of ends)
      if (end !== null && folderOf(end) === null) count.add(place(start, end[0]))
    for (const pair of await pairs(vfs, start, count, ...ends)) found.push(pair)
  }
  return found
}

/** A file as a side of a diff, its blob held for this invocation only. */
async function entryOf(
  vfs: Files,
  start: string,
  repo: Repo,
  end: End | null,
): Promise<TreeEntry | null> {
  if (end === null) return null
  let data: Uint8Array
  try {
    data = await entryBytes(vfs, place(start, end[0]), end[1])
  } catch (err) {
    if (!isEacces(err)) throw err
    throw new UnhashableFileError(end[0], fsStrerror(err) ?? 'Permission denied')
  }
  const { oid } = await git.hashBlob({ object: data })
  repo.held.set(oid, data)
  return { oid, mode: entryMode(end[1]).toString(8).padStart(6, '0') }
}

/**
 * The rows, with a file gone from one folder and one come to the other paired
 * where git finds a rename.
 */
async function renamed(repo: Repo, rows: Change[], threshold: number): Promise<Change[]> {
  const lone = new Map<string, Change>()
  const codes = new Map<string, string>()
  const oids = new Map<string, string>()
  const kinds = new Map<string, string>()
  for (const row of rows) {
    const side = row.old ?? row.new
    if ((row.status !== ADDED && row.status !== DELETED) || side === null) continue
    lone.set(row.path, row)
    codes.set(row.path, row.status)
    oids.set(row.path, side.oid)
    kinds.set(row.path, kindOf(side.mode))
  }
  const paired = await pairRenames(repo, codes, oids, kinds, threshold)
  const out: Change[] = []
  for (const row of rows) {
    const pair = paired.get(row.path)
    if (lone.has(row.path) && pair === undefined) continue
    const source = lone.get(pair?.[1] ?? '')
    if (pair === undefined || source === undefined) out.push(row)
    else
      out.push({
        path: row.path,
        oldPath: source.path,
        old: source.old,
        new: row.new,
        status: pair[0],
        score: pair[2],
        names: [source.path, row.path],
      })
  }
  return out
}

/**
 * What `git diff --no-index` compares: two files, or two folders file by file, as
 * they stand and whatever a repository says of them. Mirrors Python's
 * `path_changes`.
 *
 * @param vfs the session's files
 * @param repo the repository whose store holds the blobs
 * @param start absolute virtual path git is running in
 * @param words the old path and the new
 * @param threshold how alike two files have to be to pair as a rename, null to
 *   pair none
 */
export async function pathChanges(
  vfs: Files,
  repo: Repo,
  start: string,
  words: readonly [string, string],
  threshold: number | null,
): Promise<Change[]> {
  const rows: Change[] = []
  const count = new FileCount(vfs, 'the folders')
  const ends = await operands(vfs, start, words)
  for (const [before, after] of await pairs(vfs, start, count, ...ends)) {
    const old = await entryOf(vfs, start, repo, before)
    const fresh = await entryOf(vfs, start, repo, after)
    if (old !== null && old.oid === fresh?.oid && old.mode === fresh.mode) continue
    const names = [before?.[0] ?? DEV_NULL, after?.[0] ?? DEV_NULL] as const
    const path = old === null ? names[1] : names[0]
    const status =
      old === null
        ? ADDED
        : fresh === null
          ? DELETED
          : kindOf(old.mode) !== kindOf(fresh.mode)
            ? TYPE_CHANGED
            : MODIFIED
    rows.push({ path, oldPath: path, old, new: fresh, status, score: 0, names })
  }
  return threshold === null ? rows : await renamed(repo, rows, threshold)
}
