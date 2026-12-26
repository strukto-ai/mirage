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

import type { BinClient } from '../client.ts'
import { type FileStat, PathSpec } from '../../../types.ts'
import { stat } from './stat.ts'
import { enoent, enotdir } from '../../../errors/fs.ts'
import { rstripSlash, stripSlash } from '../../../utils/slash.ts'

/** List one file per program, each as its stat answers it. Mirrors Python's `readdir`. */
export async function readdir(client: BinClient, path: PathSpec): Promise<FileStat[]> {
  const key = stripSlash(path.mountPath)
  if (key !== '') {
    if (!key.includes('/') && client.note(key) !== null) throw enotdir(path)
    throw enoent(path)
  }
  const base = rstripSlash(path.virtual)
  const rows: FileStat[] = []
  for (const name of client.programs()) {
    rows.push(
      await stat(
        client,
        new PathSpec({ virtual: `${base}/${name}`, directory: base || '/', vfsPath: name }),
      ),
    )
  }
  return rows
}
