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
import { parseFlags, tailGeneric } from '../../generic/tail/tail.ts'
import { IOResult } from '../../../../io/types.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, dirAwareStat, fileSize, resolveOrEmpty } from '../files.ts'

const tail: CommandFn = async (_accessor, paths, texts, ctx) => {
  const parsed = parseFlags(ctx.flags)
  if (parsed instanceof IOResult) return [null, parsed]
  const files = commandFiles(ctx, paths, {
    pipeCopy:
      parsed.counts.fromLine === 1 && !parsed.following.follow && !parsed.verbose
        ? 'earlyStop'
        : null,
  })
  const resolved = await resolveOrEmpty(files, paths)
  const { counts } = parsed
  const n = counts.lines ?? 10
  if (
    !parsed.following.follow &&
    counts.byteCount === null &&
    counts.fromLine === null &&
    counts.fromByte === null &&
    (counts.terminator ?? 10) === 10 &&
    n > 0
  ) {
    await files.readMany(resolved, { lastLines: n })
  }
  return tailGeneric(
    parsed,
    resolved,
    texts,
    ctx,
    files.read,
    dirAwareStat(files, ctx),
    files.answers('read_range') ? files.read : null,
    files.answers('last_lines') ? files.lastLines : undefined,
    files.answers('follow') ? files.follow : undefined,
    fileSize(files, ctx, true, !parsed.following.follow && (counts.byteCount ?? n) !== 0),
  )
}

export const BUILDER: GenericCommand = {
  name: 'tail',
  read: true,
  aggregate: headerAggregate,
  fn: tail,
}
