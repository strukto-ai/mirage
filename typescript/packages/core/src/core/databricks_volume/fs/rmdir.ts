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

import { deleteDirectory, listDirectoryContents } from '../transport.ts'
import { isNotFound } from '../errors.ts'
import { backendPath } from '../path.ts'
import { holdsChild } from './rm.ts'
import { stat } from './stat.ts'
import { enoent, enotdir, enotempty } from '../../../errors/fs.ts'

export async function rmdir(client: DatabricksVolumeClient, path: PathSpec): Promise<void> {
  const fileStat = await stat(client, path)
  if (fileStat.type !== FileType.DIRECTORY) {
    throw enotdir(path.virtual)
  }
  const remotePath = backendPath(client.config, path)
  let entries
  try {
    entries = await listDirectoryContents(client, remotePath)
  } catch (exc) {
    if (isNotFound(exc)) throw enoent(path.virtual)
    throw exc
  }
  if (entries.length > 0) {
    throw enotempty(path.virtual)
  }
  try {
    await deleteDirectory(client, remotePath)
  } catch (exc) {
    if (isNotFound(exc)) throw enoent(path.virtual)
    // The Files API deletes only an empty directory, so a child written
    // after the listing refuses it.
    if (await holdsChild(client, remotePath)) throw enotempty(path.virtual)
    throw exc
  }
}
