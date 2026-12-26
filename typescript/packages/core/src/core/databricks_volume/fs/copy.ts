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

import type { DatabricksVolumeClient } from '../client.ts'

import { FileType, type PathSpec } from '../../../types.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { download, upload, createDirectory, listDirectoryContents } from '../transport.ts'
import { backendPath } from '../path.ts'
import { read } from './read.ts'
import { stat } from './stat.ts'
import type { DirectoryEntry } from '../types.ts'
import { write } from './write.ts'
import { eisdir } from '../../../errors/fs.ts'

/**
 * Copy a directory tree file by file, filling `copied` with each source
 * entry copied, by backend path, as its listing showed it, for a move to
 * delete only an entry still as it was. Mirrors Python's `copy_tree`.
 */
export async function copyTree(
  client: DatabricksVolumeClient,
  remoteSrc: string,
  remoteDst: string,
  copied: Map<string, DirectoryEntry> | null = null,
): Promise<void> {
  await createDirectory(client, remoteDst)
  for (const entry of await listDirectoryContents(client, remoteSrc)) {
    const name = rstripSlash(entry.path).split('/').pop() ?? ''
    const childDst = `${rstripSlash(remoteDst)}/${name}`
    if (entry.isDirectory) {
      await copyTree(client, entry.path, childDst, copied)
    } else {
      await upload(client, childDst, await download(client, entry.path), true)
    }
    copied?.set(entry.path, entry)
  }
}

export async function copy(
  client: DatabricksVolumeClient,
  src: PathSpec,
  dst: PathSpec,
  recursive = false,
): Promise<void> {
  const srcStat = await stat(client, src)
  // Same-path guard runs after stat (and the non-recursive directory check)
  // so a missing source or `cp` of a directory still raises.
  const samePath = backendPath(client.config, src) === backendPath(client.config, dst)
  if (srcStat.type === FileType.DIRECTORY) {
    if (!recursive) throw eisdir(src.virtual)
    if (samePath) return
    const remoteSrc = backendPath(client.config, src)
    const remoteDst = backendPath(client.config, dst)
    if (remoteDst.startsWith(remoteSrc + '/')) {
      // Copying a directory into its own subtree creates the destination
      // inside the source, so the walk would descend into the fresh copy
      // forever. Refuse before any create_directory/upload.
      throw new Error(`cannot copy a directory, '${src.virtual}', into itself, '${dst.virtual}'`)
    }
    await copyTree(client, remoteSrc, remoteDst)
    return
  }
  if (samePath) {
    // Copying a file onto itself would re-upload it; skip.
    return
  }
  const data = await read(client, src)
  await write(client, dst, data)
}
