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

import { md5Generic } from '../../generic/md5.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, dirAwareStat, dirAwareStream, resolveOrEmpty } from '../files.ts'

const md5: CommandFn = async (_accessor, paths, _texts, ctx) => {
  const files = commandFiles(ctx, paths, { consumeAll: true })
  const resolved = await resolveOrEmpty(files, paths)
  if (!files.answers('checksum')) await files.readMany(resolved)
  return md5Generic(
    resolved,
    ctx,
    dirAwareStream(files, ctx),
    dirAwareStat(files, ctx),
    files.answers('checksum') ? files.checksum : undefined,
  )
}

export const BUILDER: GenericCommand = {
  name: 'md5',
  read: true,
  fn: md5,
}
