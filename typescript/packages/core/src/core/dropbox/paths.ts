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

import { lookup, type DropboxEntry } from './api.ts'
import { commandKey } from '../../cache/index/scope.ts'
import { enoent } from '../../errors/fs.ts'
import type { FileStat, PathSpec } from '../../types.ts'
import { rawPathOf } from '../../utils/key_prefix.ts'
import { stripSlash } from '../../utils/slash.ts'
import type { DropboxAccessor } from '../../accessor/dropbox.ts'

/** Map a mount path to the Dropbox API path under the configured root. */
export function dropboxPathOf(accessor: DropboxAccessor, path: PathSpec): string {
  const key = stripSlash(rawPathOf(path))
  return key === '' ? accessor.rootPath : `${accessor.rootPath}/${key}`
}

/**
 * Whether Dropbox answered for `path` with a name in another case.
 *
 * Dropbox matches a path case-insensitively, a listing does not: a file stored
 * as `N` is not `n`. An answer without a name proves nothing, and calling it
 * absent would let a write go out over a file that is there. Mirrors Python's
 * `spelled_otherwise`.
 */
export function spelledOtherwise(
  path: PathSpec,
  entry: { readonly name?: unknown } | null,
): boolean {
  const key = stripSlash(path.vfsPath)
  const named = entry?.name
  return typeof named === 'string' && named !== key.slice(key.lastIndexOf('/') + 1)
}

/** The folders the running command has found spelled exactly, null outside a command. */
function provenFolders(accessor: DropboxAccessor): Set<string> | null {
  const command = commandKey()
  if (command === null) return null
  let folders = accessor.proven.get(command)
  if (folders === undefined) {
    folders = new Set()
    accessor.proven.set(command, folders)
  }
  return folders
}

/**
 * Note the folders a listing of the running command named, which its reads
 * below them need not ask about. Mirrors Python's `prove_folders`.
 *
 * @param folders their Dropbox paths, spelled as listed.
 */
export function proveFolders(accessor: DropboxAccessor, folders: Iterable<string>): void {
  const proven = provenFolders(accessor)
  if (proven === null) return
  for (const folder of folders) proven.add(folder)
}

/** The metadata at one component, null when nothing is there. */
async function named(
  accessor: DropboxAccessor,
  path: PathSpec,
  at: string,
): Promise<DropboxEntry | null> {
  const entry = (await lookup(accessor.tokenManager, at)) ?? null
  if (typeof entry?.name === 'string' && entry.name !== at.slice(at.lastIndexOf('/') + 1)) {
    throw enoent(path.virtual)
  }
  return entry
}

/**
 * Validate existing components below the configured root, never accepting case
 * aliases. A folder the running command has found spelled exactly already is
 * not asked about again (`DropboxAccessor.proven`), and calls that reach it
 * together ask once, so a walk's reads share the folders above them instead of
 * each asking for every one. Only a folder is remembered, and only for the
 * command: a streamed read runs as its output is pulled, after the command's
 * own scope has closed, and is still its own. The final name is asked, since
 * its entry is the answer, unless the caller has its row. Mirrors Python's
 * `check_path`.
 *
 * @param row what is at the path, as a listing or a stat named it.
 */
export async function checkPath(
  accessor: DropboxAccessor,
  path: PathSpec,
  row: FileStat | null = null,
): Promise<DropboxEntry | null> {
  const key = stripSlash(rawPathOf(path))
  const parts = key === '' ? [] : key.split('/')
  const last = parts.pop()
  const proven = provenFolders(accessor)
  let at = accessor.rootPath
  for (const part of parts) {
    at = `${at}/${part}`
    const folder = at
    if (proven?.has(folder) === true) continue
    const ask = async (): Promise<boolean> => {
      if (proven?.has(folder) === true) return true
      if ((await named(accessor, path, folder)) === null) return false
      proven?.add(folder)
      return true
    }
    if (!(await (proven === null ? ask() : accessor.checks.withLock(folder, ask)))) return null
  }
  if (last === undefined || row !== null) return null
  at = `${at}/${last}`
  const entry = await named(accessor, path, at)
  if (entry?.['.tag'] === 'folder') proven?.add(at)
  return entry
}

/**
 * Validate a folder about to be listed (`checkPath`), unless the running
 * command has found it already. Mirrors Python's `check_folder`.
 */
export async function checkFolder(accessor: DropboxAccessor, path: PathSpec): Promise<void> {
  if (provenFolders(accessor)?.has(dropboxPathOf(accessor, path)) !== true) {
    await checkPath(accessor, path)
  }
}
