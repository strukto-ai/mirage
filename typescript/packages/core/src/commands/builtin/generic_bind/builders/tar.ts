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
import { commandFiles, resolveOrEmpty } from '../files.ts'
import { isDirOf, relayIsDirOf, walkOf } from '../archive_io.ts'
import { dispatchOf } from '../../utils/links.ts'

const tar: CommandFn = async (_accessor, paths, texts, ctx) => {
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
  const walk = walkOf(files, dispatch, 'tar')
  if (!parsed.create && !parsed.append && !parsed.update) {
    // -t reads and -x writes wherever cwd or -C says, which need not
    // be this mount, so both run on dispatch-relayed calls and each
    // path routes to the mount that owns it. Only -c, -r and -u stay on
    // the accessor: their planner walks this mount's tree.
    return tarGeneric(
      parsed,
      resolved,
      texts,
      ctx,
      {
        stream: fileStreamOp(dispatch),
        stat: statOp(dispatch),
        walk,
        isDir: relayIsDirOf(dispatch),
      },
      true,
    )
  }
  return tarGeneric(parsed, resolved, texts, ctx, {
    stream: files.read,
    stat: async (p: PathSpec): Promise<FileStat> => files.stat(p),
    walk,
    isDir: isDirOf(files),
  })
}

export const BUILDER: GenericCommand = {
  name: 'tar',
  facts: facts,
  write: true,
  fn: tar,
}
