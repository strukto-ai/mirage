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

import { requireSupported } from '../../../cache/context.ts'
import type { TiDBFilesystemClient } from '../client.ts'
import { ByteSpool } from '../../../io/spool.ts'
import type { ByteSource } from '../../../io/types.ts'
import { record, startOp } from '../../../observe/context.ts'
import { VFSName, type PathSpec } from '../../../types.ts'
import { appendByStreamedRewrite } from '../../generic/rewrite.ts'
import { appendTo } from '../transport.ts'
import { backendPath } from '../path.ts'
import { stat } from './stat.ts'
import { readStream } from './stream.ts'
import { write } from './write.ts'

/**
 * Add bytes to the end of a file. A file drive9 keeps in object storage takes
 * them natively, so only its last part and the new bytes move. Any other path
 * is read and written back whole. The fallback refuses missing-file creation
 * because its upload cannot enforce create-only, and it refuses directories.
 */
export async function append(
  client: TiDBFilesystemClient,
  path: PathSpec,
  data: ByteSource,
): Promise<void> {
  const spool = new ByteSpool()
  try {
    await spool.fill(data)
    const timer = startOp()
    const remote = backendPath(client.config, path)
    if (spool.size > 0 && (await appendTo(client, remote, spool))) {
      record('append', path.virtual, VFSName.TIDB_FILESYSTEM, spool.size, timer)
      return
    }
    await appendByStreamedRewrite(
      (p) => readStream(client, p),
      (request) => {
        requireSupported({}, 'tidb_filesystem', request.path, 'put', request.condition)
        return write(client, request.path, request.body)
      },
      (p) => stat(client, p),
      path,
      spool.stream(),
    )
  } finally {
    await spool.close()
  }
}
