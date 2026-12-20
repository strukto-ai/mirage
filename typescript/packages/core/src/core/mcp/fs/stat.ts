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

import type { MCPAccessor } from '../../../accessor/mcp.ts'
import { FileStat, FileType, type PathSpec } from '../../../types.ts'
import { absent, partsOf, rowsOf } from './readdir.ts'

/**
 * A path's row: the one its parent's listing handed in, else the one the
 * server's resources make; `base` names the mount's root. Throws ENOENT when
 * no resource lies at or under the path, ENOTDIR when a resource lies above
 * it.
 */
export async function stat(
  accessor: MCPAccessor,
  path: PathSpec,
  entry?: FileStat,
  base: readonly string[] = [],
): Promise<FileStat> {
  if (entry !== undefined) return entry
  const parts = partsOf(path, base)
  if (parts.length === base.length) return new FileStat({ name: '/', type: FileType.DIRECTORY })
  const rows = await rowsOf(accessor)
  const row = rows.get(JSON.stringify(parts))
  if (row === undefined) throw absent(rows, parts, path)
  return row[1]
}
