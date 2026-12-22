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

import { facts, statGeneric } from '../../generic/stat.ts'
import { MetadataFields } from '../../../../types.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, resolveOrEmpty } from '../files.ts'

function metadataFields(flags: FlagView): MetadataFields {
  // Only bare, space-separated -c conversions. Leave formatting and
  // option precedence to stat itself for every other invocation.
  const fmt = flags.asStr('format')
  if (
    !fmt ||
    flags.typedOrder('file_system', 'dereference', 'printf', 'terse', 'cached').length > 0
  ) {
    return MetadataFields.ALL
  }
  let fields: MetadataFields = MetadataFields.BASIC
  for (const word of fmt.split(' ')) {
    if (word === '%s') fields |= MetadataFields.SIZE
    else if (word === '%h') fields |= MetadataFields.NLINK
    else if (word === '%Y') fields |= MetadataFields.MODIFIED
    else if (word !== '%n') return MetadataFields.ALL
  }
  return fields
}

const stat: CommandFn = async (_accessor, paths, _texts, ctx) => {
  const flags = new FlagView(ctx.flags, specOf('stat'))
  const files = commandFiles(ctx, paths, { metadataFields: metadataFields(flags) })
  const resolved = await resolveOrEmpty(files, paths)
  return statGeneric(resolved, ctx, files.stat, files.readMany)
}

export const BUILDER: GenericCommand = {
  name: 'stat',
  facts: facts,
  fn: stat,
}
