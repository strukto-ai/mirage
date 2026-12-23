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

import type { SqlAccessor } from '../../../accessor/sql.ts'
import { MetadataFields, type FileStat, type PathSpec } from '../../../types.ts'
import { inodeStat, subdirCounts, syncAttrs } from '../inode.ts'
import { found, walk } from '../path.ts'

export async function stat(
  accessor: SqlAccessor,
  path: PathSpec,
  metadataFields: MetadataFields = MetadataFields.ALL,
): Promise<FileStat> {
  const w = await walk(accessor, path)
  const node = found(w, path)
  const subdirs =
    (metadataFields & MetadataFields.NLINK) !== 0
      ? ((await subdirCounts(accessor, [node])).get(node.ino) ?? 0)
      : null
  const attrs = await syncAttrs(accessor, [node])
  return inodeStat(w.p, node, subdirs, attrs.get(node.ino) ?? null)
}
