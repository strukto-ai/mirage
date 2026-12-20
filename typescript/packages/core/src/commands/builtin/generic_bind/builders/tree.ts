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

import { facts, parseFlags, treeGeneric } from '../../generic/tree.ts'
import { IOResult } from '../../../../io/types.ts'
import { treeWalk } from '../../../../workspace/planner/walk.ts'
import type { FileStat, PathSpec } from '../../../../types.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, resolveOrEmpty } from '../files.ts'

const tree: CommandFn = async (_accessor, paths, _texts, ctx) => {
  const parsed = parseFlags(ctx.flags)
  if (parsed instanceof IOResult) return [parsed.stdout, parsed]
  const files = commandFiles(ctx, paths)
  const resolved = await resolveOrEmpty(files, paths)
  const readdir = files.readdir
  const stat = (p: PathSpec): Promise<FileStat> => files.stat(p)
  const [levelReaddir, levelStat] = treeWalk<string[], FileStat>(
    files.readTree,
    readdir,
    stat,
    false,
    files.signal,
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
      files.answers('read_tree'),
      files.signal,
    ),
    files.read,
  )
}

export const BUILDER: GenericCommand = {
  name: 'tree',
  facts: facts,
  fn: tree,
}
