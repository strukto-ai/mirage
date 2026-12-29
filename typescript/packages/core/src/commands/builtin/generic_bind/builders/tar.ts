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

import type { FileStat, PathSpec } from '../../../../types.ts'
import { fileStreamOp, statOp } from '../../generic/crossmount/utils.ts'
import { facts, matched, parseFlags, tarGeneric } from '../../generic/tar/tar.ts'
import { IOResult } from '../../../../io/types.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, fileSize, resolveOrEmpty, type CommandFiles } from '../files.ts'
import { isDirOf, relayIsDirOf, walkOf } from '../archive_io.ts'
import { dispatchOf, mountsOf } from '../../utils/links.ts'
import type { Context } from '../../../config.ts'

/** The relayed whole read, with a byte window read through the command's
 * files, which take one on any mount. Mirrors Python's _windowed. */
function windowed(
  read: (p: PathSpec) => AsyncIterable<Uint8Array>,
  files: CommandFiles,
): (p: PathSpec, offset?: number, size?: number | null) => AsyncIterable<Uint8Array> {
  return (p, offset = 0, size = null) =>
    offset === 0 && size === null ? read(p) : files.read(p, offset, size)
}

/** An archive's length where the mount that holds it reads byte ranges
 * (fileSize), so tar opens it past what it passes over; null reads it
 * through. Mirrors Python's _archive_size. */
function archiveSize(files: CommandFiles, ctx: Context): (p: PathSpec) => Promise<number | null> {
  const mounts = mountsOf(ctx)
  const size = fileSize(files, ctx, true)
  return async (p) => (mounts?.answers(p.virtual, 'read_range') === true ? size(p) : null)
}

const tar: CommandFn = async (_client, paths, texts, ctx) => {
  const typed = parseFlags(ctx.flags)
  if (typed instanceof IOResult) return [null, typed]
  const files = commandFiles(ctx, paths)
  // A word at a time, so a glob's matches stay with the word typed.
  const resolved: PathSpec[] = []
  const counts: number[] = []
  for (const path of paths) {
    const found = await resolveOrEmpty(files, [path])
    resolved.push(...found)
    counts.push(found.length)
  }
  const parsed = matched(typed, counts)
  const dispatch = dispatchOf(ctx)
  if (dispatch === undefined) throw new TypeError('tar: no workspace files')
  const walk = walkOf(files, dispatch, 'tar', mountsOf(ctx))
  if (!parsed.create && !parsed.append && !parsed.update) {
    // -t reads and -x writes wherever cwd or -C says, which need not
    // be this mount, so both run on dispatch-relayed calls and each
    // path routes to the mount that owns it. Only -c, -r and -u stay on
    // the client: their planner walks this mount's tree.
    return tarGeneric(
      parsed,
      resolved,
      texts,
      ctx,
      {
        stream: windowed(fileStreamOp(dispatch), files),
        stat: statOp(dispatch),
        walk,
        isDir: relayIsDirOf(dispatch),
        sized: archiveSize(files, ctx),
      },
      true,
    )
  }
  try {
    return await tarGeneric(parsed, resolved, texts, ctx, {
      stream: files.read,
      stat: async (p: PathSpec): Promise<FileStat> => files.stat(p),
      walk,
      isDir: isDirOf(files),
      reads: files.readsFiles,
    })
  } finally {
    await walk.reads.close()
  }
}

export const BUILDER: GenericCommand = {
  name: 'tar',
  facts: facts,
  write: true,
  fn: tar,
}
