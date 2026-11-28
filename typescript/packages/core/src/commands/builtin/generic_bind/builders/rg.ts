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

import { searchReads } from '../search.ts'
import { treeWalk } from '../../utils/tree.ts'
import type { FileStat, PathSpec } from '../../../../types.ts'

import { facts, rgGeneric } from '../../generic/rg.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, resolveOrEmpty } from '../files.ts'

const rg: CommandFn = async (_accessor, paths, texts, ctx) => {
  const files = commandFiles(ctx, paths)
  const resolved = await resolveOrEmpty(files, paths)
  const readdir = (p: PathSpec): Promise<string[]> => files.readdir(p)
  const stat = (p: PathSpec): Promise<FileStat> => files.stat(p)
  const [levelReaddir, levelStat] = treeWalk<string[], FileStat>(
    files.readTree,
    readdir,
    stat,
    false,
    files.signal,
  )
  return rgGeneric(
    resolved,
    texts,
    ctx,
    levelStat,
    levelReaddir,
    await searchReads(files, 'rg', resolved, texts, ctx),
    treeWalk<string[], FileStat>(
      files.readTree,
      readdir,
      stat,
      files.answers('read_tree'),
      files.signal,
    ),
  )
}

export const BUILDER: GenericCommand = {
  name: 'rg',
  facts: facts,
  read: true,
  cutsInput: true,
  fn: rg,
}
