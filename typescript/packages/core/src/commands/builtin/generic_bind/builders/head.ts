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

import { headerAggregate } from '../../aggregators.ts'
import { headGeneric, parseFlags } from '../../generic/head.ts'
import { IOResult } from '../../../../io/types.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, dirAwareStat, resolveOrEmpty } from '../files.ts'

const head: CommandFn = async (_accessor, paths, texts, ctx) => {
  const parsed = parseFlags(ctx.flags)
  if (parsed instanceof IOResult) return [null, parsed]
  const files = commandFiles(ctx, paths)
  const resolved = await resolveOrEmpty(files, paths)
  if (parsed.bytesMode === null && !parsed.zeroTerminated && parsed.lines > 0) {
    await files.readMany(resolved, { firstLines: parsed.lines })
  }
  return headGeneric(
    parsed,
    resolved,
    texts,
    ctx,
    dirAwareStat(files, ctx),
    files.read,
    files.answers('first_lines') ? files.firstLines : undefined,
    files.answers('read_range') ? files.read : undefined,
  )
}

export const BUILDER: GenericCommand = {
  name: 'head',
  read: true,
  passThrough: true,
  givesBack: true,
  aggregate: headerAggregate,
  fn: head,
}
