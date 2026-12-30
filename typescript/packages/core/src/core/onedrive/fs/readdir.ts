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

import type { OneDriveClient } from '../client.ts'
import type { DirListing, FileStat, PathSpec } from '../../../types.ts'
import { graphGet } from '../../msgraph/client.ts'
import {
  batchTree,
  deltaTree,
  directoryPath,
  readdirItems,
  virtualKey,
} from '../../msgraph/drive.ts'
import { driveBase, driveLoc } from '../transport.ts'
import { getLogger } from '../../../utils/log.ts'
import { GraphError } from '../../msgraph/errors.ts'

const logger = getLogger('mirage.core.onedrive.fs.readdir')

export async function readdir(
  client: OneDriveClient,
  path: PathSpec,
  limit?: number,
): Promise<FileStat[] | DirListing> {
  const target = directoryPath(path)
  return readdirItems(client.config, driveLoc(client.config, target.vfsPath), target, limit)
}

/**
 * Every item under a folder, each as a listing's stat renders it.
 *
 * A personal drive answers from one read of Graph's `/delta` feed
 * (`deltaTree`): it starts the feed at any folder and carries each file's
 * `cTag`, the token its listing row holds. OneDrive for Business starts the
 * feed only at the drive root and leaves the `cTag` out, so its folders'
 * listings go out batched instead (`batchTree`), as they do for a feed that
 * does not answer and for a drive that will not say which kind it is. Which
 * kind the drive is, Graph's `driveType`, is asked once per mount. Mirrors
 * Python's `read_tree`.
 */
export async function readTree(
  client: OneDriveClient,
  path: PathSpec,
  limit?: number,
): Promise<Map<string, FileStat> | null> {
  const config = client.config
  const loc = driveLoc(config, path.vfsPath)
  if (limit === undefined && (await driveType(client)) === 'personal') {
    const found = await deltaTree(config, loc, virtualKey(path))
    if (found !== null) return found
  }
  return batchTree(config, loc, path, limit)
}

/**
 * The drive's Graph `driveType`, asked on first use and kept; '' while Graph
 * refuses to say, which is asked again next time. Mirrors Python's
 * `_drive_type`.
 */
async function driveType(client: OneDriveClient): Promise<string> {
  if (client.driveType === null) {
    let drive: Record<string, unknown>
    try {
      drive = await graphGet(client.config, driveBase(client.config), {
        $select: 'driveType',
      })
    } catch (err) {
      if (!(err instanceof GraphError)) throw err
      logger.debug?.(`onedrive drive type unanswered: ${err.message}`)
      return ''
    }
    client.driveType = typeof drive.driveType === 'string' ? drive.driveType : ''
  }
  return client.driveType
}
