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

import type { GDriveClient } from '../client.ts'
import { eacces, eisdir } from '../../../errors/fs.ts'
import { chunks } from '../../../io/cooperative.ts'
import { closeQuietly } from '../../../io/stream.ts'
import type { ByteSource } from '../../../io/types.ts'
import { record, startOp } from '../../../observe/context.ts'
import { type FileStat, FileType, type PathSpec } from '../../../types.ts'
import { uploadToken } from '../../../utils/upload.ts'
import type { Handed } from '../../../vfs/types.ts'
import { NATIVE_RESOURCE_TYPES } from '../fingerprint.ts'
import { liveRow, statFromItem } from './readdir.ts'
import { driveTargetName, eaccesOnDenied, parentFolder } from '../resolve.ts'

/**
 * Upload a new file, or new content for an existing one, as its bytes are
 * read, handed what is at `path` and at its parent; `signal` stops the read.
 * Answers the stored file's stat, null for a reply that names none. Mirrors
 * Python's `write`.
 */
export const write = eaccesOnDenied(async function writeImpl(
  client: GDriveClient,
  path: PathSpec,
  data: ByteSource,
  handed: Handed = {},
  signal?: AbortSignal,
): Promise<FileStat | null> {
  const key = path.vfsPath
  let size = 0
  let started = false as boolean
  async function* counted(): AsyncIterable<Uint8Array> {
    started = true
    for await (const part of chunks(data, signal)) {
      size += part.byteLength
      yield part
    }
  }
  let reply
  let timer: ReturnType<typeof startOp>
  try {
    if (key === '') throw eisdir(path)
    timer = startOp()
    const drive = client.drive
    const entry = await liveRow(client, path, handed.entry)
    if (entry !== null && entry.type === FileType.DIRECTORY) throw eisdir(path)
    // Google-native files are written through the gws commands, not raw bytes.
    if (entry !== null && NATIVE_RESOURCE_TYPES.has(entry.extra.resource_type as string)) {
      throw eacces(path)
    }
    if (entry !== null) {
      reply = await drive.updateFileContent(entry.extra.file_id as string, counted())
    } else {
      const [parentId] = await parentFolder(client, path, handed.parent)
      const basename = key.includes('/') ? key.slice(key.lastIndexOf('/') + 1) : key
      reply = await drive.uploadFile(driveTargetName(basename, ''), parentId, counted())
    }
  } catch (error) {
    // A body the upload began reading is closed by that read (`chunks`),
    // which leaves a pull an abort cut short unawaited; one never read is
    // closed here.
    if (!started) await closeQuietly(data)
    throw error
  }
  const token = uploadToken(reply, statFromItem, path.virtual)
  record('write', path.virtual, 'gdrive', size, timer, { fingerprint: token })
  const item: unknown = reply
  return typeof item === 'object' && item !== null ? statFromItem(reply) : null
})
