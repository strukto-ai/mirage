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

import { PathSpec, type FileStat } from '../../types.ts'
import { type Caller, namedOpen } from '../../context/session_context.ts'
import {
  DESCRIPTOR_PATHS,
  FD_STDIN,
  DESCRIPTOR_FOLDER_TARGET,
  DESCRIPTOR_FOLDER_LINK,
} from '../../shell/constants.ts'
import { enoent } from '../../errors/fs.ts'
import { type FileDescription, openedStats } from '../../shell/descriptors.ts'
import type { OpenedStat } from '../../io/types.ts'
import { ownerPrefix } from '../../utils/path.ts'

/**
 * Where a descriptor's name leads (`/dev/stdout`): the file the running command
 * has open there, or its stream's entry in `/dev`. Any other path is itself. A
 * closed stdout or stderr has no entry, which is ENOENT, and nor has one of a
 * session other than `owner`: without task isolation the async context's caller
 * may be another session's. Mirrors Python's opened_path.
 */
export function openedPath(path: PathSpec, caller: Caller, owner?: string): PathSpec {
  const own = owner === undefined || caller.session?.sessionId === owner
  const opened = own ? namedOpen(path.virtual, caller) : null
  if (opened === null) {
    if (
      caller.enclosing !== null &&
      Object.hasOwn(DESCRIPTOR_PATHS, path.virtual) &&
      DESCRIPTOR_PATHS[path.virtual] !== FD_STDIN
    )
      throw enoent(path)
    return path
  }
  const { virtual, directory, vfsPath } =
    opened instanceof PathSpec
      ? opened
      : PathSpec.fromStrPath(path.virtual.replace(DESCRIPTOR_FOLDER_TARGET, DESCRIPTOR_FOLDER_LINK))
  return new PathSpec({ virtual, directory, vfsPath, rawPath: path.rawPath })
}

/**
 * The files the redirects and the shells around a call write
 * (`Caller.streamed`), each once. Mirrors Python's written_files.
 */
export function writtenFiles(caller: Caller): FileDescription[] {
  return [...new Set(caller.streamed.flatMap((files) => [...files.descriptions()]))]
}

/** The stats of the files the caller's redirects and its session's `exec`
 * opened to read. Mirrors Python's opened. */
export function opened(caller: Caller): OpenedStat[] {
  const held = [...caller.reading]
  if (caller.session !== null)
    held.push(...openedStats([...caller.session.descriptors.values()].map((slot) => slot.source)))
  return held
}

/**
 * The opened files an op is about to take the name from, each with the stat
 * it has while the name still leads to it: one the op removes, itself or
 * through a directory above, and one another file is renamed over. `src` is
 * what the op renames or removes, `to` where a rename puts it. Mirrors
 * Python's losing_name.
 */
export async function losingName(
  reading: readonly OpenedStat[],
  src: string,
  to: string | null,
): Promise<[OpenedStat, FileStat | null][]> {
  const taken: [OpenedStat, FileStat | null][] = []
  for (const stat of reading) {
    const at = stat.where.virtual
    const removed = to === null && ownerPrefix([src], at) !== null
    const replaced =
      to !== null && ownerPrefix([src], at) === null && ownerPrefix([to], at) !== null
    if (removed || replaced) taken.push([stat, await stat()])
  }
  return taken
}

/**
 * Once the op ran: each opened file it took the name from keeps the stat it
 * had, and each a rename moved, itself or through a directory above, is asked
 * at its new name, as a descriptor holds its file wherever the name goes.
 * shortcut: only the line's own ops are seen, as `carry` sees them.
 * Mirrors Python's carry_opened.
 */
export function carryOpened(
  reading: readonly OpenedStat[],
  taken: readonly [OpenedStat, FileStat | null][],
  src: string,
  to: string | null,
): void {
  for (const [stat, found] of taken) stat.keep(found)
  if (to === null) return
  for (const stat of reading) {
    const at = stat.where.virtual
    if (ownerPrefix([src], at) !== null)
      stat.where = PathSpec.fromStrPath(to + at.slice(src.length))
  }
}
