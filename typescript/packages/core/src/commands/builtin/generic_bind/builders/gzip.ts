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

import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { gunzipGeneric } from '../../generic/gunzip.ts'
import { facts, gzipGeneric } from '../../generic/gzip.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, resolveOrEmpty } from '../files.ts'

export function bindGzip(command: 'gzip' | 'gunzip'): CommandFn {
  const generic = command === 'gunzip' ? gunzipGeneric : gzipGeneric
  return async (_accessor, paths, _texts, ctx) => {
    const listing = new FlagView(ctx.flags, specOf(command)).asBool('list')
    const files = commandFiles(ctx, paths, { consumeAll: listing })
    const resolved = await resolveOrEmpty(files, paths)
    return generic(
      resolved,
      ctx,
      files.read,
      files.write,
      files.unlink,
      files.stat,
      files.readdir,
      files.setAttrs,
    )
  }
}

const gzip = bindGzip('gzip')

export const BUILDER: GenericCommand = {
  name: 'gzip',
  facts,
  write: true,
  fn: gzip,
}
