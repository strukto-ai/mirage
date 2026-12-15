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

import { memoryRoom } from '../../../../io/memory.ts'
import { searchInputs } from '../search.ts'

import { prefixAggregate } from '../../aggregators.ts'
import { facts, grepGeneric } from '../../generic/grep.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, resolveOrEmpty } from '../files.ts'

const grep: CommandFn = async (_accessor, paths, texts, ctx) => {
  const files = commandFiles(ctx, paths)
  const resolved = await resolveOrEmpty(files, paths)
  const search = await searchInputs(files, 'grep', resolved, texts, ctx)
  const room = memoryRoom()
  const [readdir, stat] = search.walk(
    files.answers('read_tree'),
    room !== null && room <= 32 * 1024 * 1024
      ? Math.max(1, Math.min(1024, Math.floor(room / 4096)))
      : undefined,
  )
  return grepGeneric(
    'grep',
    resolved,
    texts,
    ctx,
    stat,
    readdir,
    search.read,
    search.refusedOperands,
  )
}

export const BUILDER: GenericCommand = {
  name: 'grep',
  facts: facts,
  read: true,
  givesBack: true,
  aggregate: prefixAggregate,
  fn: grep,
}
