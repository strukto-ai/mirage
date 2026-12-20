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

import type { OneNoteAccessor } from '../../../accessor/onenote.ts'
import { enoent } from '../../../errors/fs.ts'
import type { FileStat, PathSpec } from '../../../types.ts'
import { makeRead } from '../../hierarchy/fs/read.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import { pageContent } from '../pages.ts'
import { detectScope } from '../scope.ts'

async function readPage(
  accessor: OneNoteAccessor,
  _match: ScopeMatch,
  path: PathSpec,
  entry: FileStat | null,
): Promise<Uint8Array> {
  // The section's listing names the page, so its row is the proof the page
  // is there in that section.
  if (entry === null) throw enoent(path)
  return pageContent(accessor, String(entry.extra.page_id))
}

export const read = makeRead<OneNoteAccessor>(detectScope, { page: readPage })
