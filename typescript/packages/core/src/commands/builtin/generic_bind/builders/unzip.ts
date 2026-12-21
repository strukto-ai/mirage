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

import { facts, unzipGeneric } from '../../generic/unzip.ts'
import { mountsOf } from '../../utils/links.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, fileSize, resolveOrEmpty } from '../files.ts'

// Extraction writes wherever cwd or -d says, which need not be this mount,
// so the dispatcher routes each path to the mount that owns it.
const unzip: CommandFn = async (_accessor, paths, texts, ctx) => {
  const files = commandFiles(ctx, paths, { consumeAll: true })
  const mounts = mountsOf(ctx)
  const size = fileSize(files, ctx, true, true)
  const sized = async (path: PathSpec): Promise<number | null> => {
    if (
      mounts?.answers(path.virtual, 'read_versioned_range') !== true ||
      mounts.pinned?.(path.virtual) === true
    )
      return null
    const known = await size(path)
    return files.versions.get(path.virtual) ? known : null
  }
  return unzipGeneric(
    await resolveOrEmpty(files, paths),
    texts,
    ctx,
    files.read,
    files.answers('read_range') ? sized : undefined,
  )
}

export const BUILDER: GenericCommand = {
  name: 'unzip',
  facts: facts,
  write: true,
  fn: unzip,
}
