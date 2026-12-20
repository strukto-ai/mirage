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

import type { TiDBFilesystemAccessor } from '../../../accessor/tidb_filesystem.ts'
import { enotdir, enotempty } from '../../../errors/fs.ts'
import type { PathSpec } from '../../../types.ts'
import { ancestors, norm } from '../../../utils/path.ts'
import { remove } from '../client.ts'
import { kindsOf, lookupError } from './dest.ts'
import { hasStatus } from '../errors.ts'
import { backendPath } from '../path.ts'

export async function rmdir(accessor: TiDBFilesystemAccessor, path: PathSpec): Promise<void> {
  try {
    await remove(accessor, backendPath(accessor.config, path), 'dir')
  } catch (exc) {
    if (hasStatus(exc, 409)) throw enotempty(path)
    if (!hasStatus(exc, 404)) throw exc
    const key = norm(path.mountPath)
    const kinds = await kindsOf(accessor, [...ancestors(key), key])
    if (kinds.get(key)?.isDir === false) throw enotdir(path)
    throw lookupError(kinds, path, key)
  }
}
