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

import { recordStream } from '../../../observe/context.ts'
import type { FileStat, PathSpec } from '../../../types.ts'
import type { HfHubClient } from '../client.ts'
import { hubStream, resolveUrl } from '../transport.ts'
import { REFUSED_STATUSES } from '../constants.ts'
import { asRefusal } from '../lookup.ts'
import { fileEntry } from '../../hierarchy/probe.ts'
import { rowToken } from './read.ts'

export async function* readStream(
  client: HfHubClient,
  path: PathSpec,
  entry?: FileStat | null,
): AsyncIterable<Uint8Array> {
  const row = fileEntry(path, entry)
  const raw = path.mountPath
  const url = resolveUrl(
    client.endpoint,
    client.repoType,
    client.repoId,
    client.revision,
    client.repoPath(raw),
  )
  const rec = recordStream('read', path.virtual, client.vfsName)
  const stamp = (headers: Record<string, string>): void => {
    if (rec !== null) rec.fingerprint = rowToken(row, headers.etag ?? '')
  }
  try {
    for await (const chunk of hubStream(client.account, url, stamp)) {
      if (rec !== null) rec.bytes += chunk.length
      yield chunk
    }
  } catch (err) {
    throw asRefusal(path, err, REFUSED_STATUSES)
  }

  if (rec !== null) rec.complete = true
}
