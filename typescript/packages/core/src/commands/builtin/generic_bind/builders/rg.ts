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

import { FlagView } from '../../../spec/flag_view.ts'
import { specOf } from '../../../spec/builtins.ts'
import { searchBinding } from '../search.ts'

import { facts, rgGeneric, runMode } from '../../generic/rg.ts'
import { MetadataFields } from '../../../../types.ts'
import type { CommandFn } from '../../../types.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, resolveOrEmpty } from '../files.ts'

function metadataFields(flags: FlagView): MetadataFields {
  if (runMode(flags) !== 'files') return MetadataFields.ALL
  let fields: MetadataFields = MetadataFields.BASIC
  for (const [name, value] of flags.occurrences('max_filesize', 'sort', 'sortr')) {
    if (name === 'max_filesize') fields |= MetadataFields.SIZE
    else if (value === 'modified') fields |= MetadataFields.MODIFIED
    else if (value === 'accessed') fields |= MetadataFields.ATIME
    else if (value !== 'path' && value !== 'none') return MetadataFields.ALL
  }
  return fields
}

const rg: CommandFn = async (_client, paths, texts, ctx) => {
  const flags = new FlagView(ctx.flags, specOf('rg'))
  const files = commandFiles(ctx, paths, { metadataFields: metadataFields(flags) })
  const resolved = await resolveOrEmpty(files, paths)
  return searchBinding(files, resolved, ctx, (binding) =>
    rgGeneric(resolved, texts, ctx, files.stat, files.readdir, files.read, binding),
  )
}

export const BUILDER: GenericCommand = {
  name: 'rg',
  facts: facts,
  read: true,
  cutsInput: true,
  fn: rg,
}
