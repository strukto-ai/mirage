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

import { facts, fileGeneric } from '../../generic/file.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, resolveOrEmpty } from '../files.ts'

const file: CommandFn = async (_client, paths, _texts, ctx) => {
  const files = commandFiles(ctx, paths)
  const resolved = await resolveOrEmpty(files, paths)
  const ranged = files.answers('read_range')
  // A mount with no ranged read sends each file whole for its header.
  if (!ranged) files.readOperands(resolved)
  return fileGeneric(resolved, ctx, files.stat, files.read, ranged ? files.read : null)
}

export const BUILDER: GenericCommand = {
  name: 'file',
  facts: facts,
  read: true,
  fn: file,
}
