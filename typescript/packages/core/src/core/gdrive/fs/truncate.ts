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
import { eisdir, enotsup } from '../../../errors/fs.ts'
import { FileType, type PathSpec } from '../../../types.ts'
import type { Handed } from '../../../vfs/types.ts'
import { NATIVE_RESOURCE_TYPES } from '../fingerprint.ts'
import { liveRow } from './readdir.ts'
import { eaccesOnDenied } from '../resolve.ts'
import { write } from './write.ts'

export const truncate = eaccesOnDenied(async function (
  client: GDriveClient,
  path: PathSpec,
  length: number,
  noCreate = false,
  handed: Handed = {},
): Promise<void> {
  if (noCreate) throw enotsup('gdrive', 'truncate --no-create', path)
  const entry = await liveRow(client, path, handed.entry)
  if (entry !== null && entry.type === FileType.DIRECTORY) throw eisdir(path)
  let data: Uint8Array
  if (entry === null || NATIVE_RESOURCE_TYPES.has(entry.extra.resource_type as string)) {
    data = new Uint8Array(0)
  } else {
    data = await client.drive.downloadFile(entry.extra.file_id as string)
  }
  let out: Uint8Array
  if (length <= data.length) {
    out = data.slice(0, length)
  } else {
    out = new Uint8Array(length)
    out.set(data, 0)
  }
  await write(client, path, out, { ...handed, entry })
})
