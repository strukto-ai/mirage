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

import type { DatabricksVolumeAccessor } from '../../../accessor/databricks_volume.ts'
import { enoent } from '../../../errors/fs.ts'
import { FileStat, FileType, type PathSpec } from '../../../types.ts'
import { toIsoZ } from '../../../utils/dates.ts'
import { contentTypeForPath } from '../../../utils/filetype.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { getDirectoryMetadata, getMetadata } from '../client.ts'
import { isNotFound } from '../errors.ts'
import { backendPath } from '../path.ts'
import type { FileMetadata } from '../types.ts'

function nameFromBackendPath(remotePath: string): string {
  const stripped = stripSlash(remotePath)
  return stripped.split('/').pop() ?? stripped
}

/**
 * A Databricks time as ISO UTC to the second.
 *
 * A listing names a file's time in milliseconds and its HEAD as an HTTP
 * date to the second, so the listing's value drops its milliseconds and a
 * listed row reports the instant a stat of the same file does.
 *
 * Args:
 *   value: milliseconds since the epoch from a listing, or a
 *     `Last-Modified` HTTP date.
 */
export function modifiedToIso(value: string | number | null): string | null {
  if (value === null || value === '') return null
  if (typeof value === 'number') return toIsoZ(new Date(Math.floor(value / 1000) * 1000))
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return toIsoZ(parsed)
}

async function directoryStatOrRaise(
  accessor: DatabricksVolumeAccessor,
  remotePath: string,
  path: PathSpec,
): Promise<FileStat> {
  try {
    await getDirectoryMetadata(accessor, remotePath)
  } catch (exc) {
    if (isNotFound(exc)) throw enoent(path.virtual)
    throw exc
  }
  return new FileStat({ name: nameFromBackendPath(remotePath), type: FileType.DIRECTORY })
}

export async function stat(accessor: DatabricksVolumeAccessor, path: PathSpec): Promise<FileStat> {
  const stripped = stripSlash(path.mountPath)
  if (stripped === '') {
    return new FileStat({ name: '/', type: FileType.DIRECTORY })
  }
  const remotePath = backendPath(accessor.config, path)
  let metadata: FileMetadata
  try {
    metadata = await getMetadata(accessor, remotePath)
  } catch (exc) {
    if (isNotFound(exc)) {
      return directoryStatOrRaise(accessor, remotePath, path)
    }
    throw exc
  }
  const name = nameFromBackendPath(remotePath)
  const size = metadata.contentLength
  const modified = modifiedToIso(metadata.lastModified)
  return new FileStat({
    name,
    size,
    modified,
    type: FileType.FILE,
    content: contentTypeForPath(name),
  })
}
