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

import { facts, listingReads, parseFlags, treeGeneric } from '../../generic/tree.ts'
import { IOResult } from '../../../../io/types.ts'
import { listsLocally, treeWalk } from '../../../../workspace/planner/walk.ts'
import type { FileStat, PathSpec } from '../../../../types.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, resolveOrEmpty } from '../files.ts'
import { mountsOf } from '../../utils/links.ts'

const tree: CommandFn = async (_accessor, paths, _texts, ctx) => {
  const parsed = parseFlags(ctx.flags)
  if (parsed instanceof IOResult) return [parsed.stdout, parsed]
  const files = commandFiles(ctx, paths)
  const resolved = await resolveOrEmpty(files, paths)
  const readdir = files.readdir
  const stat = (p: PathSpec): Promise<FileStat> => files.stat(p)
  const mounts = mountsOf(ctx)
  const whole = files.answers('read_tree')
  const reads = resolved.some((path) => listsLocally(mounts, path))
    ? null
    : listingReads(parsed, mounts, files.signal)
  const [levelReaddir, levelStat] = treeWalk<string[], FileStat>(
    files.readTree,
    readdir,
    stat,
    false,
    files.signal,
    undefined,
    undefined,
    reads ?? undefined,
  )
  return treeGeneric(
    parsed,
    resolved,
    ctx,
    levelReaddir,
    levelStat,
    treeWalk<string[], FileStat>(
      files.readTree,
      readdir,
      stat,
      whole,
      files.signal,
      undefined,
      undefined,
      whole ? undefined : (reads ?? undefined),
    ),
    files.read,
    reads,
  )
}

export const BUILDER: GenericCommand = {
  name: 'tree',
  facts: facts,
  fn: tree,
}
