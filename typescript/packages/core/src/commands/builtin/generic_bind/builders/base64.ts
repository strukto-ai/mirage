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

import { base64Generic, parseFlags } from '../../generic/base64_cmd.ts'
import { IOResult } from '../../../../io/types.ts'
import type { CommandFn } from '../../../config.ts'
import { CommandName } from '../../../spec/types.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, dirAwareStat, resolveOrEmpty } from '../files.ts'

/** GNU base64 or base32 as run by `program`. Mirrors the Python builder. */
const base64 =
  (program: CommandName): CommandFn =>
  async (_accessor, paths, _texts, ctx) => {
    const parsed = parseFlags(program, ctx.flags)
    if (parsed instanceof IOResult) return [null, parsed]
    const files = commandFiles(ctx, paths)
    const resolved = await resolveOrEmpty(files, paths)
    return base64Generic(parsed, resolved, ctx, files.read, dirAwareStat(files, ctx))
  }

export const BUILDERS: readonly GenericCommand[] = [CommandName.BASE64, CommandName.BASE32].map(
  (program) => ({
    name: program,
    read: true,
    streams: true,
    fn: base64(program),
  }),
)
