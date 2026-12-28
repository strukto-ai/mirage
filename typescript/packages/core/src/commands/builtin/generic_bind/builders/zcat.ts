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

import { gzipGeneric, parseFlags, zcatFacts } from '../../generic/gzip.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, dirAwareStream, resolveOrEmpty } from '../files.ts'

const zcat: CommandFn = async (_client, paths, _texts, ctx) => {
  const files = commandFiles(ctx, paths)
  const parsed = parseFlags(ctx.flags, 'zcat')
  const resolved = await resolveOrEmpty(files, paths)
  if (!parsed.recursive) files.readOperands(resolved, { stops: true })
  return gzipGeneric(parsed, resolved, ctx, {
    read: dirAwareStream(files, ctx),
    stat: files.stat,
    readdir: files.readdir,
  })
}

export const BUILDER: GenericCommand = {
  name: 'zcat',
  read: true,
  streams: true,
  fn: zcat,
  facts: zcatFacts,
}
